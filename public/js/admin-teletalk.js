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
    loading: false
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
    toast: $('#ttToast')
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
    [el.check, el.dryRun, el.seed, el.refresh].forEach((button) => {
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
      const message = data?.error?.message || data?.message || `HTTP ${response.status}`;
      throw new Error(message);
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
      messages.push('📱 Telegram কনফিগার করা নেই — Vercel-এ <code>TELEGRAM_BOT_TOKEN</code> ও <code>TELEGRAM_CHAT_ID</code> যোগ করে Redeploy দিন। ততক্ষণ শনাক্ত হওয়া সার্কুলার শুধু এই পেজে জমা হবে।');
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
    if (el.cardLast) {
      el.cardLast.className = 'tt-card';
      el.cardLast.querySelector('b').style.fontSize = '1rem';
      el.cardLast.querySelector('b').textContent = lastRun ? timeBn(lastRun.startedAt) : '—';
      el.lastSub.textContent = lastRun ? `অবস্থা: ${lastRun.status}` : 'কোনো রান নেই';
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
    if (state.loading) return;
    if (!quiet) setBusy(true, 'লোড হচ্ছে…');
    try {
      const data = await api('/api/admin/teletalk');
      renderNote(data);
      renderCards(data);
      renderRows(data);
      renderRuns(data);
    } catch (error) {
      toast(`লোড করা যায়নি: ${error.message}`);
    } finally {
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
