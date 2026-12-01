require('dotenv').config();
const http = require('http');
const fs = require('fs');
const path = require('path');
const { google } = require('googleapis');
const { ensureRootStorageFolder } = require('../lib/driveStorage');

const CLIENT_ID = process.env.GOOGLE_DRIVE_CLIENT_ID;
const CLIENT_SECRET = process.env.GOOGLE_DRIVE_CLIENT_SECRET;
const REDIRECT_URI = process.env.GOOGLE_DRIVE_REDIRECT_URI || 'http://localhost:3456/oauth2callback';

if (!CLIENT_ID || !CLIENT_SECRET) {
  console.error('Error: Set GOOGLE_DRIVE_CLIENT_ID and GOOGLE_DRIVE_CLIENT_SECRET in .env first.');
  process.exit(1);
}

const parsedUrl = new URL(REDIRECT_URI);
const port = Number(parsedUrl.port) || 3456;
const callbackPath = parsedUrl.pathname || '/oauth2callback';

const oauth2Client = new google.auth.OAuth2(CLIENT_ID, CLIENT_SECRET, REDIRECT_URI);
const authUrl = oauth2Client.generateAuthUrl({
  access_type: 'offline',
  prompt: 'consent',
  scope: [
    'https://www.googleapis.com/auth/drive.file',
    'https://www.googleapis.com/auth/spreadsheets'
  ]
});

function upsertEnvVar(envContent, key, value) {
  const line = `${key}=${value}`;
  const regex = new RegExp(`^${key}=.*$`, 'm');
  if (regex.test(envContent)) {
    return envContent.replace(regex, line);
  }
  return envContent.trimEnd() + '\n' + line + '\n';
}

const server = http.createServer(async (req, res) => {
  const reqUrl = new URL(req.url, `http://localhost:${port}`);
  if (reqUrl.pathname !== callbackPath) {
    res.writeHead(404);
    return res.end('Not found');
  }

  const code = reqUrl.searchParams.get('code');
  const error = reqUrl.searchParams.get('error');

  if (error || !code) {
    res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(`<h3>Authorization failed: ${error || 'Missing code'}</h3>`);
    server.close();
    process.exit(1);
  }

  try {
    const { tokens } = await oauth2Client.getToken(code);
    if (!tokens.refresh_token) {
      throw new Error('No refresh_token returned. Revoke prior app access in your Google Account and retry.');
    }

    process.env.GOOGLE_DRIVE_REFRESH_TOKEN = tokens.refresh_token;
    oauth2Client.setCredentials(tokens);
    const drive = google.drive({ version: 'v3', auth: oauth2Client });
    const rootFolderId = await ensureRootStorageFolder(drive);

    const envPath = path.join(process.cwd(), '.env');
    let envText = fs.existsSync(envPath)
      ? fs.readFileSync(envPath, 'utf8')
      : fs.readFileSync(path.join(process.cwd(), '.env.example'), 'utf8');

    envText = upsertEnvVar(envText, 'GOOGLE_DRIVE_REFRESH_TOKEN', tokens.refresh_token);
    envText = upsertEnvVar(envText, 'GOOGLE_DRIVE_ROOT_FOLDER_ID', rootFolderId);
    if (!/^GOOGLE_SHEET_ID=/m.test(envText)) {
      envText = upsertEnvVar(envText, 'GOOGLE_SHEET_ID', '1pB3idlbA4_SJDcv2JVuCRDdtNLh5pJ4yzr5GvWeUaXA');
    }
    fs.writeFileSync(envPath, envText, 'utf8');

    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end('<h2>Google Drive authorized successfully!</h2><p>Client_Storage folder is ready and .env has been updated. You can close this tab.</p>');
    console.log('Success! Saved GOOGLE_DRIVE_REFRESH_TOKEN and GOOGLE_DRIVE_ROOT_FOLDER_ID to .env.');
    console.log('Client_Storage Folder ID:', rootFolderId);
  } catch (err) {
    console.error('Token exchange failed:', err.message);
    res.writeHead(500, { 'Content-Type': 'text/plain' });
    res.end('Error: ' + err.message);
  } finally {
    server.close();
  }
});

server.listen(port, '127.0.0.1', () => {
  console.log('\nOpen this URL in your browser as the Drive owner (fmdomar602@gmail.com) and approve access:\n');
  console.log(authUrl + '\n');
});
