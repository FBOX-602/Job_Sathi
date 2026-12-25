'use strict';

const { asString, isPlainObject } = require('./validation');

// Exact mapping between existing frontend form field names and public.profile_upload_data columns.
const FORM_TO_DB_MAP = Object.freeze({
  name: 'full_name',
  nameBn: 'full_name_bn',
  dob: 'date_of_birth',
  fatherName: 'father_name_en',
  fatherNameBn: 'father_name_bn',
  motherName: 'mother_name_en',
  motherNameBn: 'mother_name_bn',
  nationality: 'nationality',
  religion: 'religion',
  gender: 'gender',
  nid: 'nid_number',
  birthReg: 'birth_registration_number',
  passport: 'passport_number',
  maritalStatus: 'marital_status',
  spouseName: 'spouse_name',
  phone: 'mobile_number',
  confirmPhone: 'alternative_mobile_number',
  email: 'email',
  bloodGroup: 'blood_group',
  occupation: 'occupation',
  deptStatus: 'departmental_status',
  // Present address
  presentCareOf: 'present_care_of',
  district: 'present_district',
  presentHouseRoad: 'present_house_road',
  presentVillage: 'present_village',
  presentUpazila: 'present_upazila',
  presentPostOffice: 'present_post_office',
  presentPostCode: 'present_post_code',
  // Permanent address
  sameAsPresent: 'same_as_present_address',
  permCareOf: 'permanent_care_of',
  permDistrict: 'permanent_district',
  permHouseRoad: 'permanent_house_road',
  permVillage: 'permanent_village',
  permUpazila: 'permanent_upazila',
  permPostOffice: 'permanent_post_office',
  permPostCode: 'permanent_post_code',
  // SSC
  sscExam: 'ssc_examination',
  sscBoard: 'ssc_board',
  sscRoll: 'ssc_roll_number',
  sscResultOnly: 'ssc_result',
  sscGroup: 'ssc_group_subject',
  sscYear: 'ssc_passing_year',
  // HSC
  hscExam: 'hsc_examination',
  hscBoard: 'hsc_board',
  hscRoll: 'hsc_roll_number',
  hscResultOnly: 'hsc_result',
  hscGroup: 'hsc_group_subject',
  hscYear: 'hsc_passing_year',
  // Graduation
  gradExam: 'graduation_examination',
  gradSubject: 'graduation_subject_degree',
  gradUniversity: 'graduation_university',
  gradResult: 'graduation_result',
  gradYear: 'graduation_passing_year',
  gradDuration: 'graduation_course_duration',
  // Masters
  mastersApplicable: 'masters_applicable',
  mastersExam: 'masters_examination',
  mastersSubject: 'masters_subject_degree',
  mastersUniversity: 'masters_university',
  mastersResult: 'masters_result',
  mastersYear: 'masters_passing_year',
  mastersDuration: 'masters_course_duration',
  // Experience & Skills
  expApplicable: 'experience_applicable',
  computerSkill: 'computer_technical_skills',
  professionalSkills: 'professional_skills',
  otherSkills: 'other_skills',
  extraNotes: 'additional_qualifications'
});

const DB_TEXT_COLUMNS = new Set([
  'full_name',
  'full_name_bn',
  'father_name_en',
  'father_name_bn',
  'mother_name_en',
  'mother_name_bn',
  'nationality',
  'religion',
  'gender',
  'nid_number',
  'birth_registration_number',
  'passport_number',
  'marital_status',
  'spouse_name',
  'mobile_number',
  'alternative_mobile_number',
  'email',
  'blood_group',
  'occupation',
  'departmental_status',
  'present_care_of',
  'present_district',
  'present_house_road',
  'present_village',
  'present_upazila',
  'present_post_office',
  'present_post_code',
  'permanent_care_of',
  'permanent_district',
  'permanent_house_road',
  'permanent_village',
  'permanent_upazila',
  'permanent_post_office',
  'permanent_post_code',
  'ssc_examination',
  'ssc_board',
  'ssc_roll_number',
  'ssc_result',
  'ssc_group_subject',
  'hsc_examination',
  'hsc_board',
  'hsc_roll_number',
  'hsc_result',
  'hsc_group_subject',
  'graduation_examination',
  'graduation_subject_degree',
  'graduation_university',
  'graduation_result',
  'graduation_course_duration',
  'masters_examination',
  'masters_subject_degree',
  'masters_university',
  'masters_result',
  'masters_course_duration',
  'computer_technical_skills',
  'professional_skills',
  'other_skills',
  'additional_qualifications'
]);

const DB_INT_COLUMNS = new Set([
  'ssc_passing_year',
  'hsc_passing_year',
  'graduation_passing_year',
  'masters_passing_year'
]);

const DB_BOOL_COLUMNS = new Set([
  'same_as_present_address',
  'masters_applicable',
  'experience_applicable',
  'declaration_accepted'
]);

function parseValidDate(val) {
  if (!val) return null;
  const s = String(val).trim().slice(0, 10);
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  return null;
}

function parseValidYear(val) {
  if (val === undefined || val === null || val === '') return null;
  const digits = String(val).replace(/\D+/g, '');
  if (digits.length !== 4) return null;
  const num = Number(digits);
  if (!Number.isFinite(num) || num < 1950 || num > 2050) return null;
  return num;
}

/**
 * Normalize either form-keyed data (e.g. from the website profile form)
 * or DB-column-keyed data (e.g. from FastAPI extractor) into a clean
 * public.profile_upload_data payload.
 */
function normalizeToProfileUploadColumns(input, { onlyNonEmpty = false } = {}) {
  const out = {};
  if (!isPlainObject(input)) return out;

  // Support nested application_data for backward compatibility with existing frontend requests
  const merged = isPlainObject(input.application_data)
    ? { ...input.application_data, ...input }
    : { ...input };

  // First read form-aliased keys
  for (const [formKey, dbCol] of Object.entries(FORM_TO_DB_MAP)) {
    if (Object.prototype.hasOwnProperty.call(merged, formKey)) {
      assignColumnValue(out, dbCol, merged[formKey], onlyNonEmpty);
    }
  }

  // Then read direct DB column keys (explicit DB keys take precedence)
  for (const key of Object.keys(merged)) {
    if (DB_TEXT_COLUMNS.has(key) || DB_INT_COLUMNS.has(key) || DB_BOOL_COLUMNS.has(key) || key === 'date_of_birth') {
      assignColumnValue(out, key, merged[key], onlyNonEmpty);
    }
  }

  if (merged.consent === true || merged.declaration_accepted === true) {
    out.declaration_accepted = true;
    out.declaration_accepted_at = new Date().toISOString();
  }

  if (out.masters_examination || out.masters_subject_degree || out.masters_university || out.masters_passing_year) {
    out.masters_applicable = true;
  }

  return out;
}

function assignColumnValue(target, col, rawVal, onlyNonEmpty) {
  if (col === 'date_of_birth') {
    const dt = parseValidDate(rawVal);
    if (dt !== null) target[col] = dt;
    else if (!onlyNonEmpty && (rawVal === null || rawVal === '')) target[col] = null;
    return;
  }
  if (DB_INT_COLUMNS.has(col)) {
    const yr = parseValidYear(rawVal);
    if (yr !== null) target[col] = yr;
    else if (!onlyNonEmpty && (rawVal === null || rawVal === '')) target[col] = null;
    return;
  }
  if (DB_BOOL_COLUMNS.has(col)) {
    if (typeof rawVal === 'boolean') {
      if (!onlyNonEmpty || rawVal === true) target[col] = rawVal;
    } else if (rawVal === 'true' || rawVal === 'on' || rawVal === '1') {
      target[col] = true;
    } else if (!onlyNonEmpty && (rawVal === 'false' || rawVal === '0' || rawVal === '')) {
      target[col] = false;
    }
    return;
  }
  if (DB_TEXT_COLUMNS.has(col)) {
    const s = asString(rawVal, 600);
    if (s) target[col] = s;
    else if (!onlyNonEmpty && rawVal !== undefined) target[col] = '';
  }
}

/**
 * Compute completion percentage for public.profile_upload_data.
 */
function calculateCompletionPercentage(row, workExperiences = []) {
  const keys = [
    'full_name',
    'father_name_en',
    'mother_name_en',
    'date_of_birth',
    'gender',
    'nid_number',
    'mobile_number',
    'email',
    'present_district',
    'present_village',
    'ssc_board',
    'ssc_result',
    'ssc_passing_year',
    'hsc_board',
    'hsc_result',
    'hsc_passing_year',
    'graduation_subject_degree',
    'graduation_university',
    'graduation_result',
    'computer_technical_skills'
  ];
  let filled = 0;
  for (const k of keys) {
    if (row && row[k] !== null && row[k] !== undefined && String(row[k]).trim() !== '') filled++;
  }
  if (Array.isArray(workExperiences) && workExperiences.length > 0) filled = Math.min(keys.length, filled + 1);
  return Math.round((filled / keys.length) * 100);
}

/**
 * Normalize an array of work experience entries for public.profile_work_experiences.
 */
function normalizeWorkExperiences(list) {
  if (!Array.isArray(list)) return [];
  const cleaned = [];
  for (let i = 0; i < Math.min(list.length, 20); i++) {
    const item = list[i];
    if (!isPlainObject(item)) continue;
    const org = asString(item.organization_name || item.organization || item.expOrganization, 200);
    const des = asString(item.designation_rank || item.designation || item.expDesignation, 160);
    if (!org && !des) continue;
    cleaned.push({
      employed_on: asString(item.employed_on || item.employedOn || item.expEmployedOn, 120),
      organization_name: org,
      designation_rank: des,
      office_address: asString(item.office_address || item.officeAddress || item.expAddress, 300),
      from_date: parseValidDate(item.from_date || item.fromDate || item.expFrom),
      to_date: item.is_currently_working ? null : parseValidDate(item.to_date || item.toDate || item.expTo),
      is_currently_working: Boolean(item.is_currently_working || item.isCurrentlyWorking),
      job_description: asString(item.job_description || item.jobDescription || item.expDescription, 1000),
      responsibilities: asString(item.responsibilities, 1000),
      achievements: asString(item.achievements, 1000),
      display_order: i
    });
  }
  return cleaned;
}

/**
 * Fetch the authenticated user's row from public.profile_upload_data,
 * creating an empty draft row if none exists yet.
 */
async function getOrCreateProfileUploadData(client, user, logger = console) {
  const { data: existing, error } = await client
    .from('profile_upload_data')
    .select('*')
    .eq('user_id', user.id)
    .maybeSingle();

  if (error) throw new Error(error.message);
  if (existing) return existing;

  const fullName = user.user_metadata?.full_name || user.user_metadata?.name || '';
  const { data: created, error: insertErr } = await client
    .from('profile_upload_data')
    .insert({
      user_id: user.id,
      full_name: asString(fullName, 200),
      email: asString(user.email || '', 200),
      profile_status: 'draft'
    })
    .select('*')
    .single();

  if (!insertErr) return created;

  // Handle concurrent insert safely
  if (/duplicate|unique/i.test(insertErr.message || '')) {
    const { data: raced } = await client
      .from('profile_upload_data')
      .select('*')
      .eq('user_id', user.id)
      .maybeSingle();
    if (raced) return raced;
  }

  logger.error?.('[profile_upload_data] create failed', { errorMessage: insertErr.message });
  throw new Error(insertErr.message);
}

/**
 * Fetch all work experiences for a profile_upload_data row.
 */
async function getWorkExperiences(client, profileId) {
  if (!profileId) return [];
  const { data, error } = await client
    .from('profile_work_experiences')
    .select('*')
    .eq('profile_id', profileId)
    .order('display_order', { ascending: true })
    .order('created_at', { ascending: true });
  if (error) throw new Error(error.message);
  return Array.isArray(data) ? data : [];
}

/**
 * Merge incoming OCR-extracted fields without overwriting existing non-empty customer values.
 */
function buildNonDestructiveOcrMerge(existingRow, incomingData) {
  const candidate = normalizeToProfileUploadColumns(incomingData, { onlyNonEmpty: true });
  const patch = {};
  for (const [col, val] of Object.entries(candidate)) {
    const current = existingRow ? existingRow[col] : undefined;
    const isCurrentEmpty = current === undefined || current === null || String(current).trim() === '';
    if (isCurrentEmpty && val !== undefined && val !== null && String(val).trim() !== '') {
      patch[col] = val;
    }
  }
  return patch;
}

/**
 * Save profile_upload_data and replace/sync work experiences, then READ BACK to verify.
 */
async function saveAndVerifyProfileUploadData(client, user, rawPayload, rawWorkExperiences = undefined, options = {}) {
  const existing = await getOrCreateProfileUploadData(client, user, options.logger);
  const onlyNonEmpty = Boolean(options.onlyNonEmpty);
  const patch = onlyNonEmpty
    ? buildNonDestructiveOcrMerge(existing, rawPayload)
    : normalizeToProfileUploadColumns(rawPayload, { onlyNonEmpty: false });

  // Never allow email to be wiped out if authenticated user has one
  if (!patch.email && user.email) {
    patch.email = asString(user.email, 200);
  }

  let normalizedExps = null;
  if (Array.isArray(rawWorkExperiences)) {
    normalizedExps = normalizeWorkExperiences(rawWorkExperiences);
    if (normalizedExps.length > 0) patch.experience_applicable = true;
  }

  const nextSnapshot = { ...existing, ...patch };
  const currentExps = normalizedExps !== null ? normalizedExps : await getWorkExperiences(client, existing.id);
  patch.completion_percentage = calculateCompletionPercentage(nextSnapshot, currentExps);

  if (options.profileStatus) {
    patch.profile_status = options.profileStatus;
    if (options.profileStatus === 'submitted') patch.submitted_at = new Date().toISOString();
  }

  // Write to public.profile_upload_data
  if (Object.keys(patch).length > 0) {
    const { error: updErr } = await client
      .from('profile_upload_data')
      .update(patch)
      .eq('id', existing.id)
      .eq('user_id', user.id);
    if (updErr) throw new Error(updErr.message);
  }

  // Sync multiple work experiences in public.profile_work_experiences
  if (normalizedExps !== null) {
    if (options.appendWorkExperiences) {
      const existingExps = await getWorkExperiences(client, existing.id);
      const seen = new Set(
        existingExps.map((e) => `${(e.organization_name || '').toLowerCase()}|${(e.designation_rank || '').toLowerCase()}|${e.from_date || ''}`)
      );
      const toInsert = normalizedExps
        .filter((e) => !seen.has(`${(e.organization_name || '').toLowerCase()}|${(e.designation_rank || '').toLowerCase()}|${e.from_date || ''}`))
        .map((e, idx) => ({ ...e, profile_id: existing.id, display_order: existingExps.length + idx }));
      if (toInsert.length > 0) {
        const { error: insErr } = await client.from('profile_work_experiences').insert(toInsert);
        if (insErr) throw new Error(insErr.message);
      }
    } else {
      const { error: delErr } = await client
        .from('profile_work_experiences')
        .delete()
        .eq('profile_id', existing.id);
      if (delErr) throw new Error(delErr.message);

      if (normalizedExps.length > 0) {
        const rows = normalizedExps.map((e, idx) => ({
          ...e,
          profile_id: existing.id,
          display_order: idx
        }));
        const { error: insErr } = await client.from('profile_work_experiences').insert(rows);
        if (insErr) throw new Error(insErr.message);
      }
    }
  }

  // Database READ-BACK verification
  const { data: verifiedProfile, error: readErr } = await client
    .from('profile_upload_data')
    .select('*')
    .eq('id', existing.id)
    .eq('user_id', user.id)
    .single();
  if (readErr) throw new Error(readErr.message);

  const verifiedExperiences = await getWorkExperiences(client, existing.id);

  return {
    profile: verifiedProfile,
    workExperiences: verifiedExperiences,
    verified: true
  };
}

module.exports = {
  FORM_TO_DB_MAP,
  normalizeToProfileUploadColumns,
  normalizeWorkExperiences,
  calculateCompletionPercentage,
  buildNonDestructiveOcrMerge,
  getOrCreateProfileUploadData,
  getWorkExperiences,
  saveAndVerifyProfileUploadData
};
