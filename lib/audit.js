'use strict';

/**
 * Audit logging for privileged operations.
 *
 * Writes are best-effort: a logging failure must never break the user action,
 * but it is always reported to the application log.
 */

async function safeInsert(client, table, row, logger) {
  if (!client) return false;
  try {
    const { error } = await client.from(table).insert(row);
    if (error) {
      logger?.warn?.(`[audit] ${table} insert failed`, { errorMessage: error.message });
      return false;
    }
    return true;
  } catch (err) {
    logger?.warn?.(`[audit] ${table} insert threw`, { errorMessage: err.message });
    return false;
  }
}

async function logAdminActivity(client, { adminUser, action, entityType, entityId = '', details = {} }, logger) {
  return safeInsert(
    client,
    'admin_activity_logs',
    {
      admin_user: String(adminUser || 'unknown').slice(0, 200),
      action: String(action || 'unknown').slice(0, 100),
      entity_type: String(entityType || 'unknown').slice(0, 100),
      entity_id: String(entityId || '').slice(0, 200),
      details: details && typeof details === 'object' ? details : {}
    },
    logger
  );
}

async function logCredentialAccess(
  client,
  { userId, applicationId, action = 'reveal', ip = '', userAgent = '', success = true },
  logger
) {
  return safeInsert(
    client,
    'credential_access_logs',
    {
      user_id: userId || null,
      application_id: applicationId || null,
      action: String(action).slice(0, 40),
      ip_address: String(ip || '').slice(0, 64),
      user_agent: String(userAgent || '').slice(0, 300),
      success: Boolean(success)
    },
    logger
  );
}

async function logSheetSync(client, { orderId, direction = 'from_sheet', status, errorMessage = '', details = {} }, logger) {
  if (!orderId) return false;
  return safeInsert(
    client,
    'google_sheets_sync_logs',
    {
      order_id: String(orderId).slice(0, 100),
      direction: direction === 'to_sheet' ? 'to_sheet' : 'from_sheet',
      status: status === 'success' ? 'success' : 'failed',
      error_message: String(errorMessage || '').slice(0, 500),
      details: details && typeof details === 'object' ? details : {}
    },
    logger
  );
}

module.exports = { logAdminActivity, logCredentialAccess, logSheetSync };
