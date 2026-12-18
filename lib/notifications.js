'use strict';

/**
 * Notification contract shared by the API and the browser.
 *
 * The database columns are `title`, `message`, `order_id`, `is_read`.
 * An earlier frontend build expected `title_bn`/`body_bn`/`related_order_id`,
 * so the serializer exposes the canonical fields *and* legacy aliases. New
 * clients use the canonical names only.
 */

function serializeNotification(row) {
  if (!row || typeof row !== 'object') return null;

  const title = row.title ?? row.title_bn ?? row.title_en ?? '';
  const message = row.message ?? row.body_bn ?? row.body_en ?? '';
  const orderId = row.order_id ?? row.related_order_id ?? '';

  return {
    id: row.id ?? null,
    // Canonical
    title: String(title),
    message: String(message),
    order_id: String(orderId),
    is_read: Boolean(row.is_read),
    created_at: row.created_at ?? null,
    // Legacy aliases kept for older cached frontends
    title_bn: String(row.title_bn ?? title),
    title_en: String(row.title_en ?? title),
    body_bn: String(row.body_bn ?? message),
    body_en: String(row.body_en ?? message),
    related_order_id: String(orderId)
  };
}

function serializeNotifications(rows) {
  if (!Array.isArray(rows)) return [];
  return rows.map(serializeNotification).filter(Boolean);
}

function countUnread(rows) {
  if (!Array.isArray(rows)) return 0;
  return rows.filter((row) => !row?.is_read).length;
}

module.exports = { serializeNotification, serializeNotifications, countUnread };
