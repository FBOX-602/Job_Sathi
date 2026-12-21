/* Teletalk circular watcher dashboard — admin only.
 * Auth: the Supabase session already stored on this origin, sent to the API as
 * a bearer token. Every endpoint behind it is admin-guarded server-side, and
 * the page itself renders nothing sensitive before a session is present.
 */
(() => {
  'use strict';

  const state = {
    session: null,
    supabase: null,
    loading: false,
    fetching: false,
    loadingSetup: false,
    heartbeatTouched: false,
    showSetupForm: false,
    lastData: null
  };

  const $ = (selector) => document.querySelector(selector);
  const el = {
    gate: $('#ttGate'),
    body: $('#ttBody'),
    note: $('#ttNote'),
    rows: $('#ttRows'),
    empty: $('#ttEmpty'),
    runRows: $('#ttRunRows'),
    runsEmpty: $('#ttRunsEmpty'),
    cardNew: $('#ttCardNew'),
    cardTelegram: $('#ttCardTelegram'),
    cardStorage: $('#ttCardStorage'),
    cardPublic: $('#ttCardPublic'),
    publicSub: $('#ttPublicSub'),
    cardLast: $('#ttCardLast'),
    newSub: $('#ttNewSub'),
    telegramSub: $('#ttTelegramSub'),
    storageSub: $('#ttStorageSub'),
    lastSub: $('#ttLastSub'),
    refresh: $('#ttRefresh'),
    check: $('#ttCheck'),
    dryRun: $('#ttDryRun'),
    seed: $('#ttSeed'),
    status: $('#ttStatus'),
    toast: $('#ttToast'),
    setup: $('#ttSetup'),
    connected: $('#ttConnected'),
    connText: $('#ttConnText'),
    change: $('#ttChange'),
    token: $('#ttToken'),
    chat: $('#ttChat'),
    chats: $('#ttChats'),
    setupMsg: $('#ttSetupMsg'),
    setupStatus: $('#ttSetupStatus'),
    heartbeat: $('#ttHeartbeat'),
    importPreview: $('#ttImportPreview'),
    importRun: $('#ttImportRun'),
    importSql: $('#ttImportSql'),
    importMsg: $('#ttImportMsg'),
    importStatus: $('#ttImportStatus'),
    discover: $('#ttDiscover'),
    save: $('#ttSave')
  };

  const BN = ['০', '১', '২', '৩', '৪', '৫', '৬', '৭', '৮', '৯'];
  const bn = (value) => String(value ?? '').replace(/\d/g, (d) => BN[Number(d)]);

  function esc(value) {
    return String(value ?? '').replace(/[&<>"']/g, (char) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    }[char]));
  }

  function dateBn(value) {
    if (!value) return '—';
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return '—';
    try {
      return bn(new Intl.DateTimeFormat('bn-BD', {
        timeZone: 'Asia/Dhaka', day: 'numeric', month: 'short', year: 'numeric'
      }).format(date).replace(/,/g, ''));
    } catch {
      return bn(date.toISOString().slice(0, 10));
    }
  }

  function timeBn(value) {
    if (!value) return '—';
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return '—';
    try {
      return bn(new Intl.DateTimeFormat('bn-BD', {
        timeZone: 'Asia/Dhaka', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit'
      }).format(date).replace(/,/g, ''));
    } catch {
      return bn(date.toISOString().slice(0, 16).replace('T', ' '));
    }
  }

  function toast(message) {
    if (!el.toast) return;
    el.toast.textContent = message;
    el.toast.classList.add('is-visible');
    window.clearTimeout(toast.timer);
    toast.timer = window.setTimeout(() => el.toast.classList.remove('is-visible'), 2800);
  }

  function setBusy(busy, label = '') {
    state.loading = busy;
    [el.check, el.dryRun, el.seed, el.refresh, el.discover, el.save, el.importPreview, el.importRun, el.importSql].forEach((button) => {
      if (button) button.disabled = busy;
    });
    if (el.status) el.status.textContent = label;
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
      const message =
        (typeof data?.error === 'string' ? data.error : data?.error?.message) ||
        data?.message ||
        `HTTP ${response.status}`;
      const error = new Error(message);
      error.hint = data?.hint || null;
      error.data = data;
      throw error;
    }
    return data;
  }

  // ---------------------------------------------------------------- session
  async function boot() {
    let publicConfig = null;
    try {
      publicConfig = await (await fetch('/api/public-config')).json();
    } catch {
      publicConfig = null;
    }

    if (window.supabase && publicConfig?.supabaseUrl && publicConfig?.supabaseAnonKey) {
      state.supabase = window.supabase.createClient(publicConfig.supabaseUrl, publicConfig.supabaseAnonKey);
      const { data } = await state.supabase.auth.getSession();
      state.session = data?.session || null;
    }

    if (!state.session) {
      if (el.gate) el.gate.hidden = false;
      if (el.body) el.body.hidden = true;
      return;
    }

    if (el.gate) el.gate.hidden = true;
    if (el.body) el.body.hidden = false;
    await load();
  }

  // ------------------------------------------------------------------- view
  function renderNote(data) {
    if (!el.note) return;
    const messages = [];
    if (data.storage !== 'database') {
      messages.push('⚠️ ডেটাবেস টেবিল পাওয়া যায়নি — <code>docs/supabase-setup-all.sql</code> এর Teletalk অংশটা Supabase SQL Editor-এ চালান। ততক্ষণ কোনো নোটিফিকেশন পাঠানো হবে না (ডুপ্লিকেট আটকানো যায় না)।');
    }
    if (!data.telegram?.enabled) {
      messages.push('📱 Telegram এখনো যুক্ত হয়নি — নিচের <b>Telegram অ্যালার্ট সেটআপ</b> কার্ডে টোকেন বসিয়ে ২ মিনিটে শেষ করুন। ততক্ষণ শনাক্ত হওয়া সার্কুলার শুধু এই পেজে জমা হবে।');
    }
    if (!messages.length) {
      el.note.hidden = true;
      el.note.innerHTML = '';
      return;
    }
    el.note.hidden = false;
    el.note.innerHTML = messages.join('<br>');
  }

  function renderCards(data) {
    const lastRun = data.runs?.[0];
    const fresh = lastRun ? Number(lastRun.fresh || 0) : 0;
    if (el.cardNew) {
      el.cardNew.className = `tt-card ${fresh ? 'tt-tone-ok' : ''}`;
      el.cardNew.querySelector('b').textContent = bn(fresh);
      el.newSub.textContent = lastRun ? `শেষ চেক: ${timeBn(lastRun.startedAt)}` : 'এখনো চেক হয়নি';
    }
    if (el.cardTelegram) {
      const enabled = Boolean(data.telegram?.enabled);
      el.cardTelegram.className = `tt-card ${enabled ? 'tt-tone-ok' : 'tt-tone-warn'}`;
      el.cardTelegram.querySelector('b').textContent = enabled ? 'চালু' : 'বন্ধ';
      el.telegramSub.textContent = enabled ? 'Telegram bot সংযুক্ত' : 'BOT TOKEN / CHAT ID নেই';
    }
    if (el.cardStorage) {
      const ok = data.storage === 'database';
      el.cardStorage.className = `tt-card ${ok ? 'tt-tone-ok' : 'tt-tone-off'}`;
      el.cardStorage.querySelector('b').textContent = ok ? 'ঠিক আছে' : 'টেবিল নেই';
      el.storageSub.textContent = ok ? 'teletalk_seen_jobs' : 'SQL চালানো বাকি';
    }
    if (el.cardPublic) {
      const cards = data.publicCards || {};
      const imported = Number(cards.imported || 0);
      const total = Number(cards.total || 0);
      el.cardPublic.className = `tt-card ${imported ? 'tt-tone-ok' : 'tt-tone-warn'}`;
      el.cardPublic.querySelector('b').textContent = cards.available === false ? '—' : bn(imported);
      el.publicSub.textContent = cards.available === false
        ? 'গণনা করা যায়নি (SQL?)'
        : imported
          ? `মোট কার্ড: ${bn(total)} · Teletalk থেকে ${bn(imported)}টি`
          : 'এখনো কিছু যোগ হয়নি — নিচে “সাইটে যোগ করুন” চাপুন';
    }
    if (el.cardLast) {
      el.cardLast.className = 'tt-card';
      el.cardLast.querySelector('b').style.fontSize = '1rem';
      el.cardLast.querySelector('b').textContent = lastRun ? timeBn(lastRun.startedAt) : '—';
      el.lastSub.textContent = lastRun ? `অবস্থা: ${lastRun.status}` : 'কোনো রান নেই';
    }
  }



  // --------------------------------------------------- public card import
  function importMessage(text, tone = 'warn') {
    if (!el.importMsg) return;
    if (!text) {
      el.importMsg.hidden = true;
      el.importMsg.innerHTML = '';
      return;
    }
    el.importMsg.hidden = false;
    el.importMsg.dataset.tone = tone;
    el.importMsg.innerHTML = text;
  }

  async function downloadImportSql() {
    if (state.loading) return;
    importMessage('');
    setBusy(true, 'SQL তৈরি হচ্ছে…');
    try {
      // Same-origin fetch keeps the admin bearer token; the response is the file.
      const headers = {};
      if (state.session?.access_token) headers.Authorization = `Bearer ${state.session.access_token}`;
      const response = await fetch('/api/admin/teletalk/import/sql', { headers, credentials: 'same-origin' });
      if (!response.ok) {
        const text = await response.text();
        let message = `HTTP ${response.status}`;
        try {
          const data = JSON.parse(text);
          message = (typeof data?.error === 'string' ? data.error : data?.error?.message) || message;
        } catch {
          /* the body was not JSON — keep the status text */
        }
        throw new Error(message);
      }
      const blob = await response.blob();
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = `teletalk-import-${new Date().toISOString().slice(0, 10)}.sql`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 4000);
      importMessage(
        '✅ SQL ফাইল নামানো হয়েছে। Supabase → SQL Editor → পুরোটা পেস্ট → Run। শেষে এই পেজে “রিফ্রেশ” চাপলে “সাইটে কার্ড” গণনায় সংখ্যা দেখাবে।',
        'ok'
      );
    } catch (error) {
      importMessage(`❌ SQL তৈরি করা যায়নি: ${esc(error.message)}`, 'bad');
    } finally {
      setBusy(false, '');
    }
  }

  async function runImport({ dryRun }) {
    if (state.loading) return;
    importMessage('');
    setBusy(true, dryRun ? 'তালিকা দেখা হচ্ছে…' : 'সাইটে যোগ হচ্ছে…');
    if (el.importStatus) el.importStatus.textContent = dryRun ? 'Teletalk থেকে তালিকা আনা হচ্ছে…' : 'একটু অপেক্ষা করুন, ৪০০+ কার্ড যোগ হচ্ছে…';
    try {
      const data = await api('/api/admin/teletalk/import', {
        method: 'POST',
        body: JSON.stringify({ dryRun })
      });
      const summary = data.summary || {};
      if (dryRun) {
        importMessage(
          `🔍 মোট পাওয়া গেছে <b>${bn(summary.total)}</b>টি পদ · নতুন যোগ হবে <b>${bn(summary.wouldInsert || 0)}</b>টি · আগেই আছে <b>${bn(summary.existing)}</b>টি।` +
            (summary.preview?.length
              ? `<br><span class="tt-muted">উদাহরণ: ${summary.preview.slice(0, 3).map((row) => `${esc(row.org)} — ${esc(row.title)}`).join(' · ')}</span>`
              : ''),
          'ok'
        );
      } else {
        importMessage(
          `✅ <b>${bn(summary.inserted)}</b>টি নতুন কার্ড সাইটে যোগ হয়েছে (আগেই ছিল ${bn(summary.existing)}টি)।<br>Job Circulars পেজে দেখুন — দাম সবগুলোতে ৳${bn(summary.fee || 99)}, প্যানেল থেকে বদলে নিন।`,
          'ok'
        );
        toast(`${bn(summary.inserted)}টি কার্ড যোগ হয়েছে ✅`);
        await load({ quiet: true });
      }
    } catch (error) {
      importMessage(`❌ ${esc(error.message)}${error.detail ? `<br>${esc(error.detail)}` : ''}`, 'bad');
    } finally {
      setBusy(false, '');
      if (el.importStatus) el.importStatus.textContent = '';
    }
  }

  // ------------------------------------------------------- telegram setup
  function setupMessage(text, tone = 'warn') {
    if (!el.setupMsg) return;
    if (!text) {
      el.setupMsg.hidden = true;
      el.setupMsg.textContent = '';
      return;
    }
    el.setupMsg.hidden = false;
    el.setupMsg.dataset.tone = tone;
    el.setupMsg.innerHTML = text;
  }

  function renderSetup(data) {
    const telegram = data.telegram || {};
    const enabled = Boolean(telegram.enabled);
    const savedInDashboard = telegram.source === 'dashboard';

    if (el.connected) el.connected.hidden = !enabled;
    if (el.connText) {
      const parts = [];
      if (telegram.chatId) parts.push(`চ্যাট: ${telegram.chatId}`);
      if (telegram.source === 'env') parts.push('(Vercel env থেকে)');
      if (telegram.source === 'dashboard') parts.push('(এখানে সেভ করা)');
      parts.push(telegram.dailyHeartbeat === false ? '· দৈনিক পিং বন্ধ' : '· দৈনিক পিং চালু');
      el.connText.textContent = parts.join(' ') || 'Telegram সংযুক্ত';
    }

    // Show the form when it is needed (not configured) or the admin asked for it.
    const wantsForm = !enabled || state.showSetupForm;
    if (el.setup) el.setup.hidden = !wantsForm;
    if (el.setupStatus) {
      el.setupStatus.textContent = state.loadingSetup
        ? 'একটু অপেক্ষা করুন…'
        : enabled && !state.showSetupForm
          ? ''
          : '';
    }
    if (!wantsForm) return;

    if (el.heartbeat && !state.heartbeatTouched) {
      el.heartbeat.checked = telegram.dailyHeartbeat !== false;
    }
    if (savedInDashboard && telegram.hasToken && el.token && !el.token.value) {
      el.token.placeholder = 'সেভ করা আছে — বদলাতে চাইলে নতুন টোকেন পেস্ট করুন';
    }
    if (telegram.hasChat && el.chat && !el.chat.value && telegram.chatId) {
      el.chat.placeholder = `সেভ করা আছে (${telegram.chatId})`;
    }
  }

  function renderChatChoices(chats) {
    if (!el.chats) return;
    if (!chats || !chats.length) {
      el.chats.innerHTML = '';
      return;
    }
    el.chats.innerHTML = chats.map((chat) => {
      const label = `${esc(chat.title || chat.username || chat.id)} — ${esc(String(chat.id))}`;
      return `<button class="tt-chat" type="button" data-chat="${esc(String(chat.id))}">${label}</button>`;
    }).join('');
    el.chats.querySelectorAll('[data-chat]').forEach((button) => {
      button.addEventListener('click', () => {
        if (el.chat) el.chat.value = button.dataset.chat;
        setupMessage('✅ চ্যাট নির্বাচন হয়েছে — এখন <b>সেভ ও টেস্ট মেসেজ</b> চাপুন।', 'ok');
      });
    });
  }

  async function discoverChats() {
    const token = String(el.token?.value || '').trim();
    setupMessage('');
    if (!token) {
      setupMessage('আগে BotFather-এর টোকেনটা পেস্ট করুন।', 'warn');
      return;
    }
    state.loadingSetup = true;
    setBusy(true, 'টোকেন যাচাই হচ্ছে…');
    try {
      const data = await api('/api/admin/teletalk/telegram/discover', {
        method: 'POST',
        body: JSON.stringify({ botToken: token })
      });
      const botLabel = data.bot?.username ? `@${data.bot.username}` : 'বট';
      if (data.empty) {
        setupMessage(`✅ টোকেন ঠিক আছে (${esc(botLabel)}), কিন্তু এই বটকে এখনো কোনো মেসেজ যায়নি।<br>Telegram-এ <b>${esc(botLabel)}</b> খুলে Start চেপে একটা মেসেজ পাঠান, তারপর আবার “চ্যাট খুঁজুন” চাপুন।`, 'warn');
      } else {
        setupMessage(`✅ টোকেন ঠিক আছে (${esc(botLabel)})। নিচের তালিকা থেকে আপনার চ্যাটে ক্লিক করুন।`, 'ok');
      }
      renderChatChoices(data.chats || []);
    } catch (error) {
      renderChatChoices([]);
      setupMessage(`❌ ${esc(error.message)}${error.hint ? `<br>${esc(error.hint)}` : ''}`, 'bad');
    } finally {
      state.loadingSetup = false;
      setBusy(false, '');
    }
  }

  async function saveAndTest() {
    const token = String(el.token?.value || '').trim();
    const chatId = String(el.chat?.value || '').trim();
    setupMessage('');
    if (!token && !chatId) {
      setupMessage('টোকেন আর চ্যাট আইডি দুটোই লাগবে।', 'warn');
      return;
    }
    state.loadingSetup = true;
    setBusy(true, 'সেভ হচ্ছে…');
    try {
      const payload = { dailyHeartbeat: Boolean(el.heartbeat?.checked) };
      if (token) payload.botToken = token;
      if (chatId) payload.chatId = chatId;
      await api('/api/admin/teletalk/settings', { method: 'POST', body: JSON.stringify(payload) });

      if (el.setupStatus) el.setupStatus.textContent = 'টেস্ট মেসেজ পাঠানো হচ্ছে…';
      try {
        await api('/api/admin/teletalk/telegram/test', { method: 'POST', body: JSON.stringify({}) });
        setupMessage('✅ সেভ হয়েছে এবং টেস্ট মেসেজ পাঠানো হয়েছে — Telegram দেখুন।', 'ok');
        toast('Telegram সংযোগ সফল ✅');
        if (el.token) el.token.value = '';
        state.showSetupForm = false;
      } catch (error) {
        setupMessage(`⚠️ সেভ হয়েছে, কিন্তু টেস্ট মেসেজ যায়নি: ${esc(error.message)}${error.hint ? `<br>${esc(error.hint)}` : ''}`, 'bad');
      }
      await load({ quiet: true });
    } catch (error) {
      setupMessage(`❌ ${esc(error.message)}${error.hint ? `<br>${esc(error.hint)}` : ''}`, 'bad');
    } finally {
      state.loadingSetup = false;
      setBusy(false, '');
      if (el.setupStatus) el.setupStatus.textContent = '';
    }
  }

  function renderRows(data) {
    if (!el.rows) return;
    const rows = data.recent || [];
    el.rows.innerHTML = rows.map((row) => {
      const org = row.orgNameBn || row.orgName || '—';
      const title = row.titleBn || row.title || '—';
      const notified = row.notifiedAt
        ? '<span class="tt-pill" data-tone="sent">পাঠানো হয়েছে</span>'
        : '<span class="tt-pill" data-tone="new">নতুন</span>';
      const link = row.url
        ? `<a class="tt-link" href="${esc(row.url)}" target="_blank" rel="noopener noreferrer">খুলুন ↗</a>`
        : '—';
      return `<tr>
        <td>${esc(org)}</td>
        <td>${esc(title)}${row.vacancy ? ` <span class="tt-muted">(${bn(row.vacancy)} জন)</span>` : ''}</td>
        <td>${dateBn(row.deadlineAt)}</td>
        <td>${timeBn(row.firstSeenAt)}</td>
        <td>${notified}</td>
        <td>${link}</td>
      </tr>`;
    }).join('');
    el.empty.hidden = rows.length > 0;
  }

  function renderRuns(data) {
    if (!el.runRows) return;
    const runs = data.runs || [];
    el.runRows.innerHTML = runs.map((run) => `<tr>
      <td>${timeBn(run.startedAt)}</td>
      <td><span class="tt-pill" data-tone="${run.fresh ? 'new' : ''}">${esc(run.status)}</span></td>
      <td>${bn(run.fetched)}</td>
      <td>${bn(run.fresh)}</td>
      <td>${bn(run.notified)}</td>
      <td class="tt-muted">${esc(run.detail || '')}</td>
    </tr>`).join('');
    el.runsEmpty.hidden = runs.length > 0;
  }

  async function load({ quiet = false } = {}) {
    if (state.fetching) return;
    state.fetching = true;
    if (!quiet) setBusy(true, 'লোড হচ্ছে…');
    try {
      const data = await api('/api/admin/teletalk');
      state.lastData = data;
      renderNote(data);
      renderCards(data);
      renderSetup(data);
      renderRows(data);
      renderRuns(data);
    } catch (error) {
      toast(`লোড করা যায়নি: ${error.message}`);
    } finally {
      state.fetching = false;
      if (!quiet) setBusy(false, '');
    }
  }

  async function runCheck({ seed = false, dryRun = false } = {}) {
    if (state.loading) return;
    setBusy(true, seed ? 'Baseline সেট হচ্ছে…' : dryRun ? 'পরীক্ষামূলক চেক চলছে…' : 'চেক চলছে…');
    try {
      const data = await api('/api/admin/teletalk/check', {
        method: 'POST',
        body: JSON.stringify({ seed, dryRun })
      });
      const summary = data.summary || {};
      const label = {
        baseline: `Baseline সম্পন্ন — ${bn(summary.fetched)}টি পদ রেকর্ড হলো (কোনো নোটিফিকেশন যায়নি)।`,
        no_new: 'নতুন কোনো সার্কুলার নেই।',
        notified: `${bn(summary.circulars)}টি নতুন সার্কুলার — ${bn(summary.notified)}টি মেসেজ পাঠানো হয়েছে।`,
        stored_only: `${bn(summary.circulars)}টি নতুন সার্কুলার পাওয়া গেছে; Telegram বন্ধ তাই শুধু এখানে জমা হলো।`,
        notify_failed: 'নতুন সার্কুলার পাওয়া গেছে, কিন্তু Telegram মেসেজ পাঠাতে ব্যর্থ — টোকেন/চ্যাট আইডি দেখুন।',
        dry_run: `পরীক্ষা: ${bn(summary.fresh)}টি নতুন পদ পাওয়া যেত (কিছু পাঠানো হয়নি)।`,
        migration_pending: 'ডেটাবেস টেবিল নেই — আগে SQL চালান।',
        fetch_failed: `Teletalk থেকে ডেটা আনা যায়নি: ${summary.detail || ''}`,
        empty_payload: 'Teletalk API খালি তালিকা দিয়েছে — কিছুক্ষণ পরে আবার চেষ্টা করুন।'
      }[summary.status] || `সম্পন্ন: ${summary.status}`;
      toast(label);
      await load({ quiet: true });
    } catch (error) {
      toast(`চেক ব্যর্থ: ${error.message}`);
    } finally {
      setBusy(false, '');
    }
  }

  function bind() {
    el.refresh?.addEventListener('click', () => load());
    el.importPreview?.addEventListener('click', () => runImport({ dryRun: true }));
    el.importSql?.addEventListener('click', () => downloadImportSql());
    el.importRun?.addEventListener('click', () => {
      const ok = window.confirm(
        'সব সরকারি পদ আলাদা কার্ড হিসেবে আপনার সাইটে যোগ হবে (দাম ৳৯৯ ধরা হবে, মেয়াদোত্তীর্ণগুলোও থাকবে “মেয়াদ শেষ” ট্যাগ নিয়ে)।\n\nদুইবার চাপলেও ডুপ্লিকেট হবে না, আর আপনার নিজের বানানো কার্ড বদলাবে না। চালিয়ে যাবেন?'
      );
      if (ok) runImport({ dryRun: false });
    });
    el.heartbeat?.addEventListener('change', () => {
      state.heartbeatTouched = true;
    });
    el.discover?.addEventListener('click', discoverChats);
    el.save?.addEventListener('click', saveAndTest);
    el.change?.addEventListener('click', () => {
      state.showSetupForm = true;
      renderSetup(state.lastData || {});
      el.token?.focus();
    });
    el.check?.addEventListener('click', () => runCheck({}));
    el.dryRun?.addEventListener('click', () => runCheck({ dryRun: true }));
    el.seed?.addEventListener('click', () => {
      if (window.confirm('Baseline রিসেট করলে বর্তমান সব সার্কুলার "দেখা হয়েছে" হিসেবে রেকর্ড হবে — পুরোনোগুলোর আর নোটিফিকেশন আসবে না। চালিয়ে যাবেন?')) {
        runCheck({ seed: true });
      }
    });
  }

  bind();
  boot();
})();
