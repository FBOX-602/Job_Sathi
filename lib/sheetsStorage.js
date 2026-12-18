'use strict';

const { google } = require('googleapis');
const { getConfig } = require('./config');

/**
 * Google Sheets integration.
 *
 * The Sheet is a *read-only mirror* for admin convenience: order statuses are
 * pulled from it by an authenticated admin endpoint, never by a customer GET.
 *
 * The column layout is validated before any data is trusted, so inserting a
 * column in the sheet can no longer silently shift statuses onto wrong orders.
 */

const SHEET_TAB_DEFAULT = 'Payment Submissions';

const EXPECTED_HEADERS = [
  'Timestamp',
  'Customer Name',
  'Phone Number',
  'Email Address',
  'Payment Method',
  'Transaction ID',
  'Amount',
  'Order ID',
  'Payment Status',
  'Work Status',
  'Admin Notes',
  'Client Code'
];

const STATUS_READ_RANGE = 'H:K'; // Order ID, Payment Status, Work Status, Admin Notes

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

function sheetSettings(config = getConfig()) {
  return config?.sheets || {};
}

function normalizeHeader(value) {
  return String(value || '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ');
}

function isSheetsConfigured(config = getConfig()) {
  const sheets = sheetSettings(config);
  const drive = config?.drive || {};
  return Boolean(
    sheets.enabled &&
      sheets.spreadsheetId &&
      drive.clientId &&
      drive.clientSecret &&
      drive.refreshToken
  );
}

function getSheetsClient(config = getConfig()) {
  if (!isSheetsConfigured(config)) throw new Error('Google Sheets OAuth credentials are not configured yet.');
  const drive = config.drive;
  const oauth2Client = new google.auth.OAuth2(
    drive.clientId,
    drive.clientSecret,
    drive.redirectUri || 'http://localhost:3456/oauth2callback'
  );
  oauth2Client.setCredentials({ refresh_token: drive.refreshToken });
  return google.sheets({ version: 'v4', auth: oauth2Client });
}

function tabName(config = getConfig()) {
  return sheetSettings(config).tab || SHEET_TAB_DEFAULT;
}

function spreadsheetId(config = getConfig()) {
  return sheetSettings(config).spreadsheetId || '';
}

/**
 * Compare the live header row with the expected contract.
 * @returns {{ok:boolean, missing:string[], unexpected:string[], misordered:boolean, headers:string[]}}
 */
function validateHeaders(headers) {
  const actual = (Array.isArray(headers) ? headers : []).map(normalizeHeader);
  const expected = EXPECTED_HEADERS.map(normalizeHeader);

  const missing = EXPECTED_HEADERS.filter((_, idx) => actual[idx] !== expected[idx] && !actual.includes(expected[idx]));
  const unexpected = actual.filter((header, idx) => header && expected[idx] !== header).slice(0, 20);
  const misordered = EXPECTED_HEADERS.some((_, idx) => actual[idx] !== undefined && actual[idx] !== '' && actual[idx] !== expected[idx]);

  return {
    ok: missing.length === 0 && !misordered,
    missing,
    unexpected,
    misordered,
    headers: Array.isArray(headers) ? headers : []
  };
}

async function appendOrderToSheet(order, config = getConfig()) {
  const sheets = getSheetsClient(config);
  const id = spreadsheetId(config);
  const timestamp = new Date().toLocaleString('en-GB', { timeZone: 'Asia/Dhaka', hour12: true });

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
    spreadsheetId: id,
    range: `'${tabName(config)}'!A:L`,
    valueInputOption: 'USER_ENTERED',
    requestBody: { values: [row] }
  });

  return true;
}

/**
 * Read status columns from the Sheet.
 * @returns {Promise<{ok:boolean, map:Record<string,object>, headerCheck:object, rowCount:number}>}
 */
async function fetchSheetOrderStatuses(config = getConfig()) {
  if (!isSheetsConfigured(config)) {
    return { ok: false, map: {}, headerCheck: { ok: false, missing: [], unexpected: [], misordered: false, headers: [] }, rowCount: 0, reason: 'not_configured' };
  }

  const sheets = getSheetsClient(config);
  const id = spreadsheetId(config);
  const tab = tabName(config);

  const headerRes = await sheets.spreadsheets.values.get({
    spreadsheetId: id,
    range: `'${tab}'!A1:L1`
  });
  const headerCheck = validateHeaders((headerRes.data.values || [])[0] || []);
  if (!headerCheck.ok) {
    return { ok: false, map: {}, headerCheck, rowCount: 0, reason: 'header_mismatch' };
  }

  const res = await sheets.spreadsheets.values.get({
    spreadsheetId: id,
    range: `'${tab}'!${STATUS_READ_RANGE}2:1000`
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
      admin_notes: notes.slice(0, 2000)
    };
  }

  return { ok: true, map, headerCheck, rowCount: rows.length };
}

async function updateSheetOrderStatus(orderId, { payment_status, work_status, admin_notes }, config = getConfig()) {
  if (!isSheetsConfigured(config) || !orderId) return false;
  const sheets = getSheetsClient(config);
  const id = spreadsheetId(config);
  const tab = tabName(config);

  const res = await sheets.spreadsheets.values.get({ spreadsheetId: id, range: `'${tab}'!H2:H1000` });
  const rows = res.data.values || [];
  const idx = rows.findIndex((row) => String(row[0] || '').trim() === orderId);
  if (idx === -1) return false;

  const rowNum = idx + 2;
  await sheets.spreadsheets.values.update({
    spreadsheetId: id,
    range: `'${tab}'!I${rowNum}:K${rowNum}`,
    valueInputOption: 'USER_ENTERED',
    requestBody: {
      values: [
        [
          ALLOWED_PAYMENT_STATUS.has(payment_status) ? payment_status : 'Pending',
          ALLOWED_WORK_STATUS.has(work_status) ? work_status : 'Pending',
          String(admin_notes || '').slice(0, 2000)
        ]
      ]
    }
  });
  return true;
}

module.exports = {
  EXPECTED_HEADERS,
  ALLOWED_PAYMENT_STATUS,
  ALLOWED_WORK_STATUS,
  validateHeaders,
  isSheetsConfigured,
  appendOrderToSheet,
  fetchSheetOrderStatuses,
  updateSheetOrderStatus,
  spreadsheetId,
  tabName
};
