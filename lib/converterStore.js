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
 * PostgREST tells us exactly which column it could not find ("Could not find
 * the 'approved' column of 'document_import_sessions' in the schema cache").
 * The live project has an older copy of the tables than this code, so instead of
 * guessing a fixed legacy shape we drop the named column and try again — the row
 * lands with whatever columns that database really has.
 */
function unknownColumn(error) {
  if (!error) return '';
  const message = String(error.message || '');
  if (error.code !== 'PGRST204' && error.code !== '42703' && !/column|schema cache/i.test(message)) return '';
  const named = /'([a-zA-Z0-9_]+)'\s*(?:column|of)|column "([a-zA-Z0-9_]+)"/.exec(message);
  return named ? named[1] || named[2] || '' : '';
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
  const column = unknownColumn(error);
  const fingerprint = [code, constraint, column && !constraint ? column : ''].filter(Boolean).join(' ');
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
      const row = {
        user_id: userId,
        status,
        draft,
        document_count: documentCount,
        parser_version: parserVersion,
        approved: {},
        created_at: now,
        updated_at: now,
        source,
        slot_keys: slotKeys,
        client_document_ids: clientDocumentIds
      };

      const columns = { ...row };
      const dropped = [];
      let lastError = null;
      for (let attempt = 0; attempt < 10; attempt += 1) {
        const { data, error } = await client
          .from('document_import_sessions')
          .insert(columns)
          .select('*')
          .single();
        if (!error) {
          if (dropped.length) {
            logger.warn?.('[converter] session saved without columns this database lacks', { dropped });
          }
          return { session: data, storage: 'database' };
        }
        lastError = error;
        const column = unknownColumn(error);
        if (!column || !(column in columns)) break;
        delete columns[column];
        dropped.push(column);
      }

      if (isMissingTable(lastError)) {
        noteFallback(lastError);
      } else {
        // A schema mismatch, a constraint or a permission problem must not cost
        // the customer their scan: keep the review in memory and say why.
        dbWarning = describeDbError(lastError);
        logger.error?.('[converter] session insert failed — review kept in memory', {
          code: lastError?.code,
          message: lastError?.message,
          details: lastError?.details,
          hint: lastError?.hint,
          dropped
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
    if (files.length === 0) return { inserted: 0, storage: 'database' };

    const rows = files.map((file) => ({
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
      extracted_data: file.fields || {},
      slot_key: file.slotKey || null,
      client_document_id: file.documentId || null,
      character_count: String(file.text || '').length,
      confidence:
        file.confidence === null || file.confidence === undefined ? null : Number(file.confidence),
      source: 'browser_ocr'
    }));

    let payload = rows;
    const dropped = new Set();
    let lastError = null;
    for (let attempt = 0; attempt < 10; attempt += 1) {
      const { error } = await client.from('document_extractions').insert(payload);
      if (!error) {
        if (dropped.size) {
          logger.warn?.('[converter] extractions saved without columns this database lacks', {
            dropped: [...dropped]
          });
        }
        return { inserted: payload.length, storage: 'database' };
      }
      lastError = error;
      const column = unknownColumn(error);
      if (!column || !payload.length || !(column in payload[0])) break;
      dropped.add(column);
      payload = payload.map((row) => {
        const copy = { ...row };
        delete copy[column];
        return copy;
      });
    }

    if (isMissingTable(lastError)) {
      noteFallback(lastError);
      return { inserted: 0, storage: 'memory' };
    }
    const warning = describeDbError(lastError);
    logger.error?.('[converter] extraction insert failed — text not stored', {
      code: lastError?.code,
      message: lastError?.message,
      details: lastError?.details,
      hint: lastError?.hint,
      dropped: [...dropped]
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
      let columns = { ...patch, updated_at: stamp() };
      let data = null;
      let error = null;
      for (let attempt = 0; attempt < 10; attempt += 1) {
        ({ data, error } = await client
          .from('document_import_sessions')
          .update(columns)
          .eq('id', id)
          .eq('user_id', userId)
          .select('*'));
        if (!error) break;
        const column = unknownColumn(error);
        if (!column || !(column in columns)) break;
        const { [column]: _dropped, ...rest } = columns;
        columns = rest;
        logger.warn?.('[converter] session update skipped a column this database lacks', { column });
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
