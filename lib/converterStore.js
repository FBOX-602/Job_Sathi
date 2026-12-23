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

  async function createSession({ userId, status = 'processing', draft = {}, documentCount = 0, parserVersion = '' }) {
    const now = new Date().toISOString();
    if (!usingMemory && client) {
      const { data, error } = await client
        .from('document_import_sessions')
        .insert({
          user_id: userId,
          status,
          draft,
          document_count: documentCount,
          parser_version: parserVersion,
          approved: {},
          created_at: now,
          updated_at: now
        })
        .select('*')
        .single();
      if (!error) return { session: data, storage: 'database' };
      if (!isMissingTable(error)) throw new Error(error.message);
      noteFallback(error);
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
      created_at: now,
      updated_at: now,
      confirmed_at: null
    };
    memory.set(session.id, { session, expiresAt: Date.now() + MEMORY_TTL_MS });
    return { session, storage: 'memory' };
  }

  async function addExtractions({ sessionId, userId, files = [] }) {
    if (usingMemory || !client) return { inserted: 0, storage: 'memory' };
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
      extracted_data: file.fields || {}
    }));
    if (rows.length === 0) return { inserted: 0, storage: 'database' };

    const { error } = await client.from('document_extractions').insert(rows);
    if (!error) return { inserted: rows.length, storage: 'database' };
    if (!isMissingTable(error)) throw new Error(error.message);
    noteFallback(error);
    return { inserted: 0, storage: 'memory' };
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
      const { data, error } = await client
        .from('document_import_sessions')
        .update({ ...patch, updated_at: new Date().toISOString() })
        .eq('id', id)
        .eq('user_id', userId)
        .select('*');
      if (!error) {
        const row = Array.isArray(data) ? data[0] : data;
        return { session: row || null, storage: 'database' };
      }
      if (!isMissingTable(error)) throw new Error(error.message);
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

module.exports = { createConverterStore, isMissingTable };
