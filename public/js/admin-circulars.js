/* Circular lifecycle dashboard — admin only.
 * Auth: the Supabase session already stored on this origin (Google sign-in),
 * sent to the API as a bearer token. Every endpoint is admin-guarded server-side.
 */
(() => {
  'use strict';

  const STATUS_LABEL = {
    active: '🟢 সক্রিয়',
    expiring_soon: '🟡 শীঘ্রই শেষ',
    expired: '🔴 মেয়াদ শেষ',
    upcoming: '⚪ আসছে',
    unscheduled: '⚫ তারিখ নেই',
    closed: '🔵 বন্ধ',
    archived: '⚫ আর্কাইভ'
  };

  const LOCAL_SEEN_KEY = 'jobSathiSeenAlertKeys';
  const POLL_MS = 60_000;

  const state = {
    session: null,
    supabase: null,
    publicConfig: null,
    items: [],
    summary: {},
    alerts: [],
    storage: 'database',
    filter: 'all',
    search: '',
    loading: false
  };

  const $ = (selector) => document.querySelector(selector);
  const el = {
    gate: $('#admGate'),
    body: $('#admBody'),
    rows: $('#admRows'),
    empty: $('#admEmpty'),
    stamp: $('#admStamp'),
    search: $('#admSearch'),
    tabs: $('#admTabs'),
    bell: $('#admBell'),
    bellCount: $('#admBellCount'),
    alertPanel: $('#admAlertPanel'),
    alertList: $('#admAlertList'),
    seenAll: $('#admSeenAll'),
    storageNote: $('#admStorageNote'),
    refresh: $('#admRefresh'),
    toast: $('#admToast'),
    detail: $('#admDetail'),
    detailBody: $('#admDetailBody'),
    detailTitle: $('#admDetailTitle'),
    detailSub: $('#admDetailSub'),
    detailClose: $('#admDetailClose'),
    cards: document.querySelectorAll('.adm-card'),
    counts: { active: $('#cActive'), expiring_soon: $('#cSoon'), expired: $('#cExpired'), upcoming: $('#cUpcoming') }
  };

  function toast(message) {
    if (!el.toast) return;
    el.toast.textContent = message;
    el.toast.classList.add('is-visible');
    window.clearTimeout(toast.timer);
    toast.timer = window.setTimeout(() => el.toast.classList.remove('is-visible'), 2600);
  }

  async function api(path, options = {}) {
    const headers = Object.assign({}, options.headers || {});
    if (state.session?.access_token) headers.Authorization = `Bearer ${state.session.access_token}`;
    if (options.body) headers['Content-Type'] = 'application/json';

    const response = await fetch(path, { ...options, headers, credentials: 'same-origin' });
    const text = await response.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = { error: text };
    }
    if (!response.ok) {
      const message = data?.error?.message || data?.message || `HTTP ${response.status}`;
      const error = new Error(message);
      error.status = response.status;
      throw error;
    }
    return data;
  }

  // ---------------------------------------------------------------- session
  async function boot() {
    try {
      state.publicConfig = await (await fetch('/api/public-config')).json();
    } catch {
      state.publicConfig = null;
    }

    if (window.supabase && state.publicConfig?.supabaseUrl && state.publicConfig?.supabaseAnonKey) {
      state.supabase = window.supabase.createClient(
        state.publicConfig.supabaseUrl,
        state.publicConfig.supabaseAnonKey
      );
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
    await load();
    window.setInterval(() => {
      if (!document.hidden) load({ quiet: true });
    }, POLL_MS);
  }

  async function signIn() {
    if (!state.supabase) {
      toast('Supabase কনফিগার করা নেই — /vendor/supabase.js লোড হয়নি।');
      return;
    }
    await state.supabase.auth.signInWithOAuth({
      provider: 'google',
      options: { redirectTo: `${window.location.origin}/admin-circulars.html` }
    });
  }

  // ------------------------------------------------------------------ data
  async function load({ quiet = false } = {}) {
    if (state.loading) return;
    state.loading = true;
    if (!quiet && el.stamp) el.stamp.textContent = 'লোড হচ্ছে…';

    try {
      const [list, alerts] = await Promise.all([
        api('/api/admin/circulars'),
        api('/api/admin/circulars/alerts').catch(() => ({ storage: 'unavailable', alerts: [], unread: 0 }))
      ]);

      state.items = list.items || [];
      state.summary = list.summary || {};
      state.alerts = alerts.alerts || [];
      state.storage = alerts.storage || 'database';

      renderSummary();
      renderRows();
      renderAlerts();
      renderStorageNote();
      if (el.stamp) {
        el.stamp.textContent = `সর্বশেষ চেক: ${new Date().toLocaleString('bn-BD', { timeZone: 'Asia/Dhaka' })} · প্রতি ৬০ সেকেন্ডে নিজে থেকেই আপডেট হয়`;
      }
    } catch (error) {
      if (error.status === 401 || error.status === 403) {
        state.session = null;
        el.gate.hidden = false;
        el.body.hidden = true;
        toast('সেশন নেই বা অ্যাডমিন নন — আবার সাইন-ইন করুন।');
      } else {
        toast(`লোড ব্যর্থ: ${error.message}`);
      }
    } finally {
      state.loading = false;
    }
  }

  // --------------------------------------------------------------- render
  function renderSummary() {
    const summary = state.summary || {};
    el.counts.active.textContent = summary.active ?? 0;
    el.counts.expiring_soon.textContent = summary.expiringSoon ?? 0;
    el.counts.expired.textContent = summary.expired ?? 0;
    el.counts.upcoming.textContent = summary.upcoming ?? 0;

    el.cards.forEach((card) => {
      card.classList.toggle('is-active', card.dataset.filter === state.filter);
    });
    el.tabs.querySelectorAll('.adm-tab').forEach((tab) => {
      tab.classList.toggle('is-active', tab.dataset.filter === state.filter);
    });
  }

  function visibleItems() {
    const term = state.search.trim().toLowerCase();
    return state.items.filter((item) => {
      if (state.filter !== 'all' && item.status !== state.filter) return false;
      if (!term) return true;
      return `${item.title} ${item.titleEn} ${item.org} ${item.orgEn}`.toLowerCase().includes(term);
    });
  }

  function daysLabel(item) {
    if (item.hoursLeft === null) return '';
    if (item.hoursLeft < 0) return `${Math.abs(Math.round(item.hoursLeft / 24))} দিন আগে শেষ`;
    if (item.hoursLeft < 24) return `${Math.max(1, Math.round(item.hoursLeft))} ঘণ্টা বাকি`;
    return `${item.daysLeft} দিন বাকি`;
  }

  function actionButtons(item) {
    const id = item.id;
    if (item.status === 'archived') {
      return `<button class="adm-btn" data-action="detail" data-id="${id}">বিস্তারিত</button>
              <button class="adm-btn" data-action="restore" data-id="${id}">ফেরত আনুন</button>`;
    }
    if (item.status === 'closed') {
      return `<button class="adm-btn" data-action="detail" data-id="${id}">বিস্তারিত</button>
              <button class="adm-btn" data-action="reopen" data-id="${id}">আবার চালু</button>
              <button class="adm-btn" data-variant="danger" data-action="archive" data-id="${id}">আর্কাইভ</button>`;
    }
    return `<button class="adm-btn" data-action="detail" data-id="${id}">বিস্তারিত</button>
            <button class="adm-btn" data-variant="primary" data-action="extend" data-id="${id}">মেয়াদ বাড়ান</button>
            <button class="adm-btn" data-action="edit" data-id="${id}">এডিট</button>
            <button class="adm-btn" data-action="close" data-id="${id}">ক্লোজ</button>
            <button class="adm-btn" data-variant="danger" data-action="archive" data-id="${id}">ডিলিট (আর্কাইভ)</button>`;
  }

  function renderRows() {
    const items = visibleItems();
    el.empty.hidden = items.length > 0;

    el.rows.innerHTML = items
      .map((item) => {
        const title = item.titleEn || item.title || '(শিরোনাম নেই)';
        const org = item.orgEn || item.org || '';
        const note = daysLabel(item);
        return `<tr>
          <td>${item.jobCode ? escapeHtml(item.jobCode) : item.id}</td>
          <td>
            <div class="adm-row-main" data-detail="${item.id}" title="বিস্তারিত দেখুন">${escapeHtml(item.title || title)}</div>
            <div class="adm-row-sub">${escapeHtml(org)}${item.endDateParsed ? '' : ' · ⚠️ শেষ তারিখ পড়া যায়নি'}</div>
          </td>
          <td>${escapeHtml(item.startDateText || '—')}</td>
          <td>${escapeHtml(item.endDateText || '—')}${note ? `<div class="adm-row-sub">${escapeHtml(note)}</div>` : ''}</td>
          <td><span class="adm-badge" data-status="${item.status}">${STATUS_LABEL[item.status] || item.status}</span></td>
          <td><div class="adm-actions">${actionButtons(item)}</div></td>
        </tr>`;
      })
      .join('');
  }

  function localSeen() {
    try {
      return new Set(JSON.parse(localStorage.getItem(LOCAL_SEEN_KEY) || '[]'));
    } catch {
      return new Set();
    }
  }

  function rememberSeen(keys) {
    const seen = localSeen();
    keys.forEach((key) => seen.add(key));
    localStorage.setItem(LOCAL_SEEN_KEY, JSON.stringify([...seen].slice(-500)));
  }

  function visibleAlerts() {
    if (state.storage === 'database') return state.alerts;
    const seen = localSeen();
    return state.alerts.filter((alert) => !seen.has(`${alert.circularId}:${alert.kind}:${alert.dueKey}`));
  }

  function renderAlerts() {
    const alerts = visibleAlerts();
    const unread = state.storage === 'database' ? Number(state.alerts.filter((a) => !a.seenAt).length) : alerts.length;

    el.bellCount.hidden = unread === 0;
    el.bellCount.textContent = unread > 99 ? '99+' : String(unread);
    el.bell.dataset.unread = unread > 0 ? 'true' : 'false';

    if (alerts.length === 0) {
      el.alertList.innerHTML = '<div class="adm-empty">এই মুহূর্তে কোনো সতর্কতা নেই ✅</div>';
      return;
    }

    el.alertList.innerHTML = alerts
      .map(
        (alert) => `<div class="adm-alert-item" data-kind="${alert.kind}">
          <strong>${alert.kind === 'expired' ? '🔴 মেয়াদ শেষ' : '🟡 ২৪ ঘণ্টার মধ্যে শেষ হবে'}</strong>
          <span>${escapeHtml(alert.title || `সার্কুলার #${alert.circularId}`)}</span>
          <small>শেষ তারিখ: ${escapeHtml(alert.dueKey || '—')}</small>
        </div>`
      )
      .join('');
  }

  function renderStorageNote() {
    if (state.storage === 'database') {
      el.storageNote.hidden = true;
      return;
    }
    el.storageNote.hidden = false;
    el.storageNote.innerHTML =
      '<strong>নোটিফিকেশন এখন শুধু এই ব্রাউজারে মনে রাখা হচ্ছে।</strong> স্থায়ীভাবে (সব ডিভাইসে, একই পোস্টে বারবার নয়) রাখতে Supabase → SQL Editor-এ <code>supabase/migrations/20261219000001_circular_lifecycle_alerts.sql</code> ফাইলটি একবার চালান।';
  }

  function escapeHtml(value) {
    return String(value ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]);
  }

  // ---------------------------------------------------------------- detail
  function show(value, suffix = '') {
    const text = String(value ?? '').trim();
    return text ? `${escapeHtml(text)}${suffix}` : '<span class="adm-muted">—</span>';
  }

  function renderDetail(item) {
    const rows = [
      ['Job ID', item.jobCode || `#${item.id}`],
      ['স্ট্যাটাস', STATUS_LABEL[item.status] || item.status],
      ['প্রতিষ্ঠান (বাংলা)', item.org],
      ['প্রতিষ্ঠান (English)', item.orgEn],
      ['মন্ত্রণালয় (বাংলা)', item.ministry],
      ['মন্ত্রণালয় (English)', item.ministryEn],
      ['পদ (বাংলা)', item.title],
      ['পদ (English)', item.titleEn],
      ['আবেদন শুরু', item.startDateText],
      ['আবেদন শেষ', item.endDateText],
      ['শেষ তারিখ (হিসাব)', item.endYmd || ''],
      ['পদ সংখ্যা', item.vacancies || item.vacanciesEn],
      ['গ্রেড', item.grade || item.gradeEn],
      ['বেতন', item.salary || item.salaryEn],
      ['সার্ভিস ফি', item.fee === null ? '' : `৳${item.fee}`],
      ['শিক্ষাগত যোগ্যতা', item.qualification || item.qualificationEn],
      ['অভিজ্ঞতা', item.experience || item.experienceEn],
      ['ক্যাটাগরি', item.category],
      ['তৈরি হয়েছে', item.createdAt ? new Date(item.createdAt).toLocaleString('bn-BD', { timeZone: 'Asia/Dhaka' }) : ''],
      ['সর্বশেষ আপডেট', item.updatedAt ? new Date(item.updatedAt).toLocaleString('bn-BD', { timeZone: 'Asia/Dhaka' }) : '']
    ];

    const links = [];
    if (item.officialUrl) links.push(`<a class="adm-btn" href="${escapeHtml(item.officialUrl)}" target="_blank" rel="noopener">আবেদন লিংক ↗</a>`);
    if (item.pdfUrl) links.push(`<a class="adm-btn" href="${escapeHtml(item.pdfUrl)}" target="_blank" rel="noopener">মূল বিজ্ঞপ্তি (PDF) ↗</a>`);

    el.detailTitle.textContent = item.title || item.titleEn || `সার্কুলার #${item.id}`;
    el.detailSub.textContent = [item.jobCode || `#${item.id}`, item.org || item.orgEn, STATUS_LABEL[item.status]]
      .filter(Boolean)
      .join(' · ');

    el.detailBody.innerHTML = `
      <dl class="adm-kv">${rows.map(([label, value]) => `<div><dt>${escapeHtml(label)}</dt><dd>${show(value)}</dd></div>`).join('')}</dl>
      ${item.description || item.descriptionEn ? `<p class="adm-section-title">অন্যান্য তথ্য</p><p style="margin:0;font-size:.88rem">${escapeHtml(item.description || item.descriptionEn)}</p>` : ''}
      ${item.requirements.length ? `<p class="adm-section-title">শর্তাবলি</p><ul style="margin:0;padding-left:20px;font-size:.88rem">${item.requirements.map((req) => `<li>${escapeHtml(req)}</li>`).join('')}</ul>` : ''}
      <div class="adm-modal-actions">${links.join(' ')}</div>
    `;
    el.detail.hidden = false;
  }

  function openDetail(id) {
    const item = state.items.find((entry) => String(entry.id) === String(id));
    if (item) renderDetail(item);
  }

  function closeDetail() {
    el.detail.hidden = true;
  }

  // --------------------------------------------------------------- actions
  async function runAction(action, id) {
    const item = state.items.find((entry) => String(entry.id) === String(id));
    if (!item) return;

    try {
      if (action === 'detail') {
        openDetail(id);
        return;
      }
      if (action === 'close') {
        if (!window.confirm(`"${item.title}" বন্ধ করবেন? সাইটে আর দেখাবে না, ডেটা থাকবে।`)) return;
        await api(`/api/admin/circulars/${id}/close`, { method: 'POST' });
        toast('পোস্ট বন্ধ করা হয়েছে।');
      } else if (action === 'reopen') {
        await api(`/api/admin/circulars/${id}/reopen`, { method: 'POST' });
        toast('পোস্ট আবার চালু হয়েছে।');
      } else if (action === 'archive') {
        if (!window.confirm('ডিলিট (সফট): পোস্ট সাইট ও লিস্ট থেকে সরে যাবে, ডেটাবেসে থেকে যাবে। চালিয়ে যাবেন?')) return;
        await api(`/api/admin/circulars/${id}/archive`, { method: 'POST' });
        toast('আর্কাইভ করা হয়েছে (ডেটা মুছিনি)।');
      } else if (action === 'restore') {
        await api(`/api/admin/circulars/${id}/restore`, { method: 'POST' });
        toast('আর্কাইভ থেকে ফেরত আনা হয়েছে।');
      } else if (action === 'extend') {
        const input = window.prompt(
          'নতুন শেষ তারিখ দিন (যেমন: ২০ ডিসেম্বর ২০২৬ / 20 Dec 2026 / 2026-12-20)',
          item.endDateText || ''
        );
        if (!input) return;
        const result = await api(`/api/admin/circulars/${id}/extend`, {
          method: 'POST',
          body: JSON.stringify({ endDate: input })
        });
        toast(`মেয়াদ বাড়ানো হয়েছে → ${result.extendedTo}`);
      } else if (action === 'edit') {
        const start = window.prompt('আবেদন শুরুর তারিখ (খালি রাখলে অপরিবর্তিত)', item.startDateText || '');
        if (start === null) return;
        const end = window.prompt('আবেদন শেষের তারিখ', item.endDateText || '');
        if (end === null) return;
        const body = { start_date: start, start_en: start, end_date: end, end_en: end };
        await api(`/api/admin/circulars/${id}`, { method: 'PATCH', body: JSON.stringify(body) });
        toast('আপডেট হয়েছে।');
      }
      await load({ quiet: true });
    } catch (error) {
      toast(`ব্যর্থ: ${error.message}`);
    }
  }

  async function markAllSeen() {
    const pending = state.alerts.filter((alert) => !alert.seenAt);
    try {
      if (state.storage === 'database') {
        await api('/api/admin/circulars/alerts/seen', { method: 'POST', body: JSON.stringify({ all: true }) });
      } else {
        rememberSeen(pending.map((alert) => `${alert.circularId}:${alert.kind}:${alert.dueKey}`));
      }
      await load({ quiet: true });
      toast('সব সতর্কতা পড়া হয়েছে।');
    } catch (error) {
      toast(`ব্যর্থ: ${error.message}`);
    }
  }

  // ----------------------------------------------------------------- events
  document.addEventListener('click', (event) => {
    const detailTarget = event.target.closest('[data-detail]');
    if (detailTarget) {
      openDetail(detailTarget.dataset.detail);
      return;
    }
    if (event.target === el.detail) {
      closeDetail();
      return;
    }
    const button = event.target.closest('[data-action]');
    if (button) {
      runAction(button.dataset.action, button.dataset.id);
      return;
    }
    const card = event.target.closest('.adm-card');
    if (card) {
      state.filter = card.dataset.filter;
      renderSummary();
      renderRows();
      return;
    }
    const tab = event.target.closest('.adm-tab');
    if (tab) {
      state.filter = tab.dataset.filter;
      renderSummary();
      renderRows();
      return;
    }
    if (!event.target.closest('#admAlertPanel') && !event.target.closest('#admBell')) {
      el.alertPanel.hidden = true;
    }
  });

  el.bell?.addEventListener('click', () => {
    el.alertPanel.hidden = !el.alertPanel.hidden;
  });
  el.seenAll?.addEventListener('click', markAllSeen);
  el.detailClose?.addEventListener('click', closeDetail);
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && el.detail && !el.detail.hidden) closeDetail();
  });
  el.refresh?.addEventListener('click', () => load());
  $('#admSignIn')?.addEventListener('click', signIn);
  el.search?.addEventListener('input', () => {
    state.search = el.search.value;
    renderRows();
  });

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && state.session) load({ quiet: true });
  });

  boot();
})();
