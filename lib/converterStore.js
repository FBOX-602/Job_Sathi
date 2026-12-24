'use strict';

/**
 * Session storage for the document converter.
 *
 * Primary store: `document_import_sessions` + `document_extractions`
 * (migration 20261225000001_offline_doc_converter.sql).
 *
 * The migration is additive and has to be run by the operator, so until then
 * the store degrades to a small in-process memory map: the feature keeps
 * working in a single instance and the API says `storage: 'memory'` instead of
 * failing. Nothing is ever written to an existing table.
 */

const crypto = require('crypto');

const MEMORY_TTL_MS = 2 * 60 * 60 * 1000;
const MEMORY_MAX_SESSIONS = 200;

function isMissingTable(error) {
  if (!error) return false;
  if (error.code === '42P01') return true;
  return /relation .* does not exist|could not find the table/i.test(error.message || '');
}

/**
 * The slot / document-link columns come from a later migration
 * (20261226000001_document_scan_pipeline.sql). Until the operator runs it the
 * scan must still be stored, so a "column does not exist" answer downgrades to
 * the older, narrower row instead of failing the request.
 */
function isMissingColumn(error) {
  if (!error) return false;
  if (error.code === '42703' || error.code === 'PGRST204') return true;
  return /column .* does not exist|could not find the .* column|schema cache/i.test(error.message || '');
}

/**
 * Short, non-sensitive fingerprint of a database error for the scan diagnostics
 * (a screenshot of the card then says *why* the row was not stored). The full
 * driver message only ever reaches the server log.
 */
function describeDbError(error) {
  if (!error) return 'db_error';
  const code = String(error.code || '').trim();
  const constraint = (/"([^"]+)"/.exec(error.message || '') || [])[1] || '';
  const fingerprint = [code, constraint].filter(Boolean).join(' ');
  return fingerprint || 'db_error';
}

function createConverterStore({ client, logger = console } = {}) {
  const memory = new Map();
  let usingMemory = !client;
  let warned = false;

  function noteFallback(error) {
    usingMemory = true;
    if (warned) return;
    warned = true;
    logger.warn?.('[converter] session tables are unavailable — using in-memory sessions', {
      errorMessage: error?.message || 'no database client'
    });
  }

  function sweep() {
    const now = Date.now();
    for (const [id, entry] of memory) {
      if (entry.expiresAt <= now) memory.delete(id);
    }
    while (memory.size > MEMORY_MAX_SESSIONS) {
      const oldest = memory.keys().next().value;
      memory.delete(oldest);
    }
  }

  async function createSession({
    userId,
    status = 'processing',
    draft = {},
    documentCount = 0,
    parserVersion = '',
    source = 'browser_ocr',
    slotKeys = [],
    clientDocumentIds = []
  }) {
    const now = new Date().toISOString();
    let dbWarning = '';
    if (!usingMemory && client) {
      const base = {
        user_id: userId,
        status,
        draft,
        document_count: documentCount,
        parser_version: parserVersion,
        approved: {},
        created_at: now,
        updated_at: now
      };
      const traced = {
        ...base,
        source,
        slot_keys: slotKeys,
        client_document_ids: clientDocumentIds
      };
      let { data, error } = await client
        .from('document_import_sessions')
        .insert(traced)
        .select('*')
        .single();
      if (error && isMissingColumn(error)) {
        ({ data, error } = await client.from('document_import_sessions').insert(base).select('*').single());
        if (!error) logger.warn?.('[converter] slot/document columns missing — session saved without them');
      }
      if (!error) return { session: data, storage: 'database' };
      if (isMissingTable(error)) {
        noteFallback(error);
      } else {
        // A schema mismatch, a constraint or a permission problem must not cost
        // the customer their scan: keep the review in memory and say why.
        dbWarning = describeDbError(error);
        logger.error?.('[converter] session insert failed — review kept in memory', {
          code: error.code,
          message: error.message,
          details: error.details,
          hint: error.hint
        });
      }
    }

    sweep();
    const session = {
      id: crypto.randomUUID(),
      user_id: userId,
      status,
      draft,
      approved: {},
      document_count: documentCount,
      parser_version: parserVersion,
      source,
      slot_keys: slotKeys,
      applied_keys: [],
      client_document_ids: clientDocumentIds,
      created_at: now,
      updated_at: now,
      confirmed_at: null
    };
    memory.set(session.id, { session, expiresAt: Date.now() + MEMORY_TTL_MS });
    return { session, storage: 'memory', ...(dbWarning ? { warning: dbWarning } : {}) };
  }

  async function addExtractions({ sessionId, userId, files = [] }) {
    if (usingMemory || !client) return { inserted: 0, storage: 'memory' };
    const baseRows = files.map((file) => ({
      session_id: sessionId,
      user_id: userId,
      file_name: String(file.filename || '').slice(0, 200),
      mime_type: String(file.mimeType || '').slice(0, 100),
      file_size: Number(file.size) || 0,
      checksum: String(file.checksum || '').slice(0, 80),
      doc_type: String(file.documentType || 'other').slice(0, 40),
      engine: String(file.engine || '').slice(0, 20),
      status: 'processed',
      extracted_text: String(file.text || '').slice(0, 20000),
      extracted_data: file.fields || {}
    }));
    const tracedRows = baseRows.map((row, index) => ({
      ...row,
      slot_key: files[index].slotKey || null,
      client_document_id: files[index].documentId || null,
      character_count: String(files[index].text || '').length,
      confidence:
        files[index].confidence === null || files[index].confidence === undefined
          ? null
          : Number(files[index].confidence),
      source: 'browser_ocr'
    }));
    if (baseRows.length === 0) return { inserted: 0, storage: 'database' };

    let { error } = await client.from('document_extractions').insert(tracedRows);
    if (error && isMissingColumn(error)) {
      ({ error } = await client.from('document_extractions').insert(baseRows));
      if (!error) logger.warn?.('[converter] slot/document columns missing — extractions saved without them');
    }
    if (!error) return { inserted: baseRows.length, storage: 'database' };
    if (isMissingTable(error)) {
      noteFallback(error);
      return { inserted: 0, storage: 'memory' };
    }
    const warning = describeDbError(error);
    logger.error?.('[converter] extraction insert failed — text not stored', {
      code: error.code,
      message: error.message,
      details: error.details,
      hint: error.hint
    });
    return { inserted: 0, storage: 'database', warning };
  }

  async function getSession(id, userId) {
    if (!usingMemory && client) {
      const { data, error } = await client.from('document_import_sessions').select('*').eq('id', id).limit(1);
      if (error) {
        if (!isMissingTable(error)) throw new Error(error.message);
        noteFallback(error);
      } else {
        const row = Array.isArray(data) ? data[0] : data;
        if (!row) return { session: null, storage: 'database' };
        // Ownership is enforced here, not in the query, so a wrong id and a
        // wrong owner look identical from the outside.
        if (String(row.user_id) !== String(userId)) return { session: null, storage: 'database' };
        return { session: row, storage: 'database' };
      }
    }

    sweep();
    const entry = memory.get(String(id));
    if (!entry || String(entry.session.user_id) !== String(userId)) return { session: null, storage: 'memory' };
    return { session: entry.session, storage: 'memory' };
  }

  async function updateSession(id, userId, patch) {
    if (!usingMemory && client) {
      const stamp = () => new Date().toISOString();
      let { data, error } = await client
        .from('document_import_sessions')
        .update({ ...patch, updated_at: stamp() })
        .eq('id', id)
        .eq('user_id', userId)
        .select('*');
      if (error && isMissingColumn(error)) {
        // Keep the older columns working on a database without the new ones.
        const { applied_keys, slot_keys, client_document_ids, source, ...safe } = patch;
        void applied_keys;
        void slot_keys;
        void client_document_ids;
        void source;
        ({ data, error } = await client
          .from('document_import_sessions')
          .update({ ...safe, updated_at: stamp() })
          .eq('id', id)
          .eq('user_id', userId)
          .select('*'));
        if (!error) logger.warn?.('[converter] slot/document columns missing — update saved without them');
      }
      if (!error) {
        const row = Array.isArray(data) ? data[0] : data;
        return { session: row || null, storage: 'database' };
      }
      if (!isMissingTable(error)) {
        const failure = new Error(error.message);
        failure.diagnostic = 'sessions-update ' + describeDbError(error);
        logger.error?.('[converter] session update failed', {
          code: error.code,
          message: error.message,
          details: error.details,
          hint: error.hint
        });
        throw failure;
      }
      noteFallback(error);
    }

    const entry = memory.get(String(id));
    if (!entry || String(entry.session.user_id) !== String(userId)) return { session: null, storage: 'memory' };
    Object.assign(entry.session, patch, { updated_at: new Date().toISOString() });
    return { session: entry.session, storage: 'memory' };
  }

  return {
    createSession,
    addExtractions,
    getSession,
    updateSession,
    get storage() {
      return usingMemory ? 'memory' : 'database';
    }
  };
}

module.exports = { createConverterStore, isMissingTable, isMissingColumn, describeDbError };
