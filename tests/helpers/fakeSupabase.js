'use strict';

/**
 * Small in-memory stand-in for the Supabase JS client.
 *
 * It implements just enough of the PostgREST query builder for the app's
 * routes (select/insert/update/delete with eq/neq/in/gte/ilike/or/order/limit),
 * plus auth.getUser and rpc. Used only by the automated tests.
 */

const crypto = require('crypto');

function uuid() {
  return crypto.randomUUID();
}

function matches(row, filters) {
  return filters.every((filter) => {
    const value = row[filter.column];
    switch (filter.op) {
      case 'eq':
        return value === filter.value;
      case 'neq':
        return value !== filter.value;
      case 'in':
        return Array.isArray(filter.value) && filter.value.includes(value);
      case 'gte':
        return value >= filter.value;
      case 'lte':
        return value <= filter.value;
      case 'ilike':
        return String(value ?? '').toLowerCase() === String(filter.value ?? '').toLowerCase();
      case 'or':
        return true; // simplified: OR filters are treated as no-ops in tests
      default:
        return true;
    }
  });
}

class QueryBuilder {
  constructor(store, table, state = {}) {
    this.store = store;
    this.table = table;
    this.state = {
      filters: [],
      orders: [],
      limitValue: null,
      action: 'select',
      payload: null,
      countMode: null,
      ...state
    };
  }

  clone(patch) {
    return new QueryBuilder(this.store, this.table, { ...this.state, ...patch });
  }

  select(_columns, opts = {}) {
    const next = this.clone();
    if (opts && opts.count) next.state.countMode = opts.count;
    if (opts && opts.head) next.state.head = true;
    return next;
  }

  insert(payload) {
    return this.clone({ action: 'insert', payload });
  }

  upsert(payload) {
    return this.clone({ action: 'upsert', payload });
  }

  update(payload) {
    return this.clone({ action: 'update', payload });
  }

  delete() {
    return this.clone({ action: 'delete' });
  }

  eq(column, value) {
    return this.clone({ filters: [...this.state.filters, { op: 'eq', column, value }] });
  }

  neq(column, value) {
    return this.clone({ filters: [...this.state.filters, { op: 'neq', column, value }] });
  }

  in(column, value) {
    return this.clone({ filters: [...this.state.filters, { op: 'in', column, value }] });
  }

  gte(column, value) {
    return this.clone({ filters: [...this.state.filters, { op: 'gte', column, value }] });
  }

  lte(column, value) {
    return this.clone({ filters: [...this.state.filters, { op: 'lte', column, value }] });
  }

  ilike(column, value) {
    return this.clone({ filters: [...this.state.filters, { op: 'ilike', column, value }] });
  }

  or(_expression) {
    return this;
  }

  order(column, opts = {}) {
    return this.clone({ orders: [...this.state.orders, { column, ascending: opts.ascending !== false }] });
  }

  limit(value) {
    return this.clone({ limitValue: value });
  }

  rows() {
    const table = this.store.tables[this.table] || (this.store.tables[this.table] = []);
    return table.filter((row) => matches(row, this.state.filters));
  }

  applyOrdering(rows) {
    if (this.state.orders.length === 0) return rows;
    const sorted = [...rows];
    for (const { column, ascending } of [...this.state.orders].reverse()) {
      sorted.sort((a, b) => {
        const av = a[column];
        const bv = b[column];
        if (av === bv) return 0;
        if (av === null || av === undefined) return 1;
        if (bv === null || bv === undefined) return -1;
        return (av > bv ? 1 : -1) * (ascending ? 1 : -1);
      });
    }
    return sorted;
  }

  finalize(rows) {
    const limited = this.state.limitValue ? rows.slice(0, this.state.limitValue) : rows;
    if (this.state.head) return limited;
    return limited;
  }

  exec() {
    const action = this.state.action;
    this.store.calls.push({ table: this.table, action, filters: this.state.filters });

    if (action === 'insert') {
      const table = this.store.tables[this.table] || (this.store.tables[this.table] = []);
      const incoming = Array.isArray(this.state.payload) ? this.state.payload : [this.state.payload];
      const inserted = [];

      for (const raw of incoming) {
        const defaults = COLUMN_DEFAULTS[this.table] || {};
        const row = { ...defaults, id: raw.id || uuid(), created_at: raw.created_at || new Date().toISOString(), ...raw };
        const uniqueConstraint = this.store.uniqueConstraints[this.table];
        if (uniqueConstraint) {
          const duplicate = table.some((existing) =>
            uniqueConstraint.every((col) => existing[col] !== undefined && existing[col] === row[col])
          );
          if (duplicate) {
            return {
              data: null,
              error: {
                code: '23505',
                message: `duplicate key value violates unique constraint "${this.table}_${uniqueConstraint.join('_')}_key"`,
                details: uniqueConstraint.join(', ')
              }
            };
          }
        }
        table.push(row);
        inserted.push(row);
      }
      return { data: Array.isArray(this.state.payload) ? inserted : inserted[0], error: null };
    }

    if (action === 'update') {
      const rows = this.rows();
      rows.forEach((row) => Object.assign(row, this.state.payload));
      return { data: rows, error: null };
    }

    if (action === 'delete') {
      const table = this.store.tables[this.table] || [];
      const targets = new Set(this.rows());
      this.store.tables[this.table] = table.filter((row) => !targets.has(row));
      return { data: [...targets], error: null };
    }

    const rows = this.applyOrdering(this.rows());
    return { data: this.finalize(rows), error: null, count: rows.length };
  }

  async maybeSingle() {
    const { data, error } = this.exec();
    if (error) return { data: null, error };
    const rows = Array.isArray(data) ? data : data ? [data] : [];
    if (rows.length > 1) return { data: null, error: { code: 'PGRST116', message: 'Multiple rows returned' } };
    return { data: rows[0] || null, error: null };
  }

  async single() {
    const { data, error } = this.exec();
    if (error) return { data: null, error };
    const rows = Array.isArray(data) ? data : data ? [data] : [];
    if (rows.length !== 1) {
      return { data: rows[0] || null, error: rows.length === 0 ? { code: 'PGRST116', message: 'No rows' } : { code: 'PGRST116', message: 'Multiple rows' } };
    }
    return { data: rows[0], error: null };
  }

  then(resolve, reject) {
    try {
      const { data, count, error } = this.exec();
      resolve({ data, error, count: this.state.countMode ? count : undefined });
    } catch (err) {
      reject(err);
    }
  }
}

const COLUMN_DEFAULTS = {
  payment_orders: { payment_status: 'Pending', work_status: 'Pending', admin_notes: '', items: [] },
  notifications: { is_read: false },
  job_applications: { status: 'Order Received' },
  service_reviews: { is_approved: false },
  admin_activity_logs: { details: {} },
  google_sheets_sync_logs: { details: {} }
};

function createFakeSupabase({ tables = {}, users = {}, rpcHandlers = {} } = {}) {
  const store = {
    tables: JSON.parse(JSON.stringify(tables)),
    calls: [],
    uniqueConstraints: {
      payment_orders: ['order_id'],
      job_applications: ['app_code']
    }
  };

  const client = {
    __store: store,
    from(table) {
      return new QueryBuilder(store, table);
    },
    async rpc(name, args) {
      const handler = rpcHandlers[name];
      if (handler) return handler(args, store);
      return { data: null, error: { message: `function public.${name} does not exist`, code: 'PGRST202' } };
    },
    auth: {
      async getUser(token) {
        const user = users[token];
        if (!user) return { data: { user: null }, error: { message: 'invalid token' } };
        return { data: { user }, error: null };
      },
      admin: {
        async deleteUser(userId) {
          store.calls.push({ table: 'auth.users', action: 'delete', filters: [{ column: 'id', value: userId }] });
          return { data: {}, error: null };
        }
      }
    }
  };

  return client;
}

function createFakeDrive({ configured = true, uploadId = 'drive-file-1' } = {}) {
  return {
    calls: [],
    isDriveConfigured: () => configured,
    async ensureClientFolders() {
      return { rootFolderId: 'root', photoFolderId: 'photo', docsFolderId: 'docs' };
    },
    async uploadBufferToDrive({ fileName }) {
      this.calls.push({ op: 'upload', fileName });
      return { id: uploadId, name: fileName, size: 100 };
    },
    async replaceDriveFile({ fileId }) {
      return { id: fileId, size: 120 };
    },
    async getDriveFileStream() {
      const { Readable } = require('stream');
      return { stream: Readable.from(Buffer.from('%PDF-1.4 test')) };
    },
    async deleteDriveFile() {
      return true;
    }
  };
}

module.exports = { createFakeSupabase, createFakeDrive };
