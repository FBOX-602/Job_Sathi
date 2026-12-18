'use strict';

const { badRequest, conflict, tooMany } = require('./errors');
const { generateOrderId, generateApplicationCode } = require('./orderId');
const { normalizeTrxId, normalizePhone, isEmail, asString, isPlainObject } = require('./validation');
const { resolveOrderPricing } = require('./pricing');
const { validatePromo, redeemPromo } = require('./promo');
const { logSheetSync } = require('./audit');

const PAYMENT_METHODS = new Set(['bKash', 'Nagad', 'Rocket']);
const PROCESSING_STATUSES = new Set([
  'Information Verification',
  'Documents Under Review',
  'Application Processing',
  'Application Submitted',
  'Credentials / Confirmation Ready',
  'On Hold',
  'Action Required'
]);

function isMissingColumnError(message = '') {
  return /column .* does not exist|schema cache|could not find the .* column|PGRST204/i.test(message);
}

function isUniqueViolation(error) {
  const message = `${error?.message || ''} ${error?.details || ''} ${error?.hint || ''}`;
  return error?.code === '23505' || /duplicate key|unique constraint/i.test(message);
}

function uniqueViolationTarget(error) {
  const text = `${error?.message || ''} ${error?.details || ''}`;
  if (/idempotency/i.test(text)) return 'idempotency_key';
  if (/trx/i.test(text)) return 'trx_id';
  if (/order_id/i.test(text)) return 'order_id';
  if (/app_code/i.test(text)) return 'app_code';
  return 'unknown';
}

function summarizeApplications(apps = []) {
  const total = apps.length;
  const completed = apps.filter((app) => app.status === 'Completed').length;
  const processing = apps.filter((app) => PROCESSING_STATUSES.has(app.status)).length;
  const pending = apps.filter((app) => app.status === 'Order Received').length;
  const rejected = apps.filter((app) => ['Rejected / Unable to Process', 'Cancelled'].includes(app.status)).length;
  const activeTotal = Math.max(0, total - rejected);
  const progressPct = activeTotal > 0 ? Math.round((completed / activeTotal) * 100) : completed > 0 ? 100 : 0;
  return { total, completed, processing, pending, rejected, progressPct };
}

/** Database-backed fetchers used by the pricing service. */
function createPricingDeps(client) {
  return {
    async fetchServicePackage(serviceId) {
      const { data, error } = await client
        .from('service_packages')
        .select('id, title, title_en, tier, tier_en, price, is_active, is_available')
        .eq('id', serviceId)
        .maybeSingle();
      if (error) throw new Error(error.message);
      return data || null;
    },
    async fetchJobCirculars(ids) {
      const { data, error } = await client
        .from('job_circulars')
        .select('id, title, title_en, org, org_en, ministry, ministry_en, fee, official_url, deadline, end_date, is_active')
        .in('id', ids);
      if (error) throw new Error(error.message);
      const map = new Map();
      (data || []).forEach((row) => map.set(Number(row.id), row));
      return map;
    }
  };
}

async function fetchPromoByCode(client, code) {
  const { data, error } = await client.from('promo_codes').select('*').ilike('code', code).limit(5);
  if (error) {
    if (/promo_codes|relation|does not exist/i.test(error.message)) {
      throw badRequest('প্রোমো কোড সিস্টেম এখনো ডাটাবেসে চালু হয়নি।', 'promo_not_installed');
    }
    throw new Error(error.message);
  }
  return (data || []).find((row) => String(row.code || '').trim().toUpperCase() === code) || null;
}

function parseOrderInput(body, { maxItems }) {
  const name = asString(body?.name, 140);
  const phone = asString(body?.phone, 32);
  const email = asString(body?.email, 160);
  const method = asString(body?.method, 20);
  const trxId = normalizeTrxId(body?.trxId);

  if (!name) throw badRequest('Customer name is required.', 'missing_name');
  if (!phone) throw badRequest('Phone number is required.', 'missing_phone');
  if (!email || !isEmail(email)) throw badRequest('A valid email address is required.', 'invalid_email');
  if (!PAYMENT_METHODS.has(method)) throw badRequest('Invalid payment method. Choose bKash, Nagad, or Rocket.', 'invalid_method');
  if (!trxId) throw badRequest('A valid transaction ID is required.', 'invalid_trx');

  const orderType = body?.orderType === 'digital_service' ? 'digital_service' : 'job_bundle';
  const serviceRequestData = isPlainObject(body?.serviceRequestData) ? body.serviceRequestData : {};

  if (JSON.stringify(serviceRequestData).length > 65536) {
    throw badRequest('Service request data is too large.', 'payload_too_large');
  }

  return {
    name,
    phone,
    email,
    method,
    trxId,
    orderType,
    serviceId: body?.serviceId,
    items: body?.items,
    promoCode: asString(body?.promoCode, 40).toUpperCase(),
    serviceRequestData,
    maxItems
  };
}

async function findExistingIdempotentOrder(client, userId, idempotencyKey) {
  if (!idempotencyKey) return null;
  try {
    const { data, error } = await client
      .from('payment_orders')
      .select('*')
      .eq('user_id', userId)
      .eq('idempotency_key', idempotencyKey)
      .maybeSingle();
    if (error) return null;
    return data || null;
  } catch {
    return null;
  }
}

async function findDuplicateTrx(client, trxId, orderId) {
  try {
    const { data, error } = await client
      .from('payment_orders')
      .select('order_id')
      .eq('trx_id', trxId)
      .neq('payment_status', 'Rejected')
      .limit(2);
    if (error) return null; // DB check constraint carries the truth
    const rows = (data || []).filter((row) => row.order_id !== orderId);
    return rows.length > 0 ? rows[0] : null;
  } catch {
    return null;
  }
}

async function enforceOrderLimits(client, { user, phone, capacity, logger }) {
  if (capacity.maxPendingPerUser && user?.id) {
    const { count } = await client
      .from('payment_orders')
      .select('id', { count: 'exact', head: true })
      .eq('user_id', user.id)
      .eq('payment_status', 'Pending');
    if (typeof count === 'number' && count >= capacity.maxPendingPerUser) {
      throw tooMany(
        'You already have several unpaid orders waiting for verification. Please wait for them to be reviewed.',
        'too_many_pending_orders'
      );
    }
  }

  if (capacity.maxPerPhonePerDay && phone) {
    const since = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
    // Compare normalised numbers: stored rows keep whatever format the customer
    // typed ("+880 1581-503522" vs "01581503522"), so an exact string filter
    // would let the cap be bypassed by reformatting.
    const { data: recent, error } = await client
      .from('payment_orders')
      .select('phone_number, created_at')
      .gte('created_at', since);

    if (!error && Array.isArray(recent)) {
      const target = normalizePhone(phone);
      const matches = recent.filter((row) => normalizePhone(row.phone_number) === target).length;
      if (target && matches >= capacity.maxPerPhonePerDay) {
        logger?.warn?.('[orders] per-phone daily limit reached', { phoneLast4: target.slice(-4), matches });
        throw tooMany(
          'Too many orders were submitted from this phone number today. Please contact support.',
          'phone_limit'
        );
      }
    }
  }
}

async function insertOrderRow(client, record) {
  // Progressive fallback keeps compatibility with databases that have not run
  // the latest additive migration yet (new columns are additive only).
  const extended = { ...record };
  const base = {
    order_id: record.order_id,
    user_id: record.user_id,
    client_code: record.client_code,
    customer_name: record.customer_name,
    phone_number: record.phone_number,
    email: record.email,
    payment_method: record.payment_method,
    trx_id: record.trx_id,
    amount: record.amount,
    items: record.items,
    payment_status: 'Pending',
    work_status: 'Pending',
    admin_notes: ''
  };

  let attempt = await client.from('payment_orders').insert(extended).select('*').single();
  if (attempt.error && isMissingColumnError(attempt.error.message)) {
    const { idempotency_key: _idem, order_type: _type, service_id: _sid, service_request_data: _srd, promo_code: _pc, original_amount: _oa, discount_amount: _da, sheet_sync_status: _sss, ...rest } = record;
    attempt = await client.from('payment_orders').insert(rest).select('*').single();
    if (attempt.error && isMissingColumnError(attempt.error.message)) {
      const { sheet_synced_at: _sst, ...minimal } = rest;
      attempt = await client.from('payment_orders').insert(minimal).select('*').single();
      if (attempt.error && isMissingColumnError(attempt.error.message)) {
        attempt = await client.from('payment_orders').insert(base).select('*').single();
      }
    }
  }
  return attempt;
}

/**
 * Create an order.
 *
 * Guarantees:
 *  - order id generated server-side with crypto entropy;
 *  - insert-only (never upsert) so existing orders cannot be overwritten;
 *  - idempotent replay returns the original order (HTTP 200 in the route);
 *  - prices and discounts come from the database only;
 *  - duplicate transaction ids are rejected with 409.
 */
async function createOrder({ client, config, logger, body, user, idempotencyKey, context = {} }) {
  const input = parseOrderInput(body, { maxItems: config.orders.maxItemsPerOrder });

  if (idempotencyKey) {
    const existing = await findExistingIdempotentOrder(client, user?.id ?? null, idempotencyKey);
    if (existing) {
      return { order: existing, idempotent: true, createdApplications: 0, promo: null, syncedToSheet: false };
    }
  }

  const pricing = await resolveOrderPricing(
    { orderType: input.orderType, items: input.items, serviceId: input.serviceId },
    createPricingDeps(client),
    { maxItems: input.maxItems }
  );

  let promo = null;
  let discountAmount = 0;
  let payable = pricing.subtotal;
  if (input.promoCode) {
    promo = await validatePromo(input.promoCode, pricing.subtotal, {
      fetchPromoByCode: (code) => fetchPromoByCode(client, code)
    });
    discountAmount = promo.discountAmount;
    payable = promo.finalAmount;
  }

  await enforceOrderLimits(client, {
    user,
    phone: normalizePhone(input.phone),
    capacity: {
      maxPendingPerUser: config.orders.maxPendingPerUser,
      maxPerPhonePerDay: config.orders.maxPerPhonePerDay
    },
    logger
  });

  let clientCode = '';
  if (user?.id) {
    const { data: profile } = await client.from('profiles').select('client_code').eq('id', user.id).maybeSingle();
    clientCode = profile?.client_code || '';
  }

  let orderId = generateOrderId();

  const preCheck = await findDuplicateTrx(client, input.trxId, orderId);
  if (preCheck) {
    throw conflict('This transaction ID has already been used for another order.', 'duplicate_trx');
  }

  const baseRecord = {
    order_id: orderId,
    user_id: user?.id ?? null,
    client_code: clientCode,
    customer_name: input.name,
    phone_number: input.phone,
    email: input.email,
    payment_method: input.method,
    trx_id: input.trxId,
    amount: payable,
    items: pricing.items,
    order_type: input.orderType,
    service_id: pricing.service ? Number(pricing.service.id) : null,
    service_request_data: input.serviceRequestData,
    promo_code: promo ? promo.code : '',
    original_amount: pricing.subtotal,
    discount_amount: discountAmount,
    idempotency_key: idempotencyKey || null,
    sheet_sync_status: 'pending',
    payment_status: 'Pending',
    work_status: 'Pending',
    admin_notes: ''
  };

  let inserted = null;
  let lastError = null;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    if (attempt > 0) orderId = generateOrderId();
    const record = { ...baseRecord, order_id: orderId };
    const result = await insertOrderRow(client, record);

    if (!result.error) {
      inserted = result.data;
      break;
    }

    lastError = result.error;
    if (isUniqueViolation(result.error)) {
      const target = uniqueViolationTarget(result.error);
      if (target === 'idempotency_key' && idempotencyKey) {
        const existing = await findExistingIdempotentOrder(client, user?.id ?? null, idempotencyKey);
        if (existing) {
          return { order: existing, idempotent: true, createdApplications: 0, promo, syncedToSheet: false };
        }
      }
      if (target === 'trx_id') {
        throw conflict('This transaction ID has already been used for another order.', 'duplicate_trx');
      }
      if (target === 'order_id') continue; // regenerate and retry
    }
    break; // non-retryable database error
  }

  if (!inserted) {
    logger?.error?.('[orders] insert failed', { errorMessage: lastError?.message, code: lastError?.code });
    throw new Error(lastError?.message || 'Order could not be saved.');
  }

  // Promo reservation happens *after* the order row exists: promo_redemptions
  // has a foreign key to payment_orders(order_id), so reserving first would fail
  // on a real database. If the code is no longer usable (limit reached in a
  // race), the freshly created order is removed again — nothing is charged.
  let redemption = null;
  if (promo) {
    redemption = await redeemPromo(client, {
      promo: promo.promo,
      orderId: inserted.order_id,
      userId: user?.id ?? null,
      subtotal: pricing.subtotal,
      logger
    });

    if (!redemption.reserved && redemption.reason !== 'rpc_missing') {
      const { error: rollbackError } = await client.from('payment_orders').delete().eq('order_id', inserted.order_id);
      if (rollbackError) {
        logger?.error?.('[orders] promo rollback failed — orphan order without discount', {
          orderId: inserted.order_id,
          errorMessage: rollbackError.message
        });
      }
      throw badRequest(redemption.error || 'This promo code can no longer be used.', `promo_${redemption.reason}`);
    }

    if (redemption.reserved) {
      const finalAmount = Number(redemption.finalAmount);
      const finalDiscount = Number(redemption.discountAmount);
      if (finalAmount !== Number(inserted.amount) || finalDiscount !== Number(inserted.discount_amount)) {
        const { data: repriced } = await client
          .from('payment_orders')
          .update({ amount: finalAmount, discount_amount: finalDiscount })
          .eq('order_id', inserted.order_id)
          .select('*')
          .single();
        if (repriced) inserted = repriced;
      }
    }
  }

  const createdApplications = await createApplicationRows({ client, logger, order: inserted, items: pricing.items, user });
  await notifyOrderReceived({ client, logger, order: inserted, items: pricing.items, user, discount: inserted.discount_amount });

  return {
    order: inserted,
    idempotent: false,
    promo,
    createdApplications,
    syncedToSheet: false,
    context
  };
}

/** Create one `job_applications` row per ordered item, with initial history. */
async function createApplicationRows({ client, logger, order, items, user }) {
  if (!Array.isArray(items) || items.length === 0) return 0;

  let sequence = null;
  try {
    const { data } = await client.rpc('next_application_code');
    if (Number.isInteger(data)) sequence = data;
  } catch {
    /* RPC absent — random suffix is used */
  }

  let created = 0;
  for (const item of items) {
    const appCode = generateApplicationCode({ sequence: sequence ? sequence + created : null });
    const record = {
      app_code: appCode,
      order_id: order.order_id,
      user_id: user?.id ?? null,
      client_code: order.client_code || '',
      circular_id: item.type === 'job_application' && Number.isInteger(Number(item.id)) ? Number(item.id) : null,
      job_title: item.title || 'Application / Service',
      job_title_en: item.titleEn || item.title || 'Application / Service',
      organization_name: item.org || '',
      organization_name_en: item.orgEn || item.org || '',
      portal_url: item.portalUrl || '',
      deadline: item.deadline || '',
      fee: Number(item.fee || 0),
      status: 'Order Received'
    };

    let attempt = await client.from('job_applications').insert(record).select('*').single();
    if (attempt.error && isUniqueViolation(attempt.error) && uniqueViolationTarget(attempt.error) === 'app_code') {
      attempt = await client
        .from('job_applications')
        .insert({ ...record, app_code: generateApplicationCode({}) })
        .select('*')
        .single();
    }

    if (attempt.error) {
      logger?.warn?.('[orders] application row insert failed', {
        orderId: order.order_id,
        errorMessage: attempt.error.message
      });
      continue;
    }

    created += 1;
    const app = attempt.data;
    try {
      await client.from('application_status_history').insert({
        application_id: app.id,
        user_id: user?.id ?? null,
        old_status: '',
        new_status: 'Order Received',
        note: 'অর্ডার গ্রহণ করা হয়েছে। পেমেন্ট যাচাই চলছে।',
        is_customer_visible: true,
        changed_by: 'system'
      });
    } catch (err) {
      logger?.warn?.('[orders] history insert failed', { errorMessage: err.message });
    }
  }
  return created;
}

async function notifyOrderReceived({ client, logger, order, items, user, discount }) {
  if (!user?.id) return;
  try {
    const body = {
      user_id: user.id,
      order_id: order.order_id,
      title: `নতুন অর্ডার (${order.order_id}) গৃহীত`,
      message: `${items.length}টি আইটেমসহ আপনার ৳${order.amount} পেমেন্ট তথ্য জমা হয়েছে${
        discount ? ` (প্রোমো ছাড়: -৳${discount})` : ''
      }। যাচাই সম্পন্ন হলে কাজ শুরু হবে।`
    };
    const { error } = await client.from('notifications').insert(body);
    if (error) logger?.warn?.('[orders] notification insert failed', { errorMessage: error.message });
  } catch (err) {
    logger?.warn?.('[orders] notification insert threw', { errorMessage: err.message });
  }
}

/** Best-effort mirror to Google Sheets (never blocks order creation). */
async function syncOrderToSheet({ sheets, config, client, logger, order, promo, discountAmount }) {
  if (!sheets?.isSheetsConfigured?.(config)) return { synced: false, error: null };
  try {
    const items =
      promo && discountAmount
        ? [...(order.items || []), { title: `Promo (${promo.code})`, fee: -discountAmount }]
        : order.items;

    await sheets.appendOrderToSheet({ ...order, items }, config);

    try {
      await client
        .from('payment_orders')
        .update({ sheet_sync_status: 'synced', sheet_synced_at: new Date().toISOString() })
        .eq('order_id', order.order_id);
    } catch {
      /* column may not exist yet */
    }
    await logSheetSync(client, { orderId: order.order_id, direction: 'to_sheet', status: 'success' }, logger);
    return { synced: true, error: null };
  } catch (err) {
    logger?.warn?.('[orders] sheet sync failed', { orderId: order.order_id, errorMessage: err.message });
    try {
      await client.from('payment_orders').update({ sheet_sync_status: 'failed' }).eq('order_id', order.order_id);
    } catch {
      /* ignore */
    }
    await logSheetSync(
      client,
      { orderId: order.order_id, direction: 'to_sheet', status: 'failed', errorMessage: err.message },
      logger
    );
    return { synced: false, error: err.message };
  }
}

/** Public projection of an order row (never includes internal failure details). */
function toClientOrder(row) {
  if (!row) return null;
  return {
    order_id: row.order_id,
    client_code: row.client_code || '',
    customer_name: row.customer_name,
    phone_number: row.phone_number,
    email: row.email,
    payment_method: row.payment_method,
    trx_id: row.trx_id,
    amount: row.amount,
    items: row.items || [],
    payment_status: row.payment_status,
    work_status: row.work_status,
    admin_notes: row.admin_notes || '',
    order_type: row.order_type || 'job_bundle',
    promo_code: row.promo_code || '',
    original_amount: row.original_amount ?? row.amount,
    discount_amount: row.discount_amount ?? 0,
    created_at: row.created_at,
    updated_at: row.updated_at
  };
}

module.exports = {
  PAYMENT_METHODS,
  summarizeApplications,
  createPricingDeps,
  fetchPromoByCode,
  parseOrderInput,
  createOrder,
  createApplicationRows,
  syncOrderToSheet,
  toClientOrder,
  isMissingColumnError,
  isUniqueViolation,
  uniqueViolationTarget
};
