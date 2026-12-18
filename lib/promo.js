'use strict';

const { badRequest } = require('./errors');

/**
 * Promo code validation + atomic redemption.
 *
 * Pure discount maths lives here (unit tested). Redemption is delegated to a
 * Postgres function (`redeem_promo_code`) so that limit checks and increments
 * happen in one statement. When the migration has not been applied yet we fall
 * back to a best-effort path and log a warning — production should run the
 * migration (see supabase/migrations/20261204000001_security_hardening.sql).
 */

const MESSAGES = {
  invalid: 'প্রোমো কোডটি সঠিক নয়।',
  inactive: 'এই প্রোমো কোডটি বর্তমানে বন্ধ রয়েছে।',
  expired: 'এই প্রোমো কোডটির মেয়াদ শেষ হয়ে গেছে।',
  exhausted: 'এই প্রোমো কোডটির ব্যবহার সীমা শেষ হয়ে গেছে।',
  minAmount: (amount) => `এই কোডের জন্য ন্যূনতম অর্ডার ৳${amount} হতে হবে।`,
  alreadyUsed: 'আপনি ইতিমধ্যে এই প্রোমো কোডটি ব্যবহার করেছেন।',
  notInstalled: 'প্রোমো কোড সিস্টেম এখনো ডাটাবেসে চালু হয়নি।'
};

function computeDiscount(promo, subtotal) {
  const amount = Math.max(0, Math.round(Number(subtotal) || 0));
  if (amount <= 0) throw badRequest('Order amount is invalid.', 'invalid_amount');

  let discount = 0;
  if (promo.discount_type === 'percent') {
    const percent = Math.min(100, Math.max(1, Number(promo.discount_value || 0)));
    discount = Math.round((amount * percent) / 100);
    const maxDiscount = Number(promo.max_discount || 0);
    if (maxDiscount > 0) discount = Math.min(discount, maxDiscount);
  } else {
    discount = Math.max(0, Math.round(Number(promo.discount_value || 0)));
  }

  // Always leave at least ৳1 payable so the TrxID flow stays valid.
  discount = Math.min(discount, Math.max(0, amount - 1));
  const finalAmount = Math.max(1, amount - discount);
  return { discount, finalAmount };
}

function assertPromoUsable(promo, subtotal, now = Date.now()) {
  if (!promo) throw badRequest(MESSAGES.invalid, 'promo_invalid');
  if (promo.is_active === false) throw badRequest(MESSAGES.inactive, 'promo_inactive');
  if (promo.expires_at && new Date(promo.expires_at).getTime() <= now) {
    throw badRequest(MESSAGES.expired, 'promo_expired');
  }
  const usageLimit = promo.usage_limit;
  if (usageLimit !== null && usageLimit !== undefined && Number(promo.used_count || 0) >= Number(usageLimit)) {
    throw badRequest(MESSAGES.exhausted, 'promo_exhausted');
  }
  const minAmount = Number(promo.min_order_amount || 0);
  if (Number(subtotal) < minAmount) throw badRequest(MESSAGES.minAmount(minAmount), 'promo_min_amount');
}

/**
 * Validate a code against a subtotal.
 * @param {string} rawCode
 * @param {number} subtotal
 * @param {object} deps { fetchPromoByCode(code) }
 */
async function validatePromo(rawCode, subtotal, deps) {
  const code = String(rawCode || '').trim().toUpperCase();
  if (!code) throw badRequest('Please enter a promo code.', 'promo_missing');
  if (!/^[A-Z0-9_-]{2,40}$/.test(code)) throw badRequest(MESSAGES.invalid, 'promo_invalid');

  const promo = await deps.fetchPromoByCode(code);
  assertPromoUsable(promo, subtotal);
  if (String(promo.code || '').trim().toUpperCase() !== code) throw badRequest(MESSAGES.invalid, 'promo_invalid');

  const { discount, finalAmount } = computeDiscount(promo, subtotal);
  return {
    promo,
    code,
    discountAmount: discount,
    finalAmount,
    originalAmount: Math.max(0, Math.round(Number(subtotal) || 0))
  };
}

/**
 * Reserve the promo for an order. Uses the atomic RPC when available.
 * @returns {Promise<{reserved:boolean, reason?:string, discountAmount:number, finalAmount:number}>}
 */
async function redeemPromo(client, { promo, orderId, userId, subtotal, logger = console }) {
  const fallback = computeDiscount(promo, subtotal);

  if (!client) return { reserved: false, reason: 'no_client', ...fallback };

  try {
    const { data, error } = await client.rpc('redeem_promo_code', {
      p_code: String(promo.code || '').trim().toUpperCase(),
      p_order_id: orderId,
      p_user_id: userId || null,
      p_subtotal: Math.round(Number(subtotal) || 0)
    });

    if (error) {
      const message = error.message || '';
      if (/could not find the function|does not exist|schema cache/i.test(message)) {
        logger.warn?.('[promo] redeem_promo_code RPC missing; run the security_hardening migration. Using best-effort path.');
        return { reserved: false, reason: 'rpc_missing', ...fallback };
      }
      // Concurrent double redemption hits the per-user unique index; report it
      // as a normal business outcome instead of leaking the driver message.
      if (error.code === '23505' || /duplicate key|unique constraint/i.test(message)) {
        return { reserved: false, reason: 'already_redeemed', error: MESSAGES.alreadyUsed, ...fallback };
      }
      throw error;
    }

    const row = Array.isArray(data) ? data[0] : data;
    if (!row) return { reserved: false, reason: 'no_result', ...fallback };

    const status = String(row.status || '');
    if (status !== 'ok') {
      const reason = status || 'rejected';
      const message =
        reason === 'exhausted'
          ? MESSAGES.exhausted
          : reason === 'expired'
            ? MESSAGES.expired
            : reason === 'inactive'
              ? MESSAGES.inactive
              : reason === 'already_redeemed'
                ? MESSAGES.alreadyUsed
                : reason === 'min_amount'
                  ? MESSAGES.minAmount(Number(promo.min_order_amount || 0))
                  : MESSAGES.invalid;
      return { reserved: false, reason, error: message, ...fallback };
    }

    return {
      reserved: true,
      discountAmount: Number(row.discount_amount ?? fallback.discount),
      finalAmount: Number(row.final_amount ?? fallback.finalAmount),
      redemptionId: row.redemption_id || null
    };
  } catch (err) {
    logger.error?.('[promo] redemption failed', { errorMessage: err.message });
    // Never surface raw database text to the customer.
    return { reserved: false, reason: 'error', error: 'This promo code could not be applied. Please try again.', ...fallback };
  }
}

async function releasePromo(client, orderId, logger = console) {
  if (!client || !orderId) return false;
  try {
    const { error } = await client.rpc('release_promo_redemption', { p_order_id: orderId });
    if (error && !/could not find the function|does not exist|schema cache/i.test(error.message || '')) {
      logger.warn?.('[promo] release failed', { errorMessage: error.message });
    }
    return !error;
  } catch (err) {
    logger.warn?.('[promo] release threw', { errorMessage: err.message });
    return false;
  }
}

module.exports = { MESSAGES, computeDiscount, assertPromoUsable, validatePromo, redeemPromo, releasePromo };
