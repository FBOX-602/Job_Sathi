const { Readable } = require('stream');
const { google } = require('googleapis');

const ROOT_FOLDER_NAME = 'Client_Storage';

function isDriveConfigured() {
  return Boolean(
    process.env.GOOGLE_DRIVE_CLIENT_ID &&
    process.env.GOOGLE_DRIVE_CLIENT_SECRET &&
    process.env.GOOGLE_DRIVE_REFRESH_TOKEN
  );
}

function getDriveClient() {
  if (!isDriveConfigured()) {
    throw new Error('Google Drive backend credentials are not configured yet.');
  }
  const oauth2Client = new google.auth.OAuth2(
    process.env.GOOGLE_DRIVE_CLIENT_ID,
    process.env.GOOGLE_DRIVE_CLIENT_SECRET,
    process.env.GOOGLE_DRIVE_REDIRECT_URI || 'http://localhost:3456/oauth2callback'
  );
  oauth2Client.setCredentials({
    refresh_token: process.env.GOOGLE_DRIVE_REFRESH_TOKEN
  });
  return google.drive({ version: 'v3', auth: oauth2Client });
}

async function findOrCreateFolder(drive, name, parentId = null) {
  const escaped = name.replace(/'/g, "\\'");
  const queryParts = [
    `name = '${escaped}'`,
    `mimeType = 'application/vnd.google-apps.folder'`,
    `trashed = false`
  ];
  if (parentId) {
    queryParts.push(`'${parentId}' in parents`);
  }

  const listRes = await drive.files.list({
    q: queryParts.join(' and '),
    fields: 'files(id, name)',
    spaces: 'drive',
    pageSize: 5
  });

  if (listRes.data.files && listRes.data.files.length > 0) {
    return listRes.data.files[0].id;
  }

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

async function ensureRootStorageFolder(drive) {
  if (process.env.GOOGLE_DRIVE_ROOT_FOLDER_ID) {
    try {
      const check = await drive.files.get({
        fileId: process.env.GOOGLE_DRIVE_ROOT_FOLDER_ID,
        fields: 'id, trashed'
      });
      if (check.data && !check.data.trashed) {
        return check.data.id;
      }
    } catch (_) {}
  }
  return findOrCreateFolder(drive, ROOT_FOLDER_NAME, null);
}

async function isFolderAccessible(drive, folderId) {
  if (!folderId) return false;
  try {
    const res = await drive.files.get({
      fileId: folderId,
      fields: 'id, trashed'
    });
    return Boolean(res.data && !res.data.trashed);
  } catch (_) {
    return false;
  }
}

async function ensureClientFolders(profile, supabaseAdmin) {
  const drive = getDriveClient();
  const storageRootId = await ensureRootStorageFolder(drive);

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
  const photoFolderId = hasRoot && hasPhoto
    ? profile.drive_photo_folder_id
    : await findOrCreateFolder(drive, 'Profile_Photo', clientFolderId);
  const docsFolderId = hasRoot && hasDocs
    ? profile.drive_docs_folder_id
    : await findOrCreateFolder(drive, 'Documents', clientFolderId);

  const { error } = await supabaseAdmin
    .from('profiles')
    .update({
      drive_root_folder_id: clientFolderId,
      drive_photo_folder_id: photoFolderId,
      drive_docs_folder_id: docsFolderId
    })
    .eq('id', profile.id);

  if (error) {
    throw new Error(`Failed to save Drive folder IDs: ${error.message}`);
  }

  return {
    rootFolderId: clientFolderId,
    photoFolderId,
    docsFolderId
  };
}

async function uploadBufferToDrive({ parentFolderId, fileName, mimeType, buffer }) {
  const drive = getDriveClient();
  const res = await drive.files.create({
    requestBody: {
      name: fileName,
      parents: [parentFolderId]
    },
    media: {
      mimeType,
      body: Readable.from(buffer)
    },
    fields: 'id, name, mimeType, size'
  });
  return res.data;
}

async function replaceDriveFile({ fileId, fileName, mimeType, buffer }) {
  const drive = getDriveClient();
  const res = await drive.files.update({
    fileId,
    requestBody: {
      name: fileName
    },
    media: {
      mimeType,
      body: Readable.from(buffer)
    },
    fields: 'id, name, mimeType, size'
  });
  return res.data;
}

async function getDriveFileStream(fileId) {
  const drive = getDriveClient();
  const meta = await drive.files.get({
    fileId,
    fields: 'id, name, mimeType, size'
  });
  const streamRes = await drive.files.get(
    { fileId, alt: 'media' },
    { responseType: 'stream' }
  );
  return {
    meta: meta.data,
    stream: streamRes.data
  };
}

async function deleteDriveFile(fileId) {
  const drive = getDriveClient();
  try {
    await drive.files.delete({ fileId });
  } catch (err) {
    if (err && err.code === 404) return;
    throw err;
  }
}

module.exports = {
  isDriveConfigured,
  getDriveClient,
  ensureRootStorageFolder,
  ensureClientFolders,
  uploadBufferToDrive,
  replaceDriveFile,
  getDriveFileStream,
  deleteDriveFile
};
