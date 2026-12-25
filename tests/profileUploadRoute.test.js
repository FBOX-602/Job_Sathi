'use strict';

/**
 * `PUT /api/profile` must also fill the career-profile tables
 * (`profile_upload_data` + `profile_work_experiences`), because that is what the
 * customer actually reads — and it is where a scan's fields have to end up.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('../app');
const { loadConfig } = require('../lib/config');
const { createFakeSupabase } = require('./helpers/fakeSupabase');

const silentLogger = { debug() {}, info() {}, warn() {}, error() {}, child() { return silentLogger; } };

const USER_ID = '11111111-1111-4111-8111-111111111111';
const USERS = { 'user-token': { id: USER_ID, email: 'user@example.com' } };

function tables() {
  return {
    profiles: [{ id: USER_ID, full_name: '', mobile_number: '', application_data: {} }],
    profile_upload_data: [],
    profile_work_experiences: [],
    client_documents: [],
    document_slots: [],
    payment_orders: [],
    notifications: [],
    admin_activity_logs: [],
    admin_users: []
  };
}

async function boot({ seed = tables() } = {}) {
  const client = createFakeSupabase({ tables: seed, users: USERS });
  const config = loadConfig({
    NODE_ENV: 'test',
    SUPABASE_URL: 'https://test-project.supabase.co',
    SUPABASE_ANON_KEY: 'anon-key',
    SUPABASE_SERVICE_ROLE_KEY: 'service-role-key',
    CREDENTIAL_ENCRYPTION_KEY: 'c'.repeat(64),
    RATE_LIMIT_ENABLED: 'false',
    CONVERTER_ENABLED: 'false'
  });
  const app = createApp({ config, client, anonClient: client, logger: silentLogger });
  const server = await new Promise((resolve) => {
    const instance = app.listen(0, '127.0.0.1', () => resolve(instance));
  });
  const base = `http://127.0.0.1:${server.address().port}`;

  const putProfile = async (body, token = 'user-token') => {
    const response = await fetch(`${base}/api/profile`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : null };
  };

  return { client, putProfile, close: () => new Promise((resolve) => server.close(resolve)) };
}

const SCANNED = {
  name: 'MD RAHIM UDDIN',
  nameBn: 'মোঃ রহিম উদ্দিন',
  dob: '2002-08-15',
  fatherName: 'MD KARIM UDDIN',
  motherNameBn: 'মাছুমা বেগম',
  bloodGroup: 'B+',
  maritalStatus: 'Married',
  phone: '01712345678',
  nid: '1998234567',
  gender: 'Male',
  presentVillage: 'রামপুর',
  presentUpazila: 'কুমিল্লা সদর',
  district: 'কুমিল্লা',
  presentPostCode: '3500',
  sscExam: 'SSC',
  sscBoard: 'Dhaka',
  sscRoll: '123456',
  sscResultOnly: '4.83',
  sscYear: '2018',
  expApplicable: true,
  computerSkill: 'MS Word, Excel, Email',
  consent: true,
  experiences: JSON.stringify([
    { organization: 'ABC Ltd', designation: 'Officer', from: '2019-02-01', to: '2021-12-31' },
    { organization: 'XYZ Bank', designation: 'Assistant Manager', from: '2022-01-05', current: true }
  ])
};

test('saving the profile writes every scanned field into profile_upload_data', async () => {
  const app = await boot();
  try {
    const { status, body } = await app.putProfile({
      full_name: SCANNED.name,
      mobile_number: SCANNED.phone,
      date_of_birth: SCANNED.dob,
      nid_number: SCANNED.nid,
      gender: SCANNED.gender,
      application_data: SCANNED,
      consent: true
    });

    assert.equal(status, 200);
    assert.equal(body.uploadData.saved, true);
    assert.equal(body.uploadData.experiences, 2);

    const row = app.client.__store.tables.profile_upload_data[0];
    assert.equal(row.user_id, USER_ID);
    assert.equal(row.full_name, 'MD RAHIM UDDIN');
    assert.equal(row.full_name_bn, 'মোঃ রহিম উদ্দিন');
    assert.equal(row.blood_group, 'B+');
    assert.equal(row.marital_status, 'Married');
    assert.equal(row.present_district, 'কুমিল্লা');
    assert.equal(row.present_post_code, '3500');
    assert.equal(row.ssc_passing_year, 2018);
    assert.equal(row.experience_applicable, true);
    assert.equal(row.declaration_accepted, true);
  } finally {
    await app.close();
  }
});

test('both jobs land in profile_work_experiences with their own dates', async () => {
  const app = await boot();
  try {
    await app.putProfile({ full_name: SCANNED.name, application_data: SCANNED, consent: true });

    const jobs = app.client.__store.tables.profile_work_experiences;
    assert.equal(jobs.length, 2);
    assert.deepEqual(
      jobs.map((job) => [job.organization_name, job.designation_rank, job.display_order]),
      [
        ['ABC Ltd', 'Officer', 0],
        ['XYZ Bank', 'Assistant Manager', 1]
      ]
    );
    assert.equal(jobs[0].from_date, '2019-02-01');
    assert.equal(jobs[1].is_currently_working, true);
    assert.ok(jobs[0].profile_id, 'child rows point at the parent profile');
  } finally {
    await app.close();
  }
});

test('saving twice does not duplicate the profile or the jobs', async () => {
  const app = await boot();
  try {
    await app.putProfile({ full_name: SCANNED.name, application_data: SCANNED, consent: true });
    await app.putProfile({ full_name: SCANNED.name, application_data: SCANNED, consent: true });

    assert.equal(app.client.__store.tables.profile_upload_data.length, 1);
    assert.equal(app.client.__store.tables.profile_work_experiences.length, 2);
  } finally {
    await app.close();
  }
});

test('a profile save without application_data still cannot 500', async () => {
  const app = await boot();
  try {
    const { status } = await app.putProfile({ full_name: 'MD RAHIM', mobile_number: '01712345678' });
    assert.equal(status, 200);
  } finally {
    await app.close();
  }
});
