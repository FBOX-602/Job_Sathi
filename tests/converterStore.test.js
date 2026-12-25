'use strict';

/**
 * Session store — graceful degradation when the new columns are not there yet.
 *
 * The slot/document columns come from 20261226000001_document_scan_pipeline.sql.
 * A customer scanning before that migration runs must still get their review
 * session, so the store retries with the older row shape instead of failing.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const { createConverterStore, isMissingColumn, isMissingTable, describeDbError } = require('../lib/converterStore');

const silentLogger = { debug() {}, info() {}, warn() {}, error() {}, child() { return silentLogger; } };

const USER_ID = '11111111-1111-4111-8111-111111111111';
const SESSION_ID = '44444444-4444-4444-8444-444444444444';

/** Minimal PostgREST stand-in: rejects any row carrying the newer columns. */
function retiredSchemaClient({ failCode = 'PGRST204' } = {}) {
  const calls = [];
  const state = { session: null, extraction: null };

  const guard = (payload) => {
    const row = Array.isArray(payload) ? payload[0] : payload;
    const extra = ['slot_keys', 'client_document_ids', 'applied_keys', 'source', 'slot_key', 'client_document_id', 'character_count', 'confidence'];
    const found = extra.filter((key) => Object.prototype.hasOwnProperty.call(row || {}, key));
    if (!found.length) return null;
    return {
      code: failCode,
      message: `Could not find the '${found[0]}' column of 'document_import_sessions' in the schema cache`
    };
  };

  const client = {
    from(table) {
      const builder = {
        _payload: null,
        insert(payload) {
          calls.push({ table, op: 'insert', payload });
          const problem = guard(payload);
          if (problem) {
            builder._error = problem;
          } else if (table === 'document_import_sessions') {
            state.session = { id: SESSION_ID, user_id: USER_ID, ...payload };
          } else {
            state.extraction = Array.isArray(payload) ? payload[0] : payload;
          }
          return builder;
        },
        update(payload) {
          calls.push({ table, op: 'update', payload });
          const problem = guard(payload);
          if (problem) {
            builder._error = problem;
          } else if (state.session) {
            state.session = { ...state.session, ...payload };
          }
          return builder;
        },
        select() {
          return builder;
        },
        eq() {
          return builder;
        },
        limit() {
          return builder;
        },
        async single() {
          if (builder._error) return { data: null, error: builder._error };
          return { data: state.session, error: null };
        },
        then(resolve) {
          resolve({ data: builder._error ? null : state.session, error: builder._error || null });
        }
      };
      return builder;
    }
  };

  return { client, state, calls };
}

test('unknown-column errors are recognised, table errors stay separate', () => {
  assert.equal(isMissingColumn({ code: '42703' }), true);
  assert.equal(isMissingColumn({ code: 'PGRST204' }), true);
  assert.equal(isMissingColumn({ message: "column \"slot_key\" does not exist" }), true);
  assert.equal(isMissingColumn({ code: '42P01', message: 'relation "x" does not exist' }), false);
  assert.equal(isMissingTable({ code: '42P01' }), true);
  assert.equal(isMissingTable({ code: 'PGRST204' }), false);
});

test('a session survives a database without the slot columns', async () => {
  const { client, state, calls } = retiredSchemaClient();
  const store = createConverterStore({ client, logger: silentLogger });

  const { session, storage } = await store.createSession({
    userId: USER_ID,
    status: 'review_required',
    draft: { fields: {} },
    documentCount: 2,
    parserVersion: 'test',
    source: 'browser_ocr',
    slotKeys: ['nid_birth_certificate'],
    clientDocumentIds: [SESSION_ID]
  });

  assert.equal(storage, 'database');
  assert.equal(session.id, SESSION_ID);
  assert.ok(
    calls.filter((call) => call.op === 'insert').length > 1,
    'the row is retried without the columns this database does not have'
  );
  assert.ok(!('slot_keys' in state.session), 'the older row shape is stored');
  assert.equal(state.session.document_count, 2);
});

test('extractions fall back the same way, keeping the text', async () => {
  const { client, state, calls } = retiredSchemaClient();
  const store = createConverterStore({ client, logger: silentLogger });

  const result = await store.addExtractions({
    sessionId: SESSION_ID,
    userId: USER_ID,
    files: [
      {
        filename: 'nid.jpg',
        text: 'নাম: মোঃ রহিম উদ্দিন',
        documentType: 'nid',
        engine: 'browser-ocr',
        fields: { nameBn: { value: 'মোঃ রহিম উদ্দিন' } },
        slotKey: 'nid_birth_certificate',
        documentId: SESSION_ID,
        confidence: 0.9
      }
    ]
  });

  assert.equal(result.storage, 'database');
  assert.ok(calls.filter((call) => call.op === 'insert').length > 1);
  assert.equal(state.extraction.extracted_text, 'নাম: মোঃ রহিম উদ্দিন');
  assert.ok(!('slot_key' in state.extraction));
});

test('a confirmed scan keeps its applied keys on the full schema', async () => {
  const { client, state } = retiredSchemaClient();
  const store = createConverterStore({ client, logger: silentLogger });
  await store.createSession({ userId: USER_ID, status: 'review_required', draft: {} });
  // First insert falls back (retired schema), so the row itself has no slot keys;
  // updating with applied_keys must therefore also fall back, not throw.
  const updated = await store.updateSession(SESSION_ID, USER_ID, {
    status: 'confirmed',
    applied_fields: ['nid'],
    applied_keys: ['nid'],
    confirmed_at: '2026-12-26T00:00:00.000Z'
  });
  assert.equal(updated.storage, 'database');
  assert.equal(state.session.status, 'confirmed');
  assert.deepEqual(state.session.applied_fields, ['nid']);
});

test('a failing constraint degrades to memory and names the constraint', async () => {
  const refusal = {
    data: null,
    error: { code: '23514', message: 'new row violates check constraint "document_import_sessions_source_check"' }
  };
  const chain = {
    insert: () => chain,
    select: () => chain,
    single: async () => refusal,
    then: (resolve) => resolve(refusal)
  };
  const client = {
    from: (table) => {
      assert.equal(table, 'document_import_sessions');
      return chain;
    }
  };

  assert.equal(describeDbError(refusal.error), '23514 document_import_sessions_source_check');

  const store = createConverterStore({ client, logger: silentLogger });
  const { session, storage, warning } = await store.createSession({
    userId: USER_ID,
    status: 'review_required',
    draft: { fields: { name: { value: 'মোঃ রহিম উদ্দিন' } } }
  });

  assert.equal(storage, 'memory');
  assert.equal(warning, '23514 document_import_sessions_source_check');
  assert.ok(session.id, 'the customer still gets a reviewable session');
  assert.equal(session.draft.fields.name.value, 'মোঃ রহিম উদ্দিন');
});

test('an older table without a base column still stores the session', async () => {
  // The live project had document_import_sessions without `approved`, which
  // PostgREST reports as PGRST204 — the old fixed "legacy row" retry kept the
  // column and failed again, so the scan fell back to memory every time.
  const calls = [];
  let stored = null;
  const missing = new Set(['approved', 'parser_version']);
  const client = {
    from(table) {
      const builder = {
        insert(payload) {
          calls.push({ table, payload });
          const found = [...missing].filter((column) => Object.prototype.hasOwnProperty.call(payload, column));
          if (found.length) {
            builder._error = {
              code: 'PGRST204',
              message: `Could not find the '${found[0]}' column of '${table}' in the schema cache`
            };
          } else {
            stored = { id: SESSION_ID, ...payload };
          }
          return builder;
        },
        select: () => builder,
        async single() {
          return builder._error
            ? { data: null, error: builder._error }
            : { data: stored, error: null };
        }
      };
      return builder;
    }
  };

  const store = createConverterStore({ client, logger: silentLogger });
  const { session, storage, warning } = await store.createSession({
    userId: USER_ID,
    status: 'review_required',
    draft: { fields: {} },
    documentCount: 1,
    parserVersion: 'test'
  });

  assert.equal(storage, 'database', 'the row lands instead of falling back to memory');
  assert.equal(warning, undefined);
  assert.equal(stored.id, SESSION_ID);
  assert.ok(!('approved' in stored), 'the missing column is dropped');
  assert.ok(!('parser_version' in stored));
  assert.equal(stored.document_count, 1);
  assert.equal(session.id, SESSION_ID);
  // one attempt per missing column + the successful one
  assert.equal(calls.length, 3);
});
