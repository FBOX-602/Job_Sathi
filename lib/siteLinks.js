'use strict';

const DEFAULT_LINK_KEY = 'doc_upload_form';

function validateHttpUrl(raw) {
  const s = String(raw || '').trim();
  if (!s) return { ok: false, error: 'লিংকটি ফাঁকা রাখা যাবে না।' };
  if (s.length > 1000) return { ok: false, error: 'লিংকটি অনেক বেশি বড়।' };
  try {
    const u = new URL(s);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') {
      return { ok: false, error: 'শুধু https:// বা http:// লিংক গ্রহণযোগ্য।' };
    }
    return { ok: true, url: u.href };
  } catch {
    return { ok: false, error: 'সঠিক URL দিন (যেমন: https://forms.gle/... বা https://drive.google.com/...)' };
  }
}

async function getSiteLink(client, key = DEFAULT_LINK_KEY) {
  // Check dedicated site_links table first if present later
  try {
    const { data, error } = await client
      .from('site_links')
      .select('url, updated_at, updated_by')
      .eq('link_key', key)
      .maybeSingle();
    if (!error && data && data.url) {
      return { url: data.url, updated_at: data.updated_at || null, updated_by: data.updated_by || null };
    }
  } catch {
    /* fallback to admin_activity_logs */
  }

  // Fallback to existing public.admin_activity_logs so it works immediately with zero extra SQL
  const { data: rows, error } = await client
    .from('admin_activity_logs')
    .select('details, created_at, admin_user')
    .eq('action', 'site_link_updated')
    .eq('entity_type', 'site_link')
    .eq('entity_id', key)
    .order('created_at', { ascending: false })
    .limit(1);

  if (error || !Array.isArray(rows) || rows.length === 0) {
    return { url: '', updated_at: null, updated_by: null };
  }

  const latest = rows[0];
  const url = latest.details && typeof latest.details.url === 'string' ? latest.details.url : '';
  return { url, updated_at: latest.created_at || null, updated_by: latest.admin_user || null };
}

async function saveSiteLink(client, url, adminEmail, key = DEFAULT_LINK_KEY) {
  const checked = validateHttpUrl(url);
  if (!checked.ok) {
    const err = new Error(checked.error);
    err.statusCode = 400;
    throw err;
  }

  const cleanUrl = checked.url;
  const actor = String(adminEmail || 'admin').slice(0, 140);

  // Save to existing admin_activity_logs (append-only audit history, newest row wins)
  const { error } = await client.from('admin_activity_logs').insert({
    admin_user: actor,
    action: 'site_link_updated',
    entity_type: 'site_link',
    entity_id: key,
    details: { url: cleanUrl, key }
  });
  if (error) throw new Error(error.message);

  // Best-effort read-back verification
  return getSiteLink(client, key);
}

module.exports = { DEFAULT_LINK_KEY, validateHttpUrl, getSiteLink, saveSiteLink };
