const { google } = require('googleapis');

const DEFAULT_SHEET_ID = '1pB3idlbA4_SJDcv2JVuCRDdtNLh5pJ4yzr5GvWeUaXA';
const SHEET_TAB = 'Payment Submissions';

const ALLOWED_PAYMENT_STATUS = new Set(['Pending', 'Verified', 'Rejected']);
const ALLOWED_WORK_STATUS = new Set([
  'Pending',
  'In Progress',
  'Completed',
  'Rejected',
  'Awaiting Payment',
  'Payment Confirmed',
  'Order Received',
  'Under Review',
  'Processing',
  'Waiting for Customer',
  'Cancelled',
  'Refunded'
]);

function getSpreadsheetId() {
  return String(process.env.GOOGLE_SHEET_ID || '').trim();
}

function isSheetsConfigured() {
  return Boolean(
    process.env.ENABLE_GOOGLE_SHEETS === 'true' &&
    process.env.GOOGLE_DRIVE_CLIENT_ID &&
    process.env.GOOGLE_DRIVE_CLIENT_SECRET &&
    process.env.GOOGLE_DRIVE_REFRESH_TOKEN &&
    getSpreadsheetId()
  );
}

function getSheetsClient() {
  if (!isSheetsConfigured()) {
    throw new Error('Google Sheets OAuth credentials are not configured yet.');
  }
  const oauth2Client = new google.auth.OAuth2(
    process.env.GOOGLE_DRIVE_CLIENT_ID,
    process.env.GOOGLE_DRIVE_CLIENT_SECRET,
    process.env.GOOGLE_DRIVE_REDIRECT_URI || 'http://localhost:3456/oauth2callback'
  );
  oauth2Client.setCredentials({
    refresh_token: process.env.GOOGLE_DRIVE_REFRESH_TOKEN
  });
  return google.sheets({ version: 'v4', auth: oauth2Client });
}

async function appendOrderToSheet(order) {
  const sheets = getSheetsClient();
  const spreadsheetId = getSpreadsheetId();
  const timestamp = new Date().toLocaleString('en-GB', {
    timeZone: 'Asia/Dhaka',
    hour12: true
  });

  const row = [
    timestamp,
    order.customer_name || '',
    order.phone_number || '',
    order.email || '',
    order.payment_method || '',
    order.trx_id || '',
    `BDT ${order.amount}`,
    order.order_id || '',
    'Pending',
    'Pending',
    '',
    order.client_code || ''
  ];

  await sheets.spreadsheets.values.append({
    spreadsheetId,
    range: `'${SHEET_TAB}'!A:L`,
    valueInputOption: 'USER_ENTERED',
    requestBody: {
      values: [row]
    }
  });

  return true;
}

async function fetchSheetOrderStatuses() {
  if (!isSheetsConfigured()) return {};
  const sheets = getSheetsClient();
  const spreadsheetId = getSpreadsheetId();

  const res = await sheets.spreadsheets.values.get({
    spreadsheetId,
    range: `'${SHEET_TAB}'!H2:K1000`
  });

  const rows = res.data.values || [];
  const map = {};
  for (const row of rows) {
    const orderId = String(row[0] || '').trim();
    if (!orderId) continue;
    const rawPay = String(row[1] || 'Pending').trim();
    const rawWork = String(row[2] || 'Pending').trim();
    const notes = String(row[3] || '').trim();
    map[orderId] = {
      payment_status: ALLOWED_PAYMENT_STATUS.has(rawPay) ? rawPay : 'Pending',
      work_status: ALLOWED_WORK_STATUS.has(rawWork) ? rawWork : 'Pending',
      admin_notes: notes
    };
  }
  return map;
}

async function updateSheetOrderStatus(orderId, { payment_status, work_status, admin_notes }) {
  if (!isSheetsConfigured() || !orderId) return false;
  const sheets = getSheetsClient();
  const spreadsheetId = getSpreadsheetId();

  const res = await sheets.spreadsheets.values.get({
    spreadsheetId,
    range: `'${SHEET_TAB}'!H2:H1000`
  });

  const rows = res.data.values || [];
  const idx = rows.findIndex(r => String(r[0] || '').trim() === orderId);
  if (idx === -1) return false;

  const rowNum = idx + 2;
  await sheets.spreadsheets.values.update({
    spreadsheetId,
    range: `'${SHEET_TAB}'!I${rowNum}:K${rowNum}`,
    valueInputOption: 'USER_ENTERED',
    requestBody: {
      values: [[
        ALLOWED_PAYMENT_STATUS.has(payment_status) ? payment_status : 'Pending',
        ALLOWED_WORK_STATUS.has(work_status) ? work_status : 'Pending',
        String(admin_notes || '')
      ]]
    }
  });
  return true;
}

module.exports = {
  getSpreadsheetId,
  isSheetsConfigured,
  appendOrderToSheet,
  fetchSheetOrderStatuses,
  updateSheetOrderStatus
};
