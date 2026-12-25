'use strict';

/**
 * The career-profile tables (`profile_upload_data` + `profile_work_experiences`).
 *
 * The customer's own SQL created them; the app must fill every column it has a
 * value for, never blank one, and keep working when the table is not there yet.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  buildProfileUploadRow,
  buildWorkExperiences,
  saveProfileUploadData
} = require('../lib/profileUploadData');

const silentLogger = { debug() {}, info() {}, warn() {}, error() {}, child() { return silentLogger; } };

const USER_ID = '11111111-1111-4111-8111-111111111111';
const PROFILE_ID = '22222222-2222-4222-8222-222222222222';

/** Just enough PostgREST to run one read, one write and the child replace. */
function fakeClient({ existing = null, tableMissing = false, badColumn = '' } = {}) {
  const calls = [];
  let row = existing ? { ...existing } : null;
  let children = [];

  const fail = () => ({
    data: null,
    error: tableMissing
      ? { code: 'PGRST205', message: "Could not find the table 'public.profile_upload_data' in the schema cache" }
      : null
  });

  const client = {
    __children: () => children,
    from(table) {
      const api = {
        _payload: null,
        select() {
          return api;
        },
        eq(column, value) {
          api._filter = { column, value };
          return api;
        },
        order() {
          return api;
        },
        insert(payload) {
          calls.push({ table, op: 'insert', payload });
          const unknown = badColumn && JSON.stringify(payload).includes(`"${badColumn}"`);
          if (unknown) {
            api._error = {
              code: 'PGRST204',
              message: `Could not find the '${badColumn}' column of '${table}' in the schema cache`
            };
          } else if (table === 'profile_upload_data') {
            row = { id: PROFILE_ID, ...payload };
          } else {
            children = [...children, ...(Array.isArray(payload) ? payload : [payload])];
          }
          return api;
        },
        update(payload) {
          calls.push({ table, op: 'update', payload });
          if (badColumn && JSON.stringify(payload).includes(`"${badColumn}"`)) {
            api._error = {
              code: 'PGRST204',
              message: `Could not find the '${badColumn}' column of '${table}' in the schema cache`
            };
          } else {
            row = { ...row, ...payload };
          }
          return api;
        },
        delete() {
          calls.push({ table, op: 'delete' });
          children = [];
          return api;
        },
        async maybeSingle() {
          if (tableMissing) return fail();
          if (api._error) return { data: null, error: api._error };
          return { data: table === 'profile_upload_data' ? row : null, error: null };
        },
        then(resolve) {
          if (tableMissing) return resolve(fail());
          if (api._error) return resolve({ data: null, error: api._error });
          return resolve({ data: null, error: null });
        }
      };
      return api;
    }
  };

  return { client, calls, current: () => row };
}

test('every scanned field gets its own column', () => {
  const row = buildProfileUploadRow({
    name: 'MD RAHIM UDDIN',
    nameBn: 'মোঃ রহিম উদ্দিন',
    dob: '২০০২-০৮-১৫',
    fatherName: 'MD KARIM',
    guardianName: 'ignored',
    motherNameBn: 'মাছুমা বেগম',
    nationality: 'Bangladeshi',
    religion: 'Islam',
    gender: 'Male',
    nid: '1998234567',
    birthReg: '19982345678901234',
    passport: 'BX1234567',
    maritalStatus: 'Married',
    phone: '01712345678',
    confirmPhone: '01812345678',
    email: 'rahim@example.com',
    bloodGroup: 'B+',
    occupation: 'Teacher',
    deptStatus: 'None',
    presentCareOf: 'MD KARIM',
    district: 'ঢাকা',
    presentVillage: 'রামপুর',
    presentUpazila: 'সদর',
    presentPostOffice: 'মিরপুর',
    presentPostCode: '১২১৬',
    sameAsPresent: true,
    permDistrict: 'কুমিল্লা',
    permPostCode: '3500',
    sscExam: 'SSC',
    sscBoard: 'Dhaka',
    sscRoll: '123456',
    sscResultOnly: '4.83',
    sscGroup: 'Science',
    sscYear: '২০১৮',
    hscYear: '2020',
    gradUniversity: 'Dhaka University',
    gradYear: '2024',
    mastersApplicable: false,
    computerSkill: 'MS Word, Excel',
    typingSpeed: 'EN 30 WPM',
    extraNotes: 'N/A',
    consent: true
  });

  assert.equal(row.full_name, 'MD RAHIM UDDIN');
  assert.equal(row.full_name_bn, 'মোঃ রহিম উদ্দিন');
  assert.equal(row.date_of_birth, '2002-08-15', 'Bangla digits in a date are converted');
  assert.equal(row.father_name_en, 'MD KARIM');
  assert.equal(row.mother_name_bn, 'মাছুমা বেগম');
  assert.equal(row.nid_number, '1998234567');
  assert.equal(row.blood_group, 'B+');
  assert.equal(row.present_district, 'ঢাকা');
  assert.equal(row.present_post_code, '1216');
  assert.equal(row.same_as_present_address, true);
  assert.equal(row.permanent_district, 'কুমিল্লা');
  assert.equal(row.ssc_passing_year, 2018, 'a typed INTEGER column never gets ২০১৮');
  assert.equal(row.hsc_passing_year, 2020);
  assert.equal(row.graduation_passing_year, 2024);
  assert.equal(row.masters_applicable, false);
  assert.equal(row.declaration_accepted, true);
  // Both speeds feed one column instead of overwriting each other.
  assert.equal(row.professional_skills, 'EN 30 WPM');
  // Nothing invented for columns that have no value.
  assert.ok(!('spouse_name' in row));
});

test('an empty form writes nothing (never blanks a profile)', () => {
  assert.deepEqual(buildProfileUploadRow({}), {});
  assert.deepEqual(buildProfileUploadRow({ name: '   ', dob: 'not a date', sscYear: 'abc' }), {});
});

test('each job becomes its own experience row, in order', () => {
  const rows = buildWorkExperiences({
    experiences: [
      {
        organization: 'ABC Ltd',
        designation: 'Officer',
        from: '2019-02-01',
        to: '2021-12-31',
        address: 'Motijheel, Dhaka',
        employedOn: 'Private'
      },
      { organization: 'XYZ Bank', designation: 'Assistant Manager', from: '2022-01-05', current: true }
    ]
  });

  assert.equal(rows.length, 2);
  assert.equal(rows[0].organization_name, 'ABC Ltd');
  assert.equal(rows[0].from_date, '2019-02-01');
  assert.equal(rows[0].display_order, 0);
  assert.equal(rows[1].is_currently_working, true);
  assert.equal(rows[1].to_date, null);
  assert.equal(rows[1].display_order, 1);
});

test('the hidden form field carries the job list as JSON', () => {
  const rows = buildWorkExperiences({
    experiences: JSON.stringify([{ organization: 'ABC Ltd', designation: 'Officer' }])
  });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].organization_name, 'ABC Ltd');
});

test('a save creates the profile row and its jobs', async () => {
  const { client, current } = fakeClient();
  const result = await saveProfileUploadData({
    client,
    userId: USER_ID,
    logger: silentLogger,
    data: {
      name: 'MD RAHIM UDDIN',
      district: 'ঢাকা',
      consent: true,
      experiences: [{ organization: 'ABC Ltd', designation: 'Officer' }]
    }
  });

  assert.equal(result.saved, true);
  assert.equal(result.experiences, 1);
  const row = current();
  assert.equal(row.user_id, USER_ID);
  assert.equal(row.full_name, 'MD RAHIM UDDIN');
  assert.equal(row.present_district, 'ঢাকা');
  assert.ok(row.declaration_accepted_at, 'the declaration time is stamped once');
});

test('a second save updates in place and replaces the job list', async () => {
  const { client, calls } = fakeClient({ existing: { id: PROFILE_ID, full_name: 'OLD NAME' } });
  const result = await saveProfileUploadData({
    client,
    userId: USER_ID,
    logger: silentLogger,
    data: { district: 'কুমিল্লা', experiences: [{ organization: 'XYZ Bank', designation: 'AM' }] }
  });

  assert.equal(result.saved, true);
  assert.ok(calls.some((call) => call.op === 'update'));
  const updates = calls.filter((call) => call.table === 'profile_work_experiences');
  assert.deepEqual(updates.map((call) => call.op), ['delete', 'insert'], 'no duplicate jobs on re-save');
  // The stored name is not wiped by a save that has no name field.
  assert.equal(calls.find((call) => call.op === 'update').payload.full_name, undefined);
});

test('without the table the save says so instead of failing', async () => {
  const { client } = fakeClient({ tableMissing: true });
  const result = await saveProfileUploadData({
    client,
    userId: USER_ID,
    logger: silentLogger,
    data: { name: 'MD RAHIM', district: 'ঢাকা' }
  });
  assert.deepEqual(result, { saved: false, reason: 'table_missing' });
});

test('a column the migration has not added yet is skipped, the rest is saved', async () => {
  const { client, current } = fakeClient({ badColumn: 'blood_group' });
  const result = await saveProfileUploadData({
    client,
    userId: USER_ID,
    logger: silentLogger,
    data: { name: 'MD RAHIM', bloodGroup: 'B+', district: 'ঢাকা' }
  });

  assert.equal(result.saved, true);
  const row = current();
  assert.equal(row.present_district, 'ঢাকা');
  assert.ok(!('blood_group' in row), 'the unknown column is dropped, not fatal');
});

test('a profile without any name is not inserted (full_name is NOT NULL)', async () => {
  const { client } = fakeClient();
  const result = await saveProfileUploadData({
    client,
    userId: USER_ID,
    logger: silentLogger,
    data: { district: 'ঢাকা' }
  });
  assert.deepEqual(result, { saved: false, reason: 'missing_name' });
});

// ------------------------------------------------------- read-back verification
test('a save reports what the database actually holds, not what we asked', async () => {
  const calls = [];
  const stored = {};
  const client = {
    from(table) {
      const api = {
        select() { return api; },
        eq() { return api; },
        maybeSingle: async () => ({ data: stored[table] || null, error: null }),
        insert: (payload) => {
          // Warehouse behaviour we are simulating: the column accepts only 5
          // characters, so what comes back is not what we sent.
          stored[table] = { id: 'row-1', ...payload, full_name: (payload.full_name || '').slice(0, 5) };
          calls.push({ table, op: 'insert', payload });
          return { select: () => ({ maybeSingle: async () => ({ data: { id: 'row-1' }, error: null }) }) };
        },
        update: (payload) => {
          // The database silently trims one column: read-back must notice.
          stored[table] = { ...(stored[table] || {}), ...payload, full_name: (payload.full_name || '').slice(0, 5) };
          calls.push({ table, op: 'update', payload });
          return { select: () => ({ maybeSingle: async () => ({ data: { id: 'row-1' }, error: null }) }) };
        },
        delete() { return { eq: async () => ({ error: null }) }; }
      };
      return api;
    }
  };

  const result = await saveProfileUploadData({
    client,
    userId: 'user-1',
    data: { name: 'MD RAHIM UDDIN', gender: 'Male', bloodGroup: 'B+' }
  });

  assert.equal(result.saved, true);
  assert.equal(result.verify.readBack, true);
  assert.equal(result.verify.checked, result.writtenColumns.length);
  assert.deepEqual(
    result.verify.mismatches.map((item) => item.column),
    ['full_name'],
    'a column the database changed is reported'
  );
});
