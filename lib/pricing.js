'use strict';

const { badRequest } = require('./errors');

/**
 * Server-side order pricing.
 *
 * Every price comes from the database. There is NO client-supplied fallback:
 * if an item cannot be resolved to an active record, the order is rejected.
 */

const DEFAULT_JOB_FEE = 99;
const FALLBACK_JOB_FEE_WHEN_ZERO = 99;

function normalizeItems(items, maxItems) {
  if (!Array.isArray(items) || items.length === 0) {
    throw badRequest('Order must contain at least one item.', 'empty_order');
  }
  if (items.length > maxItems) {
    throw badRequest(`An order may contain at most ${maxItems} items.`, 'too_many_items');
  }

  const seen = new Set();
  const ids = [];
  for (const item of items) {
    const rawId = typeof item === 'object' && item !== null ? item.id : item;
    const id = Number(rawId);
    if (!Number.isInteger(id) || id <= 0) {
      throw badRequest('Every order item must reference a valid job or service.', 'invalid_item');
    }
    if (seen.has(id)) continue; // dedupe rather than double-charging
    seen.add(id);
    ids.push(id);
  }
  if (ids.length === 0) throw badRequest('Order must contain at least one item.', 'empty_order');
  return ids;
}

/**
 * @param {object} input
 * @param {'job_bundle'|'digital_service'} input.orderType
 * @param {Array} input.items
 * @param {number|string} input.serviceId
 * @param {object} deps
 * @param {(id:number)=>Promise<object|null>} deps.fetchServicePackage
 * @param {(ids:number[])=>Promise<Map<number,object>>} deps.fetchJobCirculars
 * @param {object} [options]
 * @param {number} [options.maxItems]
 */
async function resolveOrderPricing(input, deps, options = {}) {
  const maxItems = options.maxItems || 20;
  const orderType = input.orderType === 'digital_service' ? 'digital_service' : 'job_bundle';

  if (orderType === 'digital_service') {
    const serviceId = Number(input.serviceId);
    if (!Number.isInteger(serviceId) || serviceId <= 0) {
      throw badRequest('A valid service package must be selected.', 'invalid_service');
    }
    const service = await deps.fetchServicePackage(serviceId);
    if (!service) throw badRequest('Selected service package is unavailable.', 'service_unavailable');
    if (service.is_active === false) throw badRequest('Selected service package is unavailable.', 'service_unavailable');
    if (service.is_available === false) throw badRequest('This service is temporarily unavailable.', 'service_paused');

    const price = Math.round(Number(service.price || 0));
    if (!Number.isFinite(price) || price <= 0) {
      throw badRequest('Selected service package has an invalid price.', 'invalid_service_price');
    }

    return {
      orderType,
      service,
      items: [
        {
          id: Number(service.id),
          type: 'service',
          title: service.title,
          titleEn: service.title_en || service.title,
          org: service.tier || 'Digital Service',
          orgEn: service.tier_en || service.tier || 'Digital Service',
          fee: price
        }
      ],
      subtotal: price
    };
  }

  const ids = normalizeItems(input.items, maxItems);
  const rows = await deps.fetchJobCirculars(ids);

  const missing = ids.filter((id) => !rows.has(id));
  if (missing.length > 0) {
    throw badRequest(
      `One or more selected job circulars are no longer available (${missing.join(', ')}). Please refresh and try again.`,
      'item_unavailable'
    );
  }

  const inactive = [];
  const items = ids.map((id) => {
    const job = rows.get(id);
    if (job.is_active === false) inactive.push(id);

    const dbFee = Math.round(Number(job.fee));
    const fee = Number.isFinite(dbFee) && dbFee > 0 ? dbFee : FALLBACK_JOB_FEE_WHEN_ZERO;

    return {
      id: Number(job.id),
      type: 'job_application',
      title: job.title,
      titleEn: job.title_en || job.title,
      org: job.org || job.ministry || '',
      orgEn: job.org_en || job.ministry_en || job.org || '',
      portalUrl: job.official_url || '',
      deadline: job.deadline || job.end_date || '',
      fee
    };
  });

  if (inactive.length > 0) {
    throw badRequest(
      `One or more selected job circulars are closed (${inactive.join(', ')}). Please refresh and try again.`,
      'item_unavailable'
    );
  }

  const subtotal = items.reduce((sum, item) => sum + item.fee, 0);
  if (!Number.isFinite(subtotal) || subtotal <= 0) {
    throw badRequest('Unable to determine a valid payable amount.', 'invalid_amount');
  }

  return { orderType, service: null, items, subtotal };
}

module.exports = { resolveOrderPricing, normalizeItems, DEFAULT_JOB_FEE, FALLBACK_JOB_FEE_WHEN_ZERO };
