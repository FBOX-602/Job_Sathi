(function () {
  'use strict';

  const gateEl = document.getElementById('adlGate');
  const bodyEl = document.getElementById('adlBody');
  const whoEl = document.getElementById('adlWho');
  const signInBtn = document.getElementById('adlSignIn');
  const signOutBtn = document.getElementById('adlSignOut');
  const form = document.getElementById('adlForm');
  const urlInput = document.getElementById('adlDocUploadUrl');
  const saveBtn = document.getElementById('adlSaveBtn');
  const testLink = document.getElementById('adlTestLink');
  const statusEl = document.getElementById('adlStatus');
  const metaEl = document.getElementById('adlMeta');

  let sb = null;
  let token = '';

  function setStatus(msg, isErr) {
    statusEl.hidden = !msg;
    statusEl.textContent = msg || '';
    statusEl.classList.toggle('is-err', Boolean(isErr));
  }

  function updateTestLink(url) {
    if (url && /^https?:\/\//i.test(url)) {
      testLink.href = url;
      testLink.hidden = false;
    } else {
      testLink.hidden = true;
    }
  }

  async function api(path, opts) {
    const headers = Object.assign({ Authorization: 'Bearer ' + token }, (opts && opts.headers) || {});
    const res = await fetch(path, Object.assign({}, opts, { headers }));
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || 'অনুরোধ সফল হয়নি।');
    return data;
  }

  async function loadLinks() {
    const data = await api('/api/admin/links');
    urlInput.value = data.doc_upload_url || '';
    updateTestLink(data.doc_upload_url || '');
    if (data.updated_at) {
      const dt = new Date(data.updated_at).toLocaleString('bn-BD');
      metaEl.textContent = `সর্বশেষ আপডেট: ${dt}${data.updated_by ? ' • ' + data.updated_by : ''}`;
    } else {
      metaEl.textContent = 'এখনো কোনো লিংক সেভ করা হয়নি।';
    }
  }

  async function boot() {
    const cfg = await fetch('/api/public-config').then((r) => r.json());
    sb = window.supabase.createClient(cfg.supabaseUrl, cfg.supabaseAnonKey);
    const { data: { session } } = await sb.auth.getSession();

    if (!session) {
      gateEl.hidden = false;
      bodyEl.hidden = true;
      return;
    }

    token = session.access_token;
    try {
      const who = await api('/api/admin/whoami');
      whoEl.textContent = who.email || session.user.email || 'Admin';
      gateEl.hidden = true;
      bodyEl.hidden = false;
      await loadLinks();
    } catch (err) {
      gateEl.hidden = false;
      bodyEl.hidden = true;
      alert(err.message || 'আপনার অ্যাডমিন অ্যাক্সেস নেই।');
    }
  }

  signInBtn?.addEventListener('click', () => {
    if (!sb) return;
    sb.auth.signInWithOAuth({
      provider: 'google',
      options: { redirectTo: window.location.origin + '/admin-links.html' }
    });
  });

  signOutBtn?.addEventListener('click', async (e) => {
    e.preventDefault();
    if (sb) await sb.auth.signOut();
    window.location.reload();
  });

  form?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const url = String(urlInput.value || '').trim();
    saveBtn.disabled = true;
    saveBtn.textContent = 'সেভ হচ্ছে...';
    setStatus('');
    try {
      const saved = await api('/api/admin/links', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ doc_upload_url: url })
      });
      urlInput.value = saved.doc_upload_url || url;
      updateTestLink(saved.doc_upload_url || url);
      setStatus('✓ লিংক সফলভাবে সেভ হয়েছে! এখন ডকুমেন্ট ভল্টের বাটনে ক্লিক করলে এই লিংকটাই খুলবে।', false);
      if (saved.updated_at) {
        metaEl.textContent = `সর্বশেষ আপডেট: ${new Date(saved.updated_at).toLocaleString('bn-BD')}${saved.updated_by ? ' • ' + saved.updated_by : ''}`;
      }
    } catch (err) {
      setStatus(err.message || 'লিংক সেভ করা যায়নি।', true);
    } finally {
      saveBtn.disabled = false;
      saveBtn.textContent = 'লিংক সেভ করুন ✓';
    }
  });

  boot().catch((err) => {
    gateEl.hidden = false;
    console.error('[admin-links]', err);
  });
})();
