'use strict';

const { Readable } = require('stream');
const { google } = require('googleapis');
const { getConfig } = require('./config');

const ROOT_FOLDER_NAME = 'Client_Storage';

function driveSettings(config = getConfig()) {
  return config?.drive || {};
}

function isDriveConfigured(config = getConfig()) {
  const drive = driveSettings(config);
  return Boolean(drive.clientId && drive.clientSecret && drive.refreshToken);
}

function getDriveClient(config = getConfig()) {
  if (!isDriveConfigured(config)) {
    throw new Error('Google Drive backend credentials are not configured yet.');
  }
  const drive = driveSettings(config);
  const oauth2Client = new google.auth.OAuth2(
    drive.clientId,
    drive.clientSecret,
    drive.redirectUri || 'http://localhost:3456/oauth2callback'
  );
  oauth2Client.setCredentials({ refresh_token: drive.refreshToken });
  return google.drive({ version: 'v3', auth: oauth2Client });
}

async function findOrCreateFolder(drive, name, parentId = null) {
  const escaped = String(name).replace(/'/g, "\\'");
  const queryParts = [`name = '${escaped}'`, "mimeType = 'application/vnd.google-apps.folder'", 'trashed = false'];
  if (parentId) queryParts.push(`'${parentId}' in parents`);

  const listRes = await drive.files.list({
    q: queryParts.join(' and '),
    fields: 'files(id, name)',
    spaces: 'drive',
    pageSize: 5
  });

  if (listRes.data.files && listRes.data.files.length > 0) return listRes.data.files[0].id;

  const createRes = await drive.files.create({
    requestBody: {
      name,
      mimeType: 'application/vnd.google-apps.folder',
      ...(parentId ? { parents: [parentId] } : {})
    },
    fields: 'id'
  });
  return createRes.data.id;
}

async function ensureRootStorageFolder(drive, config = getConfig()) {
  const configuredId = driveSettings(config).rootFolderId;
  if (configuredId) {
    try {
      const check = await drive.files.get({ fileId: configuredId, fields: 'id, trashed' });
      if (check.data && !check.data.trashed) return check.data.id;
    } catch {
      /* fall through to find-or-create */
    }
  }
  return findOrCreateFolder(drive, ROOT_FOLDER_NAME, null);
}

async function isFolderAccessible(drive, folderId) {
  if (!folderId) return false;
  try {
    const res = await drive.files.get({ fileId: folderId, fields: 'id, trashed' });
    return Boolean(res.data && !res.data.trashed);
  } catch {
    return false;
  }
}

async function ensureClientFolders(profile, supabaseAdmin, config = getConfig()) {
  const drive = getDriveClient(config);
  const storageRootId = await ensureRootStorageFolder(drive, config);

  const [hasRoot, hasPhoto, hasDocs] = await Promise.all([
    isFolderAccessible(drive, profile.drive_root_folder_id),
    isFolderAccessible(drive, profile.drive_photo_folder_id),
    isFolderAccessible(drive, profile.drive_docs_folder_id)
  ]);

  if (hasRoot && hasPhoto && hasDocs) {
    return {
      rootFolderId: profile.drive_root_folder_id,
      photoFolderId: profile.drive_photo_folder_id,
      docsFolderId: profile.drive_docs_folder_id
    };
  }

  const clientFolderId = hasRoot
    ? profile.drive_root_folder_id
    : await findOrCreateFolder(drive, profile.client_code, storageRootId);
  const photoFolderId =
    hasRoot && hasPhoto
      ? profile.drive_photo_folder_id
      : await findOrCreateFolder(drive, 'Profile_Photo', clientFolderId);
  const docsFolderId =
    hasRoot && hasDocs ? profile.drive_docs_folder_id : await findOrCreateFolder(drive, 'Documents', clientFolderId);

  const { error } = await supabaseAdmin
    .from('profiles')
    .update({
      drive_root_folder_id: clientFolderId,
      drive_photo_folder_id: photoFolderId,
      drive_docs_folder_id: docsFolderId
    })
    .eq('id', profile.id);

  if (error) throw new Error(`Failed to save Drive folder IDs: ${error.message}`);

  return { rootFolderId: clientFolderId, photoFolderId, docsFolderId };
}

async function uploadBufferToDrive({ parentFolderId, fileName, mimeType, buffer }, config = getConfig()) {
  const drive = getDriveClient(config);
  const res = await drive.files.create({
    requestBody: { name: fileName, parents: [parentFolderId] },
    media: { mimeType, body: Readable.from(buffer) },
    fields: 'id, name, mimeType, size'
  });
  return res.data;
}

async function replaceDriveFile({ fileId, fileName, mimeType, buffer }, config = getConfig()) {
  const drive = getDriveClient(config);
  const res = await drive.files.update({
    fileId,
    requestBody: { name: fileName },
    media: { mimeType, body: Readable.from(buffer) },
    fields: 'id, name, mimeType, size'
  });
  return res.data;
}

async function getDriveFileStream(fileId, config = getConfig()) {
  const drive = getDriveClient(config);
  const meta = await drive.files.get({ fileId, fields: 'id, name, mimeType, size' });
  const streamRes = await drive.files.get({ fileId, alt: 'media' }, { responseType: 'stream' });
  return { meta: meta.data, stream: streamRes.data };
}

/**
 * Google API errors hide the useful part inside `response.data`
 * (e.g. `invalid_grant` / `Token has been expired or revoked.`) while
 * `error.code` is only the HTTP status. Pull out the real reason.
 */
function describeDriveError(error) {
  const data = error?.response?.data;
  const nested = data?.error;
  const reason = typeof nested === 'string' ? nested : nested?.message || error?.errors?.[0]?.reason || '';
  const description = data?.error_description || (typeof nested === 'object' ? nested?.message : '') || '';
  const status = Number(error?.response?.status || (typeof error?.code === 'number' ? error.code : 0)) || null;
  const fallback = typeof error?.message === 'string' ? error.message : '';
  return {
    status,
    reason: String(reason || '').slice(0, 120),
    description: String(description || '').slice(0, 200),
    // Prefer the machine-readable reason; keep the HTTP status for context.
    summary: reason ? `${status ? `${status} ` : ''}${reason}`.trim() : status ? String(status) : fallback.slice(0, 200)
  };
}

/**
 * Read-only health probe for the operator: does the stored refresh token still
 * work, and is there room left on that Drive? Never throws, never writes.
 *
 * @returns {Promise<{configured:boolean, reachable:boolean, error:string|null,
 *   account:string|null, quota:{limit:number|null, usage:number|null, free:number|null}|null}>}
 */
async function probeDrive(config = getConfig()) {
  const result = { configured: isDriveConfigured(config), reachable: false, error: null, account: null, quota: null };
  if (!result.configured) {
    result.error = 'not_configured';
    return result;
  }
  try {
    const drive = getDriveClient(config);
    const res = await drive.about.get({ fields: 'user(emailAddress),storageQuota(limit,usage)' });
    result.reachable = true;
    const email = res.data?.user?.emailAddress || '';
    // Mask the address: healthz is a public endpoint.
    result.account = email ? `${email.slice(0, 2)}***@${email.split('@')[1] || ''}` : null;
    const quota = res.data?.storageQuota || {};
    const limit = quota.limit ? Number(quota.limit) : null;
    const usage = quota.usage ? Number(quota.usage) : null;
    result.quota = {
      limit,
      usage,
      free: limit !== null && usage !== null ? Math.max(0, limit - usage) : null
    };
  } catch (error) {
    const detail = describeDriveError(error);
    result.reachable = false;
    result.error = detail.summary || 'drive_probe_failed';
    result.status = detail.status;
    result.reason = detail.reason || null;
    result.description = detail.description || null;
  }
  return result;
}

async function deleteDriveFile(fileId, config = getConfig()) {
  const drive = getDriveClient(config);
  try {
    await drive.files.delete({ fileId });
  } catch (err) {
    if (err && err.code === 404) return;
    throw err;
  }
}

module.exports = {
  ROOT_FOLDER_NAME,
  isDriveConfigured,
  getDriveClient,
  ensureRootStorageFolder,
  ensureClientFolders,
  uploadBufferToDrive,
  replaceDriveFile,
  getDriveFileStream,
  deleteDriveFile,
  probeDrive,
  describeDriveError
};
