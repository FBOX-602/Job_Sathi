/* Product manager — admin only.
 *
 * Auth: the Supabase session already stored on this origin (Google sign-in),
 * sent to the API as a bearer token. Every endpoint behind it is admin-guarded
 * server-side, and the page renders nothing before a session is present.
 *
 * Data contract (routes/productRoutes.js):
 *   GET    /api/admin/products              → { categories, products, storage }
 *   POST   /api/admin/product-categories    → { category }
 *   PATCH  /api/admin/product-categories/:id
 *   DELETE /api/admin/product-categories/:id[?force=1]
 *   POST   /api/admin/products              → { product }
 *   PATCH  /api/admin/products/:id
 *   DELETE /api/admin/products/:id
 *   POST   /api/admin/products/image        (raw image body) → { url }
 */
(() => {
  'use strict';

  const MAX_IMAGE_BYTES = 4 * 1024 * 1024;

  const state = {
    session: null,
    supabase: null,
    publicConfig: null,
    categories: [],
    products: [],
    storage: { bucket: 'product-images', configured: false },
    search: '',
    filterCategory: '',
    loading: false,
    panel: 'products'
  };

  const $ = (selector) => document.querySelector(selector);
  const el = {
    gate: $('#adpGate'),
    body: $('#adpBody'),
    signIn: $('#adpSignIn'),
    signOut: $('#adpSignOut'),
    who: $('#adpWho'),
    refresh: $('#adpRefresh'),
    stamp: $('#adpStamp'),
    notice: $('#adpNotice'),
    toast: $('#adpToast'),
    panelTitle: $('#adpPanelTitle'),
    panelSub: $('#adpPanelSub'),
    navButtons: document.querySelectorAll('[data-panel]'),

    catForm: $('#adpCatForm'),
    catFormTitle: $('#adpCatFormTitle'),
    catId: $('#adpCatId'),
    catName: $('#adpCatName'),
    catNameEn: $('#adpCatNameEn'),
    catIcon: $('#adpCatIcon'),
    catSort: $('#adpCatSort'),
    catImage: $('#adpCatImage'),
    catFile: $('#adpCatFile'),
    catPreview: $('#adpCatPreview'),
    catUploadMsg: $('#adpCatUploadMsg'),
    catActive: $('#adpCatActive'),
    catSave: $('#adpCatSave'),
    catReset: $('#adpCatReset'),
    catRows: $('#adpCatRows'),
    catEmpty: $('#adpCatEmpty'),
    catCount: $('#adpCatCount'),

    prodForm: $('#adpProdForm'),
    prodFormTitle: $('#adpProdFormTitle'),
    prodId: $('#adpProdId'),
    prodTitle: $('#adpProdTitle'),
    prodTitleEn: $('#adpProdTitleEn'),
    prodCategory: $('#adpProdCategory'),
    prodPrice: $('#adpProdPrice'),
    prodUnit: $('#adpProdUnit'),
    prodUnitEn: $('#adpProdUnitEn'),
    prodBadge: $('#adpProdBadge'),
    prodSort: $('#adpProdSort'),
    prodDesc: $('#adpProdDesc'),
    prodDescEn: $('#adpProdDescEn'),
    prodImage: $('#adpProdImage'),
    prodFile: $('#adpProdFile'),
    prodPreview: $('#adpProdPreview'),
    prodUploadMsg: $('#adpProdUploadMsg'),
    prodFeatured: $('#adpProdFeatured'),
    prodActive: $('#adpProdActive'),
    prodSave: $('#adpProdSave'),
    prodReset: $('#adpProdReset'),

    search: $('#adpSearch'),
    filterCat: $('#adpFilterCat'),
    newFromList: $('#adpNewFromList'),
    prodRows: $('#adpProdRows'),
    prodEmpty: $('#adpProdEmpty')
  };

  // ------------------------------------------------------------------ helpers
  function esc(value) {
    return String(value ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function priceLabel(value) {
    const number = Number(value || 0);
    if (!Number.isFinite(number)) return '৳0';
    return `৳${number.toLocaleString('bn-BD')}`;
  }

  function toast(message, tone = 'ok') {
    if (!el.toast) return;
    el.toast.textContent = message;
    el.toast.dataset.tone = tone;
    el.toast.classList.add('is-visible');
    window.clearTimeout(toast.timer);
    toast.timer = window.setTimeout(() => el.toast.classList.remove('is-visible'), 3200);
  }

  function setNotice(message, tone = 'warn') {
    if (!el.notice) return;
    if (!message) {
      el.notice.hidden = true;
      el.notice.textContent = '';
      return;
    }
    el.notice.hidden = false;
    el.notice.dataset.tone = tone;
    el.notice.textContent = message;
  }

  async function api(path, options = {}) {
    const headers = Object.assign({}, options.headers || {});
    if (state.session?.access_token) headers.Authorization = `Bearer ${state.session.access_token}`;
    if (options.body && !headers['Content-Type']) headers['Content-Type'] = 'application/json';

    const response = await fetch(path, { ...options, headers, credentials: 'same-origin' });
    const text = await response.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = { error: text };
    }

    if (!response.ok) {
      const payload = data?.error;
      const message =
        (payload && typeof payload === 'object' ? payload.message : payload) ||
        data?.message ||
        `HTTP ${response.status}`;
      const error = new Error(message);
      error.status = response.status;
      error.code = payload && typeof payload === 'object' ? payload.code : data?.code;
      throw error;
    }
    return data;
  }

  // ------------------------------------------------------------------ session
  async function boot() {
    try {
      state.publicConfig = await (await fetch('/api/public-config')).json();
    } catch {
      state.publicConfig = null;
    }

    if (window.supabase && state.publicConfig?.supabaseUrl && state.publicConfig?.supabaseAnonKey) {
      state.supabase = window.supabase.createClient(state.publicConfig.supabaseUrl, state.publicConfig.supabaseAnonKey);
      const { data } = await state.supabase.auth.getSession();
      state.session = data?.session || null;
    }

    if (!state.session) {
      el.gate.hidden = false;
      el.body.hidden = true;
      return;
    }

    el.gate.hidden = true;
    el.body.hidden = false;
    if (el.who) el.who.textContent = state.session.user?.email || '—';
    await load();
  }

  async function signIn() {
    if (!state.supabase) {
      toast('Supabase কনফিগার করা নেই — /vendor/supabase.js লোড হয়নি।', 'error');
      return;
    }
    await state.supabase.auth.signInWithOAuth({
      provider: 'google',
      options: { redirectTo: `${window.location.origin}/admin-products.html` }
    });
  }

  async function signOut() {
    try {
      await state.supabase?.auth.signOut();
    } catch {
      /* ignore */
    }
    state.session = null;
    el.gate.hidden = false;
    el.body.hidden = true;
  }

  // --------------------------------------------------------------------- load
  async function load({ quiet = false } = {}) {
    if (state.loading) return;
    state.loading = true;
    if (!quiet && el.stamp) el.stamp.textContent = 'লোড হচ্ছে…';

    try {
      const data = await api('/api/admin/products');
      state.categories = Array.isArray(data.categories) ? data.categories : [];
      state.products = Array.isArray(data.products) ? data.products : [];
      state.storage = data.storage || state.storage;

      setNotice(
        state.storage.configured
          ? ''
          : 'ছবি স্টোরেজ (Supabase Storage bucket) এখনো পাওয়া যাচ্ছে না — ছবি আপলোড কাজ করবে না। নিচের SQL ফাইলটি চালান: supabase/migrations/20261224000001_product_catalog.sql',
        'info'
      );

      renderCategories();
      renderCategoryPickers();
      renderProducts();
      if (el.stamp) {
        el.stamp.textContent = `সর্বশেষ: ${new Date().toLocaleString('bn-BD', { timeZone: 'Asia/Dhaka' })}`;
      }
    } catch (error) {
      if (error.status === 401 || error.status === 403) {
        state.session = null;
        el.gate.hidden = false;
        el.body.hidden = true;
        toast('সেশন নেই বা অ্যাডমিন নন — আবার সাইন-ইন করুন।', 'error');
      } else if (error.code === 'migration_missing') {
        setNotice(error.message, 'warn');
        toast('ডেটাবেজ টেবিল তৈরি হয়নি — মাইগ্রেশন চালান।', 'error');
      } else {
        toast(`লোড ব্যর্থ: ${error.message}`, 'error');
      }
    } finally {
      state.loading = false;
    }
  }

  // ------------------------------------------------------------------- panels
  function showPanel(name) {
    state.panel = name;
    document.querySelectorAll('.adp-panel').forEach((panel) => {
      panel.classList.toggle('is-active', panel.id === `panel-${name}`);
    });
    el.navButtons.forEach((button) => {
      if (button.classList.contains('adp-btn')) return;
      button.classList.toggle('is-active', button.dataset.panel === name);
    });

    const panel = document.querySelector(`#panel-${name}`);
    if (panel && el.panelTitle && el.panelSub) {
      el.panelTitle.textContent = panel.dataset.title || 'প্রোডাক্ট';
      el.panelSub.textContent = panel.dataset.sub || '';
    }
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  // --------------------------------------------------------------- categories
  function renderCategories() {
    const rows = state.categories;
    if (el.catCount) el.catCount.textContent = `(${rows.length})`;
    if (el.catEmpty) el.catEmpty.hidden = rows.length > 0;
    if (!el.catRows) return;

    el.catRows.innerHTML = rows
      .map((category) => {
        const offline = !category.isActive;
        const icon = category.icon ? esc(category.icon) : '🗂️';
        const thumb = category.imageUrl
          ? `<img class="adp-thumb" src="${esc(category.imageUrl)}" alt="">`
          : `<span class="adp-thumb adp-thumb-empty">${icon}</span>`;
        const count = state.products.filter((product) => String(product.categoryId) === String(category.id)).length;
        return `
          <div class="adp-cat-row${offline ? ' is-off' : ''}" data-cat-id="${esc(category.id)}">
            ${thumb}
            <div>
              <div class="adp-cat-name">${icon} ${esc(category.name)}</div>
              <div class="adp-cat-sub">
                ${category.nameEn ? `${esc(category.nameEn)} · ` : ''}${count}টি প্রোডাক্ট · ক্রম ${esc(category.sortOrder)}
                ${offline ? ' · <strong>লুকানো</strong>' : ''}
              </div>
            </div>
            <div class="adp-cat-actions">
              <button class="adp-btn" data-action="cat-edit" data-id="${esc(category.id)}" type="button">এডিট</button>
              <button class="adp-btn" data-action="cat-toggle" data-id="${esc(category.id)}" type="button">${offline ? 'দেখান' : 'লুকান'}</button>
              <button class="adp-btn" data-variant="danger" data-action="cat-delete" data-id="${esc(category.id)}" data-count="${count}" type="button">ডিলিট</button>
            </div>
          </div>
        `;
      })
      .join('');
  }

  function renderCategoryPickers() {
    const options = state.categories
      .map((category) => `<option value="${esc(category.id)}">${esc(category.icon ? `${category.icon} ${category.name}` : category.name)}</option>`)
      .join('');

    if (el.prodCategory) {
      const current = el.prodCategory.value;
      el.prodCategory.innerHTML = `<option value="">— ক্যাটাগরি ছাড়া —</option>${options}`;
      el.prodCategory.value = current;
    }
    if (el.filterCat) {
      const current = el.filterCat.value;
      el.filterCat.innerHTML = `<option value="">সব ক্যাটাগরি</option>${options}`;
      el.filterCat.value = current;
    }
  }

  function resetCategoryForm() {
    el.catId.value = '';
    el.catForm.reset();
    el.catSort.value = '10';
    el.catActive.checked = true;
    el.catFormTitle.textContent = 'নতুন ক্যাটাগরি';
    el.catSave.textContent = 'ক্যাটাগরি সেভ করুন';
    el.catPreview.hidden = true;
    el.catPreview.removeAttribute('src');
    el.catUploadMsg.textContent = '';
  }

  function editCategory(id) {
    const category = state.categories.find((item) => String(item.id) === String(id));
    if (!category) return;
    el.catId.value = String(category.id);
    el.catName.value = category.name || '';
    el.catNameEn.value = category.nameEn || '';
    el.catIcon.value = category.icon || '';
    el.catSort.value = String(category.sortOrder ?? 10);
    el.catImage.value = category.imageUrl || '';
    el.catActive.checked = category.isActive !== false;
    if (category.imageUrl) {
      el.catPreview.src = category.imageUrl;
      el.catPreview.hidden = false;
    } else {
      el.catPreview.hidden = true;
    }
    el.catFormTitle.textContent = `ক্যাটাগরি এডিট: ${category.name}`;
    el.catSave.textContent = 'পরিবর্তন সেভ করুন';
    showPanel('categories');
    el.catName.focus();
  }

  async function submitCategory(event) {
    event.preventDefault();
    const payload = {
      name: el.catName.value.trim(),
      nameEn: el.catNameEn.value.trim(),
      icon: el.catIcon.value.trim(),
      imageUrl: el.catImage.value.trim(),
      sortOrder: Number(el.catSort.value || 10),
      isActive: el.catActive.checked
    };
    if (!payload.name) {
      toast('ক্যাটাগরির নাম দিন।', 'error');
      el.catName.focus();
      return;
    }

    const id = el.catId.value;
    el.catSave.disabled = true;
    try {
      if (id) {
        await api(`/api/admin/product-categories/${id}`, { method: 'PATCH', body: JSON.stringify(payload) });
        toast('ক্যাটাগরি আপডেট হয়েছে।');
      } else {
        await api('/api/admin/product-categories', { method: 'POST', body: JSON.stringify(payload) });
        toast('নতুন ক্যাটাগরি তৈরি হয়েছে।');
      }
      resetCategoryForm();
      await load({ quiet: true });
    } catch (error) {
      toast(error.message, 'error');
    } finally {
      el.catSave.disabled = false;
    }
  }

  async function toggleCategory(id) {
    const category = state.categories.find((item) => String(item.id) === String(id));
    if (!category) return;
    try {
      await api(`/api/admin/product-categories/${id}`, {
        method: 'PATCH',
        body: JSON.stringify({ isActive: !category.isActive })
      });
      toast(category.isActive ? 'ক্যাটাগরি লুকানো হয়েছে।' : 'ক্যাটাগরি আবার দেখানো হবে।');
      await load({ quiet: true });
    } catch (error) {
      toast(error.message, 'error');
    }
  }

  async function deleteCategory(id, count) {
    let force = false;
    if (Number(count) > 0) {
      const answer = window.confirm(
        `এই ক্যাটাগরিতে ${count}টি প্রোডাক্ট আছে। ক্যাটাগরি মুছলে প্রোডাক্টগুলো থাকবে কিন্তু ক্যাটাগরি ছাড়া হয়ে যাবে। চালিয়ে যাবেন?`
      );
      if (!answer) return;
      force = true;
    } else if (!window.confirm('এই ক্যাটাগরিটি মুছে ফেলবেন?')) {
      return;
    }

    try {
      await api(`/api/admin/product-categories/${id}${force ? '?force=1' : ''}`, { method: 'DELETE' });
      toast('ক্যাটাগরি মুছে ফেলা হয়েছে।');
      if (String(el.catId.value) === String(id)) resetCategoryForm();
      await load({ quiet: true });
    } catch (error) {
      toast(error.message, 'error');
    }
  }

  // ----------------------------------------------------------------- products
  function visibleProducts() {
    const term = state.search.trim().toLowerCase();
    return state.products.filter((product) => {
      if (state.filterCategory && String(product.categoryId) !== String(state.filterCategory)) return false;
      if (!term) return true;
      return [product.title, product.titleEn, product.category, product.categoryEn, product.description]
        .filter(Boolean)
        .some((value) => String(value).toLowerCase().includes(term));
    });
  }

  function renderProducts() {
    if (!el.prodRows) return;
    const rows = visibleProducts();
    if (el.prodEmpty) {
      el.prodEmpty.hidden = rows.length > 0;
      el.prodEmpty.textContent = state.products.length === 0
        ? 'কোনো প্রোডাক্ট নেই — “নতুন প্রোডাক্ট” থেকে প্রথমটি যোগ করুন।'
        : 'এই ফিল্টারে কোনো প্রোডাক্ট মেলেনি।';
    }

    el.prodRows.innerHTML = rows
      .map((product) => {
        const thumb = product.imageUrl
          ? `<img class="adp-thumb" src="${esc(product.imageUrl)}" alt="">`
          : '<span class="adp-thumb adp-thumb-empty">📦</span>';
        const chips = [
          product.isActive ? '' : '<span class="adp-chip" data-tone="off">লুকানো</span>',
          product.isFeatured ? '<span class="adp-chip" data-tone="featured">ফিচার্ড</span>' : ''
        ]
          .filter(Boolean)
          .join(' ');
        return `
          <tr data-prod-id="${esc(product.id)}">
            <td>${thumb}</td>
            <td>
              <div class="adp-cell-title">${esc(product.title)}</div>
              <div class="adp-cell-sub">${esc(product.description).slice(0, 90)}${product.description && product.description.length > 90 ? '…' : ''}</div>
            </td>
            <td>${product.category ? `<span class="adp-chip">${esc(product.categoryIcon ? `${product.categoryIcon} ` : '')}${esc(product.category)}</span>` : '<span class="adp-cell-sub">—</span>'}</td>
            <td>${priceLabel(product.price)}<div class="adp-cell-sub">${esc(product.priceUnit)}</div></td>
            <td>${chips || '<span class="adp-chip">সক্রিয়</span>'}</td>
            <td>
              <div class="adp-cat-actions">
                <button class="adp-btn" data-action="prod-edit" data-id="${esc(product.id)}" type="button">এডিট</button>
                <button class="adp-btn" data-action="prod-toggle" data-id="${esc(product.id)}" type="button">${product.isActive ? 'লুকান' : 'দেখান'}</button>
                <button class="adp-btn" data-variant="danger" data-action="prod-delete" data-id="${esc(product.id)}" type="button">ডিলিট</button>
              </div>
            </td>
          </tr>
        `;
      })
      .join('');
  }

  function resetProductForm() {
    el.prodId.value = '';
    el.prodForm.reset();
    el.prodSort.value = '10';
    el.prodPrice.value = '0';
    el.prodActive.checked = true;
    el.prodFeatured.checked = false;
    el.prodFormTitle.textContent = 'নতুন প্রোডাক্ট যুক্ত করুন';
    el.prodSave.textContent = 'প্রোডাক্ট সেভ করুন';
    el.prodPreview.hidden = true;
    el.prodPreview.removeAttribute('src');
    el.prodUploadMsg.textContent = '';
    el.prodCategory.value = state.filterCategory || '';
  }

  function editProduct(id) {
    const product = state.products.find((item) => String(item.id) === String(id));
    if (!product) return;
    el.prodId.value = String(product.id);
    el.prodTitle.value = product.title || '';
    el.prodTitleEn.value = product.titleEn || '';
    el.prodCategory.value = product.categoryId ? String(product.categoryId) : '';
    el.prodPrice.value = String(product.price ?? 0);
    el.prodUnit.value = product.priceUnit || '';
    el.prodUnitEn.value = product.priceUnitEn || '';
    el.prodBadge.value = product.badge || '';
    el.prodSort.value = String(product.sortOrder ?? 10);
    el.prodDesc.value = product.description || '';
    el.prodDescEn.value = product.descriptionEn || '';
    el.prodImage.value = product.imageUrl || '';
    el.prodFeatured.checked = Boolean(product.isFeatured);
    el.prodActive.checked = product.isActive !== false;
    if (product.imageUrl) {
      el.prodPreview.src = product.imageUrl;
      el.prodPreview.hidden = false;
    } else {
      el.prodPreview.hidden = true;
    }
    el.prodFormTitle.textContent = `এডিট: ${product.title}`;
    el.prodSave.textContent = 'পরিবর্তন সেভ করুন';
    showPanel('new-product');
    el.prodTitle.focus();
  }

  async function submitProduct(event) {
    event.preventDefault();
    const payload = {
      title: el.prodTitle.value.trim(),
      titleEn: el.prodTitleEn.value.trim(),
      categoryId: el.prodCategory.value || '',
      price: el.prodPrice.value,
      priceUnit: el.prodUnit.value.trim(),
      priceUnitEn: el.prodUnitEn.value.trim(),
      badge: el.prodBadge.value.trim(),
      sortOrder: Number(el.prodSort.value || 10),
      description: el.prodDesc.value.trim(),
      descriptionEn: el.prodDescEn.value.trim(),
      imageUrl: el.prodImage.value.trim(),
      isFeatured: el.prodFeatured.checked,
      isActive: el.prodActive.checked
    };

    if (!payload.title) {
      toast('প্রোডাক্টের নাম দিন।', 'error');
      el.prodTitle.focus();
      return;
    }

    const id = el.prodId.value;
    el.prodSave.disabled = true;
    try {
      if (id) {
        await api(`/api/admin/products/${id}`, { method: 'PATCH', body: JSON.stringify(payload) });
        toast('প্রোডাক্ট আপডেট হয়েছে — সাইটে সাথে সাথে দেখা যাবে।');
      } else {
        await api('/api/admin/products', { method: 'POST', body: JSON.stringify(payload) });
        toast('নতুন প্রোডাক্ট যোগ হয়েছে — সাইটে সাথে সাথে দেখা যাবে।');
      }
      resetProductForm();
      await load({ quiet: true });
      showPanel('products');
    } catch (error) {
      toast(error.message, 'error');
    } finally {
      el.prodSave.disabled = false;
    }
  }

  async function toggleProduct(id) {
    const product = state.products.find((item) => String(item.id) === String(id));
    if (!product) return;
    try {
      await api(`/api/admin/products/${id}`, { method: 'PATCH', body: JSON.stringify({ isActive: !product.isActive }) });
      toast(product.isActive ? 'প্রোডাক্ট লুকানো হয়েছে (সাইটে দেখাবে না)।' : 'প্রোডাক্ট আবার দেখানো হবে।');
      await load({ quiet: true });
    } catch (error) {
      toast(error.message, 'error');
    }
  }

  async function deleteProduct(id) {
    if (!window.confirm('এই প্রোডাক্টটি মুছে ফেলবেন? এটা আর ফেরানো যাবে না।')) return;
    try {
      await api(`/api/admin/products/${id}`, { method: 'DELETE' });
      toast('প্রোডাক্ট মুছে ফেলা হয়েছে।');
      if (String(el.prodId.value) === String(id)) resetProductForm();
      await load({ quiet: true });
    } catch (error) {
      toast(error.message, 'error');
    }
  }

  // -------------------------------------------------------------- image upload
  async function uploadImage(file, input, preview, messageEl) {
    if (!file) return;
    if (file.size > MAX_IMAGE_BYTES) {
      messageEl.textContent = 'ছবিটি ৪ MB-এর বড়।';
      input.value = '';
      return;
    }
    messageEl.textContent = 'আপলোড হচ্ছে…';
    try {
      const response = await fetch('/api/admin/products/image', {
        method: 'POST',
        headers: {
          ...(state.session?.access_token ? { Authorization: `Bearer ${state.session.access_token}` } : {}),
          'Content-Type': file.type || 'application/octet-stream'
        },
        body: file
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        const payload = data?.error;
        throw new Error((payload && typeof payload === 'object' ? payload.message : payload) || `HTTP ${response.status}`);
      }
      if (data.url) {
        const urlField = input.id === 'adpCatFile' ? el.catImage : el.prodImage;
        urlField.value = data.url;
        preview.src = data.url;
        preview.hidden = false;
        messageEl.textContent = '✓ আপলোড হয়েছে';
      } else {
        messageEl.textContent = 'ঠিকানা পাওয়া যায়নি — লিংকটি নিজে বসান।';
      }
    } catch (error) {
      messageEl.textContent = `আপলোড ব্যর্থ: ${error.message}`;
    } finally {
      input.value = '';
    }
  }

  // -------------------------------------------------------------------- wiring
  function bind() {
    el.signIn?.addEventListener('click', signIn);
    el.signOut?.addEventListener('click', (event) => {
      event.preventDefault();
      signOut();
    });
    el.refresh?.addEventListener('click', () => load());

    el.navButtons.forEach((button) => {
      button.addEventListener('click', (event) => {
        event.preventDefault();
        showPanel(button.dataset.panel);
        if (button.dataset.panel === 'new-product' && !el.prodId.value) resetProductForm();
      });
    });

    el.catForm?.addEventListener('submit', submitCategory);
    el.catReset?.addEventListener('click', resetCategoryForm);
    el.catFile?.addEventListener('change', (event) =>
      uploadImage(event.target.files?.[0], el.catFile, el.catPreview, el.catUploadMsg)
    );
    el.catImage?.addEventListener('input', () => {
      const url = el.catImage.value.trim();
      if (url) {
        el.catPreview.src = url;
        el.catPreview.hidden = false;
      } else {
        el.catPreview.hidden = true;
      }
    });

    el.catRows?.addEventListener('click', (event) => {
      const button = event.target.closest('button[data-action]');
      if (!button) return;
      const { action, id, count } = button.dataset;
      if (action === 'cat-edit') editCategory(id);
      if (action === 'cat-toggle') toggleCategory(id);
      if (action === 'cat-delete') deleteCategory(id, count);
    });

    el.prodForm?.addEventListener('submit', submitProduct);
    el.prodReset?.addEventListener('click', resetProductForm);
    el.prodFile?.addEventListener('change', (event) =>
      uploadImage(event.target.files?.[0], el.prodFile, el.prodPreview, el.prodUploadMsg)
    );
    el.prodImage?.addEventListener('input', () => {
      const url = el.prodImage.value.trim();
      if (url) {
        el.prodPreview.src = url;
        el.prodPreview.hidden = false;
      } else {
        el.prodPreview.hidden = true;
      }
    });

    el.prodRows?.addEventListener('click', (event) => {
      const button = event.target.closest('button[data-action]');
      if (!button) return;
      const { action, id } = button.dataset;
      if (action === 'prod-edit') editProduct(id);
      if (action === 'prod-toggle') toggleProduct(id);
      if (action === 'prod-delete') deleteProduct(id);
    });

    el.search?.addEventListener('input', () => {
      state.search = el.search.value;
      renderProducts();
    });
    el.filterCat?.addEventListener('change', () => {
      state.filterCategory = el.filterCat.value;
      renderProducts();
    });
    el.newFromList?.addEventListener('click', () => {
      resetProductForm();
      showPanel('new-product');
      el.prodTitle.focus();
    });
  }

  bind();
  boot();
})();
