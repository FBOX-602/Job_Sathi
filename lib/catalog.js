'use strict';

/**
 * Public projections of catalogue rows.
 *
 * `official_url` is intentionally NOT exposed by the public API. Column-level
 * grants in the security-hardening migration enforce the same rule at the
 * database level for the anon/authenticated roles.
 */

function mapDbJobToFrontend(row) {
  const jobDesignation = row.title || '';
  const jobDesignationEn = row.title_en || jobDesignation;
  const ministryCompanyName = row.ministry || row.org || '';
  const ministryCompanyNameEn = row.ministry_en || row.org_en || ministryCompanyName;
  const applyStartDate = row.start_date || '';
  const applyStartDateEn = row.start_en || applyStartDate;
  const applyEndDate = row.end_date || row.deadline || '';
  const applyEndDateEn = row.end_en || row.deadline_en || applyEndDate;
  const shortFallback = ministryCompanyName ? ministryCompanyName.slice(0, 8) : 'GOV';
  const shortEnFallback = ministryCompanyNameEn ? ministryCompanyNameEn.slice(0, 8) : 'GOV';

  return {
    id: Number(row.id),
    jobDesignation,
    jobDesignationEn,
    ministryCompanyName,
    ministryCompanyNameEn,
    // Permanent code once the bulk-entry migration exists; legacy rows keep #id.
    jobId: row.job_code || String(row.id),
    jobCode: row.job_code || '',
    applyStartDate,
    applyStartDateEn,
    applyEndDate,
    applyEndDateEn,
    title: jobDesignation,
    titleEn: jobDesignationEn,
    org: ministryCompanyName,
    orgEn: ministryCompanyNameEn,
    short: row.short_name || shortFallback,
    shortEn: row.short_en || shortEnFallback,
    category: row.category || 'admin',
    start: applyStartDate,
    startEn: applyStartDateEn,
    end: applyEndDate,
    endEn: applyEndDateEn,
    deadline: applyEndDate,
    deadlineEn: applyEndDateEn,
    status: row.status || 'open',
    fee: Number(row.fee ?? 99) || 99,
    // Position details shown in the public "View details" dialog. Every one of
    // these is optional: legacy rows (and databases where the bulk-entry
    // migration has not run yet) simply return '' and the dialog hides them.
    // `official_url` / `pdf_url` stay server-side by design.
    vacancies: row.vacancies || '',
    vacanciesEn: row.vacancies_en || row.vacancies || '',
    grade: row.grade || '',
    gradeEn: row.grade_en || row.grade || '',
    salary: row.salary || '',
    salaryEn: row.salary_en || row.salary || '',
    qualification: row.qualification || '',
    qualificationEn: row.qualification_en || row.qualification || '',
    experience: row.experience || '',
    experienceEn: row.experience_en || row.experience || '',
    description: row.description || '',
    descriptionEn: row.description_en || row.description || '',
    duties: row.duties || '',
    dutiesEn: row.duties_en || row.duties || '',
    requirements: Array.isArray(row.requirements) ? row.requirements : [],
    requirementsEn: Array.isArray(row.requirements_en) ? row.requirements_en : [],
    isActive: row.is_active !== false
  };
}

function mapDbServiceToFrontend(row) {
  return {
    id: Number(row.id),
    tier: row.tier || '',
    tierEn: row.tier_en || row.tier || '',
    badge: row.badge || '',
    badgeEn: row.badge_en || row.badge || '',
    title: row.title || '',
    titleEn: row.title_en || row.title || '',
    description: row.description || '',
    descriptionEn: row.description_en || row.description || '',
    price: Number(row.price ?? 99),
    unit: row.unit || '/ প্রতি আবেদন',
    unitEn: row.unit_en || row.unit || '/ application',
    features: Array.isArray(row.features) ? row.features : [],
    featuresEn: Array.isArray(row.features_en) ? row.features_en : [],
    ctaText: row.cta_text || 'সার্ভিস নিন ↗',
    ctaTextEn: row.cta_text_en || row.cta_text || 'Choose Service ↗',
    btnStyle: ['outline', 'light', 'primary'].includes(row.btn_style) ? row.btn_style : 'outline',
    isFeatured: Boolean(row.is_featured),
    sortOrder: Number(row.sort_order ?? 10),
    isActive: row.is_active !== false,
    category: row.category === 'govt_job' ? 'govt_jobs' : row.category || 'govt_jobs',
    deliveryTime: row.delivery_time || '২৪–৪৮ ঘণ্টা',
    deliveryTimeEn: row.delivery_time_en || '24–48 Hours',
    instructionsBn: row.instructions_bn || '',
    instructionsEn: row.instructions_en || '',
    requiredFields: Array.isArray(row.required_fields) ? row.required_fields : [],
    requiredDocs: Array.isArray(row.required_docs) ? row.required_docs : [],
    isAvailable: row.is_available !== false
  };
}

function mapPublicReview(row) {
  return {
    id: row.id,
    order_id: row.order_id,
    service_id: row.service_id,
    customer_name: row.customer_name,
    rating: row.rating,
    comment: row.comment,
    admin_reply: row.admin_reply,
    created_at: row.created_at
  };
}

module.exports = { mapDbJobToFrontend, mapDbServiceToFrontend, mapPublicReview };
