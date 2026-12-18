'use strict';

const express = require('express');
const { badRequest, unauthorized, notFound, forbidden, unavailable } = require('../lib/errors');
const { createOrder, summarizeApplications, toClientOrder, fetchPromoByCode, syncOrderToSheet } = require('../lib/orders');
const { validatePromo } = require('../lib/promo');
const { normalizeIdempotencyKey } = require('../lib/validation');
const { decryptSecret, isCredentialCryptoConfigured } = require('../lib/credentialCrypto');
const { logCredentialAccess } = require('../lib/audit');
const { createRateLimiter, clientIp } = require('../lib/rateLimit');
const { resolveOrderPricing } = require('../lib/pricing');
const { createPricingDeps } = require('../lib/orders');

/** Orders, promo validation and the credential reveal flow. */
function createOrderRoutes({ client, config, auth, logger, revealTokens, sheets }) {
  const router = express.Router();

  // Limiters are created once so their counters persist across requests.
  const orderLimiters = {
    user: createRateLimiter({
      name: 'orders-user',
      windowMs: 60 * 60 * 1000,
      max: 20,
      enabled: config.rateLimit.enabled,
      keyGenerator: (req) => `orders:user:${req.user?.id || 'anonymous'}`
    }),
    ip: createRateLimiter({
      name: 'orders-ip',
      windowMs: 60 * 60 * 1000,
      max: 5,
      enabled: config.rateLimit.enabled,
      keyGenerator: (req) => `orders:ip:${clientIp(req, { trustForwarded: config.rateLimit.trustForwardedFor })}`
    })
  };

  function orderLimiter(req, res, next) {
    return (req.user?.id ? orderLimiters.user : orderLimiters.ip)(req, res, next);
  }

  const promoLimiter = createRateLimiter({
    name: 'promo',
    windowMs: 10 * 60 * 1000,
    max: 30,
    enabled: config.rateLimit.enabled
  });

  const revealLimiter = createRateLimiter({
    name: 'reveal',
    windowMs: 60 * 60 * 1000,
    max: 10,
    enabled: config.rateLimit.enabled,
    keyGenerator: (req) => `reveal:user:${req.user?.id || 'anonymous'}`
  });

  // ---------------------------------------------------------------- promo
  router.post('/api/promo/validate', promoLimiter, async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!client) throw unavailable('Backend is not configured.', 'backend_unavailable');

    const code = String(req.body?.code || '').trim().toUpperCase();
    if (!code) return res.status(400).json({ valid: false, error: 'অনুগ্রহ করে একটি প্রোমো কোড লিখুন।' });

    let subtotal = Math.max(0, Math.round(Number(req.body?.amount || 0)));
    if (req.body?.orderType || (Array.isArray(req.body?.items) && req.body.items.length > 0)) {
      try {
        const pricing = await resolveOrderPricing(
          {
            orderType: req.body?.orderType === 'digital_service' ? 'digital_service' : 'job_bundle',
            items: req.body?.items,
            serviceId: req.body?.serviceId
          },
          createPricingDeps(client),
          { maxItems: config.orders.maxItemsPerOrder }
        );
        subtotal = pricing.subtotal;
      } catch (err) {
        return res.status(400).json({ valid: false, error: err.message });
      }
    }

    if (subtotal <= 0) return res.status(400).json({ valid: false, error: 'অর্ডার পরিমাণ সঠিক নয়।' });

    try {
      const result = await validatePromo(code, subtotal, { fetchPromoByCode: (value) => fetchPromoByCode(client, value) });
      return res.json({
        valid: true,
        code: result.promo.code,
        description: result.promo.description || '',
        discountType: result.promo.discount_type,
        discountValue: result.promo.discount_value,
        originalAmount: result.originalAmount,
        discountAmount: result.discountAmount,
        finalAmount: result.finalAmount
      });
    } catch (err) {
      return res.status(400).json({ valid: false, error: err.message });
    }
  });

  // --------------------------------------------------------------- orders
  router.post(
    '/api/orders',
    auth.requireSameOrigin,
    (req, res, next) => (config.orders.requireAuth ? auth.requireAuth(req, res, next) : auth.optionalAuth(req, res, next)),
    orderLimiter,
    async (req, res) => {
      if (!client) throw unavailable('Backend is not configured.', 'backend_unavailable');
      if (config.orders.requireAuth && !req.user) throw unauthorized('Please sign in to submit an order.', 'auth_required');

      const idempotencyKey = normalizeIdempotencyKey(
        req.get('Idempotency-Key') || req.body?.idempotencyKey || ''
      );

      const result = await createOrder({
        client,
        config,
        logger,
        body: req.body,
        user: req.user,
        idempotencyKey,
        context: { ip: req.ip }
      });

      // Best-effort admin mirror in Google Sheets. A Sheet outage must never
      // fail the customer's order, so failures are logged and reported as a flag.
      let syncedToSheet = false;
      if (!result.idempotent && result.order) {
        const sync = await syncOrderToSheet({
          sheets,
          config,
          client,
          logger,
          order: result.order,
          promo: result.promo?.promo || null,
          discountAmount: Number(result.order.discount_amount || 0)
        });
        syncedToSheet = sync.synced;
      }

      res.status(result.idempotent ? 200 : 201).json({
        order: toClientOrder(result.order),
        idempotent: Boolean(result.idempotent),
        createdApplications: result.createdApplications || 0,
        savedInDb: true,
        syncedToSheet
      });
    }
  );

  router.get('/api/orders', auth.requireAuth, async (req, res) => {
    res.setHeader('Cache-Control', 'private, no-store');
    const { data: orders, error } = await client
      .from('payment_orders')
      .select('*')
      .eq('user_id', req.user.id)
      .order('created_at', { ascending: false });

    if (error) throw new Error(error.message);

    const rows = orders || [];
    const orderIds = rows.map((row) => row.order_id).filter(Boolean);
    const appsByOrder = new Map();
    const reviewedOrders = new Set();

    if (orderIds.length > 0) {
      const [appsRes, histRes, delivRes, revRes] = await Promise.all([
        client.from('job_applications').select('*').eq('user_id', req.user.id).in('order_id', orderIds).order('created_at', { ascending: true }),
        client
          .from('application_status_history')
          .select('id, application_id, old_status, new_status, note, changed_by, created_at')
          .eq('user_id', req.user.id)
          .eq('is_customer_visible', true)
          .order('created_at', { ascending: true }),
        client
          .from('application_deliveries')
          .select(
            'id, application_id, order_id, final_status, portal_url, app_user_id, has_pin, has_password, tracking_number, payment_ref, submitted_date, instructions, confirmation_doc_id, extra_info, delivered_at'
          )
          .eq('user_id', req.user.id)
          .in('order_id', orderIds),
        client.from('service_reviews').select('order_id').eq('user_id', req.user.id).in('order_id', orderIds)
      ]);

      const historyByApp = new Map();
      (histRes.data || []).forEach((row) => {
        const list = historyByApp.get(row.application_id) || [];
        list.push(row);
        historyByApp.set(row.application_id, list);
      });

      const deliveryByApp = new Map();
      (delivRes.data || []).forEach((row) => deliveryByApp.set(row.application_id, row));
      (revRes.data || []).forEach((row) => reviewedOrders.add(row.order_id));

      (appsRes.data || []).forEach((app) => {
        const enriched = { ...app, history: historyByApp.get(app.id) || [], delivery: deliveryByApp.get(app.id) || null };
        const list = appsByOrder.get(app.order_id) || [];
        list.push(enriched);
        appsByOrder.set(app.order_id, list);
      });
    }

    const finalOrders = rows.map((order) => {
      const applications = appsByOrder.get(order.order_id) || [];
      return {
        ...order,
        applications,
        progress: summarizeApplications(applications),
        hasReview: reviewedOrders.has(order.order_id)
      };
    });

    res.json({ orders: finalOrders });
  });

  // -------------------------------------------------- credential reveal flow
  router.post('/api/applications/:id/credentials/reveal-token', auth.requireAuth, revealLimiter, async (req, res) => {
    res.setHeader('Cache-Control', 'private, no-store');
    if (!isCredentialCryptoConfigured(config)) {
      throw unavailable('Credential vault is not configured on the server.', 'vault_unavailable');
    }

    const applicationId = String(req.params.id || '').trim();
    const { data: delivery, error } = await client
      .from('application_deliveries')
      .select('id, application_id, user_id')
      .eq('application_id', applicationId)
      .eq('user_id', req.user.id)
      .maybeSingle();

    if (error) throw new Error(error.message);
    if (!delivery) throw notFound('Delivery credentials not found.', 'not_found');

    if (!revealTokens) throw unavailable('Credential reveal is unavailable.', 'vault_unavailable');

    const issued = revealTokens.issue({ userId: req.user.id, applicationId });
    await logCredentialAccess(
      client,
      { userId: req.user.id, applicationId, action: 'reveal_token_issued', ip: req.ip, userAgent: req.get('user-agent') },
      logger
    );

    res.json({ token: issued.token, expiresAt: issued.expiresAt });
  });

  router.get('/api/applications/:id/credentials', auth.requireAuth, revealLimiter, async (req, res) => {
    res.setHeader('Cache-Control', 'private, no-store');
    if (!isCredentialCryptoConfigured(config)) {
      throw unavailable('Credential vault is not configured on the server.', 'vault_unavailable');
    }

    const applicationId = String(req.params.id || '').trim();
    const token = String(req.query.token || '').trim();

    if (!revealTokens) throw unavailable('Credential reveal is unavailable.', 'vault_unavailable');
    const check = revealTokens.consume(token, { userId: req.user.id, applicationId });
    if (!check.ok) {
      await logCredentialAccess(
        client,
        {
          userId: req.user.id,
          applicationId,
          action: `reveal_${check.reason}`,
          ip: req.ip,
          userAgent: req.get('user-agent'),
          success: false
        },
        logger
      );
      throw forbidden('This reveal link is invalid or has expired. Please request a new one.', 'reveal_token_invalid');
    }

    const { data: delivery, error } = await client
      .from('application_deliveries')
      .select('*')
      .eq('application_id', applicationId)
      .eq('user_id', req.user.id)
      .maybeSingle();

    if (error) throw new Error(error.message);
    if (!delivery) throw notFound('Delivery credentials not found.', 'not_found');

    let pin = '';
    let password = '';
    try {
      pin = delivery.pin_encrypted ? decryptSecret(delivery.pin_encrypted, config) : '';
      password = delivery.password_encrypted ? decryptSecret(delivery.password_encrypted, config) : '';
    } catch (err) {
      logger.error?.('[credentials] decryption failed', { applicationId, errorMessage: err.message });
      throw badRequest('Stored credentials could not be decrypted. Please contact support.', 'decryption_failed');
    }

    await logCredentialAccess(
      client,
      { userId: req.user.id, applicationId, action: 'reveal_success', ip: req.ip, userAgent: req.get('user-agent') },
      logger
    );

    res.json({
      application_id: delivery.application_id,
      portal_url: delivery.portal_url || '',
      app_user_id: delivery.app_user_id || '',
      pin,
      password,
      tracking_number: delivery.tracking_number || '',
      payment_ref: delivery.payment_ref || '',
      submitted_date: delivery.submitted_date || null,
      instructions: delivery.instructions || '',
      extra_info: delivery.extra_info || '',
      confirmation_doc_id: delivery.confirmation_doc_id || null,
      delivered_at: delivery.delivered_at
    });
  });

  return router;
}

module.exports = { createOrderRoutes };
