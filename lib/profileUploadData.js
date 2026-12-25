'use strict';

/**
 * Mirror of the customer's full career profile in the newer tables:
 *
 *   public.profile_upload_data        one row per user  (UNIQUE user_id)
 *   public.profile_work_experiences   one row per job   (many per profile)
 *
 * The scan fills the profile form; saving that form (`PUT /api/profile`) and
 * confirming a scan (`POST /api/converter/sessions/:id/confirm`) both end up
 * here, so every field the OCR found lands in the customer's own tables — not
 * only in the `profiles.application_data` JSON blob.
 *
 * Rules:
 *   - only non-empty values are written, so a scan can never blank a profile;
 *   - dates and years are validated before they reach a typed column;
 *   - a missing table/column is reported, never fatal (the app keeps working
 *     before the SQL is run).
 */

/** form key → column, with the shape that column expects. */
const COLUMNS = {
  // personal
  name: { column: 'full_name', max: 140 },
  nameBn: { column: 'full_name_bn', max: 140 },
  dob: { column: 'date_of_birth', date: true },
  fatherName: { column: 'father_name_en', max: 140 },
  fatherNameBn: { column: 'father_name_bn', max: 140 },
  motherName: { column: 'mother_name_en', max: 140 },
  motherNameBn: { column: 'mother_name_bn', max: 140 },
  nationality: { column: 'nationality', max: 60 },
  religion: { column: 'religion', max: 40 },
  gender: { column: 'gender', max: 24 },
  nid: { column: 'nid_number', max: 60 },
  birthReg: { column: 'birth_registration_number', max: 60 },
  passport: { column: 'passport_number', max: 40 },
  maritalStatus: { column: 'marital_status', max: 30 },
  spouseName: { column: 'spouse_name', max: 140 },
  phone: { column: 'mobile_number', max: 32 },
  confirmPhone: { column: 'alternative_mobile_number', max: 32 },
  email: { column: 'email', max: 120 },
  bloodGroup: { column: 'blood_group', max: 8 },
  occupation: { column: 'occupation', max: 120 },
  deptStatus: { column: 'departmental_status', max: 80 },

  // present address
  presentCareOf: { column: 'present_care_of', max: 140 },
  district: { column: 'present_district', max: 120 },
  presentVillage: { column: 'present_house_road', max: 200 },
  presentUpazila: { column: 'present_upazila', max: 120 },
  presentPostOffice: { column: 'present_post_office', max: 120 },
  presentPostCode: { column: 'present_post_code', max: 10 },
  sameAsPresent: { column: 'same_as_present_address', boolean: true },

  // permanent address
  permCareOf: { column: 'permanent_care_of', max: 140 },
  permDistrict: { column: 'permanent_district', max: 120 },
  permVillage: { column: 'permanent_house_road', max: 200 },
  permUpazila: { column: 'permanent_upazila', max: 120 },
  permPostOffice: { column: 'permanent_post_office', max: 120 },
  permPostCode: { column: 'permanent_post_code', max: 10 },

  // SSC
  sscExam: { column: 'ssc_examination', max: 60 },
  sscBoard: { column: 'ssc_board', max: 60 },
  sscRoll: { column: 'ssc_roll_number', max: 30 },
  sscResultOnly: { column: 'ssc_result', max: 40 },
  sscGroup: { column: 'ssc_group_subject', max: 60 },
  sscYear: { column: 'ssc_passing_year', year: true },

  // HSC
  hscExam: { column: 'hsc_examination', max: 60 },
  hscBoard: { column: 'hsc_board', max: 60 },
  hscRoll: { column: 'hsc_roll_number', max: 30 },
  hscResultOnly: { column: 'hsc_result', max: 40 },
  hscGroup: { column: 'hsc_group_subject', max: 60 },
  hscYear: { column: 'hsc_passing_year', year: true },

  // graduation
  gradExam: { column: 'graduation_examination', max: 80 },
  gradSubject: { column: 'graduation_subject_degree', max: 120 },
  gradUniversity: { column: 'graduation_university', max: 160 },
  gradResult: { column: 'graduation_result', max: 40 },
  gradYear: { column: 'graduation_passing_year', year: true },
  gradDuration: { column: 'graduation_course_duration', max: 40 },

  // masters
  mastersApplicable: { column: 'masters_applicable', boolean: true },
  mastersExam: { column: 'masters_examination', max: 80 },
  mastersSubject: { column: 'masters_subject_degree', max: 120 },
  mastersUniversity: { column: 'masters_university', max: 160 },
  mastersResult: { column: 'masters_result', max: 40 },
  mastersYear: { column: 'masters_passing_year', year: true },
  mastersDuration: { column: 'masters_course_duration', max: 40 },

  // experience switch + skills
  expApplicable: { column: 'experience_applicable', boolean: true },
  computerSkill: { column: 'computer_technical_skills', max: 240 },
  professionalSkills: { column: 'professional_skills', max: 240 },
  typingSpeed: { column: 'professional_skills', max: 240 },
  stenoSpeed: { column: 'professional_skills', max: 240 },
  otherSkill: { column: 'other_skills', max: 240 },
  otherSkills: { column: 'other_skills', max: 240 },
  extraNotes: { column: 'additional_qualifications', max: 500 },
  additionalQualifications: { column: 'additional_qualifications', max: 500 },

  // declaration
  consent: { column: 'declaration_accepted', boolean: true }
};

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const BN_DIGITS = '০১২৩৪৫৬৭৮৯';
const AR_DIGITS = '٠١٢٣٤٥٦٧٨٩';

/** ২০১৮ → 2018, so a typed INTEGER column never gets a Bangla numeral. */
function toAsciiDigits(value) {
  return String(value === null || value === undefined ? '' : value).replace(/[০-৯٠-٩]/g, (digit) => {
    const bn = BN_DIGITS.indexOf(digit);
    if (bn >= 0) return String(bn);
    return String(AR_DIGITS.indexOf(digit));
  });
}

function text(value, max) {
  return toAsciiDigits(value).trim().slice(0, max);
}

/** dd/mm/yyyy or d-m-yyyy → yyyy-mm-dd (a date column rejects anything else). */
function isoDate(value) {
  const text = String(value || '').trim();
  if (ISO_DATE.test(text)) return text;
  const match = text.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})$/);
  if (!match) return undefined;
  const [, day, month, year] = match;
  const candidate = `${year}-${month.padStart(2, '0')}-${day.padStart(2, '0')}`;
  const check = new Date(`${candidate}T00:00:00Z`);
  return Number.isNaN(check.getTime()) ? undefined : candidate;
}

/** Typed value for one column, or undefined when nothing usable was given. */
function columnValue(spec, raw) {
  if (spec.boolean) {
    if (raw === undefined || raw === null) return undefined;
    return Boolean(raw);
  }
  const value = text(raw, spec.max || 200);
  if (!value) return undefined;
  if (spec.date) return isoDate(value);
  if (spec.year) {
    const year = Number(String(value).replace(/\D/g, '').slice(0, 4));
    return Number.isFinite(year) && year >= 1900 && year <= 2100 ? year : undefined;
  }
  return value;
}

/** Only the columns the caller actually has a value for. */
function buildProfileUploadRow(data = {}) {
  const row = {};
  for (const [key, spec] of Object.entries(COLUMNS)) {
    const value = columnValue(spec, data[key]);
    if (value === undefined) continue;
    // First writer wins per column (typing+steno both feed professional_skills).
    if (Object.prototype.hasOwnProperty.call(row, spec.column)) {
      row[spec.column] = `${row[spec.column]}, ${value}`.slice(0, spec.max || 240);
      continue;
    }
    row[spec.column] = value;
  }
  return row;
}

/** The form keeps the scan's job list in one hidden field as JSON. */
function experienceList(data = {}) {
  if (Array.isArray(data.experiences)) return data.experiences;
  if (typeof data.experiences === 'string' && data.experiences.trim().startsWith('[')) {
    try {
      const parsed = JSON.parse(data.experiences);
      return Array.isArray(parsed) ? parsed : [];
    } catch (_) {
      return [];
    }
  }
  return [];
}

/** One row per job; the parser's list first, the single form block second. */
function buildWorkExperiences(data = {}) {
  const list = experienceList(data);
  const rows = [];

  list.forEach((entry) => {
    const organization = text(entry?.organization, 160);
    if (!organization) return;
    rows.push({
      organization_name: organization,
      designation_rank: text(entry?.designation, 120) || null,
      employed_on: text(entry?.employedOn, 60) || null,
      office_address: text(entry?.address, 200) || null,
      from_date: ISO_DATE.test(String(entry?.from || '')) ? String(entry.from) : null,
      to_date: ISO_DATE.test(String(entry?.to || '')) ? String(entry.to) : null,
      is_currently_working: Boolean(entry?.current),
      job_description: text(entry?.description, 500) || null
    });
  });

  if (rows.length === 0) {
    const organization = text(data.expOrganization, 160);
    if (organization) {
      rows.push({
        organization_name: organization,
        designation_rank: text(data.expDesignation, 120) || null,
        employed_on: text(data.expEmployedOn, 60) || null,
        office_address: text(data.expAddress, 200) || null,
        from_date: ISO_DATE.test(String(data.expFrom || '')) ? String(data.expFrom) : null,
        to_date: ISO_DATE.test(String(data.expTo || '')) ? String(data.expTo) : null,
        is_currently_working: Boolean(data.expCurrentlyWorking),
        job_description: text(data.expDescription, 500) || null
      });
    }
  }

  return rows.slice(0, 10).map((row, index) => ({ ...row, display_order: index }));
}

function isMissingTable(error) {
  if (!error) return false;
  if (error.code === '42P01') return true;
  return /relation .* does not exist|could not find the table/i.test(error.message || '');
}

/** PostgREST names the offending column; use it to retry without that column. */
function unknownColumn(error) {
  const message = String(error?.message || '');
  if (!/column|schema cache/i.test(message)) return '';
  const named = /'([a-z0-9_]+)'\s*(?:column|of)|column "([a-z0-9_]+)"/i.exec(message);
  return named ? named[1] || named[2] || '' : '';
}

/**
 * Write the profile + experiences.
 *
 * @returns {Promise<{saved:boolean, reason?:string, profileId?:string, columns?:number, experiences?:number}>}
 */
async function saveProfileUploadData({ client, userId, data = {}, logger = console } = {}) {
  if (!client || !userId) return { saved: false, reason: 'not_configured' };

  const existing = await client
    .from('profile_upload_data')
    .select('id, full_name, declaration_accepted')
    .eq('user_id', userId)
    .maybeSingle();

  if (existing.error) {
    if (isMissingTable(existing.error)) {
      logger.info?.('[profile] profile_upload_data is not created yet — profile kept in `profiles` only');
      return { saved: false, reason: 'table_missing' };
    }
    logger.warn?.('[profile] could not read profile_upload_data', {
      code: existing.error.code,
      message: existing.error.message
    });
    return { saved: false, reason: 'read_failed' };
  }

  const current = existing.data || null;
  const row = buildProfileUploadRow(data);

  // full_name is NOT NULL, so the first insert needs one: use the Bangla name
  // when the Latin one was not given. On an update the stored name stays as-is.
  if (!row.full_name && !current) {
    row.full_name = text(data.nameBn, 140);
  }
  if (!current && !row.full_name) {
    return { saved: false, reason: 'missing_name' };
  }

  if (row.declaration_accepted === true && current?.declaration_accepted !== true) {
    row.declaration_accepted_at = new Date().toISOString();
  }

  const write = async (payload) => {
    const columns = { ...payload };
    for (let attempt = 0; attempt < 6; attempt += 1) {
      const response = current
        ? await client.from('profile_upload_data').update(columns).eq('id', current.id).select('id').maybeSingle()
        : await client.from('profile_upload_data').insert({ ...columns, user_id: userId }).select('id').maybeSingle();
      if (!response.error) return { row: response.data, error: null };
      const column = unknownColumn(response.error);
      if (!column || !(column in columns)) return { row: null, error: response.error };
      // A column this project has not migrated yet: drop it and try again.
      delete columns[column];
      logger.warn?.('[profile] column missing in profile_upload_data', { column });
    }
    return { row: null, error: new Error('too many unknown columns') };
  };

  const saved = await write(row);
  if (saved.error) {
    if (isMissingTable(saved.error) || unknownColumn(saved.error)) {
      return { saved: false, reason: 'schema_mismatch' };
    }
    logger.warn?.('[profile] profile_upload_data write failed', {
      code: saved.error.code,
      message: saved.error.message
    });
    return { saved: false, reason: 'write_failed' };
  }

  const profileId = saved.row?.id || current?.id || null;
  const experiences = buildWorkExperiences(data);
  let savedExperiences = 0;

  if (profileId && experiences.length > 0) {
    // The form is the source of truth for the job list: replace, don't append,
    // otherwise every save would duplicate the same two jobs.
    const cleared = await client.from('profile_work_experiences').delete().eq('profile_id', profileId);
    if (cleared.error && !isMissingTable(cleared.error)) {
      logger.warn?.('[profile] could not clear old work experiences', {
        code: cleared.error.code,
        message: cleared.error.message
      });
    }
    const inserted = await client
      .from('profile_work_experiences')
      .insert(experiences.map((entry) => ({ ...entry, profile_id: profileId })));
    if (inserted.error) {
      logger.warn?.('[profile] work experiences were not saved', {
        code: inserted.error.code,
        message: inserted.error.message
      });
    } else {
      savedExperiences = experiences.length;
    }
  }

  // ---------------------------------------------------------------- read-back
  // An HTTP 200 is not proof: read the row again and compare what the database
  // actually holds with what we asked it to store.
  let verify = { readBack: false };
  try {
    const again = await client
      .from('profile_upload_data')
      .select('*')
      .eq('id', profileId)
      .maybeSingle();
    if (!again.error && again.data) {
      const mismatches = [];
      for (const [column, expected] of Object.entries(row)) {
        const actual = again.data[column];
        const left = expected === null || expected === undefined ? '' : String(expected);
        const right = actual === null || actual === undefined ? '' : String(actual);
        if (left !== right && !(Number(left) === Number(right) && left !== '' && right !== '')) {
          mismatches.push({ column, expected: left, actual: right });
        }
      }
      const storedExperiences = await client
        .from('profile_work_experiences')
        .select('id')
        .eq('profile_id', profileId);
      verify = {
        readBack: true,
        checked: Object.keys(row).length,
        mismatches,
        experiencesStored: Array.isArray(storedExperiences.data) ? storedExperiences.data.length : null
      };
    } else {
      verify = { readBack: false, reason: again.error ? again.error.message : 'row_missing' };
    }
  } catch (error) {
    verify = { readBack: false, reason: (error && error.message) || 'read_back_failed' };
  }

  return {
    saved: true,
    profileId,
    columns: Object.keys(row).length,
    writtenColumns: Object.keys(row),
    experiences: savedExperiences,
    verify
  };
}

module.exports = {
  COLUMNS,
  buildProfileUploadRow,
  buildWorkExperiences,
  saveProfileUploadData
};
