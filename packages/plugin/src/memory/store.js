/**
 * Structured metadata store for memory: the platform `storageDomain`, or an in-memory
 * degradation when the platform does not provide one.
 *
 * Source: written for Troth. No third-party code adapted. The spec shape was read from the
 * running platform (`cordis_inspect` on `storageDomain`) and from
 * @deepseek-ai/dsh-storage-domain/src/{spec,domain,index}.ts.
 *
 * Why the domain owns the records and SQLite owns only a derived index: the domain validates
 * every record at the durable boundary, versions the format, and emits change events; a KV table
 * simply cannot search. Keeping the body here means the index can be thrown away and rebuilt.
 *
 * Why writes are validated here as well: the platform validates records when it LOADS them, not
 * when they are written ("validation happens at the durable read boundary"). An unvalidated
 * write would therefore poison the next `open` and take the whole subsystem down. Every put goes
 * through the same schema the platform will apply on the way back in.
 */

import { optional } from '../config.js';
import { memoryRecordSchema, pendingRecordSchema } from './schema.js';

/**
 * Domain name and table names must match the platform's `UNIT_NAME_RE`
 * (`/^[a-z][a-z0-9_]*$/` — no hyphens), so they are spelled with underscores.
 */
export const MEMORY_DOMAIN_NAME = 'troth_memory';
export const MEMORY_TABLES = Object.freeze({ memories: 'memories', pending: 'pending' });

/**
 * The domain declaration handed to `storageDomain.open`.
 *
 * `per-record` is the default because memory grows one record at a time: the `single` layout
 * rewrites the whole unit document on every write, which is untenable at the scale the retrieval
 * budget assumes.
 *
 * `invalidRecords` is deliberately NOT set. That policy is for disposable derived data; memory
 * is authoritative, so a record that fails its schema must fail the open loudly instead of being
 * quietly moved aside and forgotten.
 *
 * @param {{ layout?: 'single' | 'per-record' }} options
 */
export function memoryDomainSpec({ layout = 'per-record' } = {}) {
  return {
    name: MEMORY_DOMAIN_NAME,
    version: 1,
    ...(layout === undefined ? {} : { layout }),
    tables: {
      [MEMORY_TABLES.memories]: { valueSchema: memoryRecordSchema },
      [MEMORY_TABLES.pending]: { valueSchema: pendingRecordSchema },
    },
  };
}

/** Wrap a platform table so every write is validated against the schema the platform will re-apply. */
function validating(table, valueSchema) {
  return {
    get: key => table.get(key),
    entries: () => table.entries(),
    keys: () => table.keys(),
    get size() {
      return table.size;
    },
    async put(key, value) {
      valueSchema.parse(value);
      return table.put(key, value);
    },
    delete: key => table.delete(key),
    deleteMany: keys => table.deleteMany(keys),
    async update(key, transform) {
      return table.update(key, current => {
        const next = transform(current);
        valueSchema.parse(next);
        return next;
      });
    },
  };
}

/** A KV table that lives only in this process. Used for tests and as the degradation path. */
export function memoryTable() {
  const records = new Map();
  return {
    get: key => records.get(key),
    entries: () => records.entries(),
    keys: () => records.keys(),
    get size() {
      return records.size;
    },
    async put(key, value) {
      records.set(key, value);
    },
    async delete(key) {
      return records.delete(key);
    },
    async deleteMany(keys) {
      let removed = 0;
      for (const key of keys) if (records.delete(key)) removed += 1;
      return removed;
    },
    async update(key, transform) {
      const current = records.get(key);
      if (current === undefined) throw new Error(`missing-key: ${key}`);
      const next = transform(current);
      records.set(key, next);
      return next;
    },
  };
}

/**
 * Open the memory store.
 *
 * When `storageDomain` is absent the store degrades to memory. That is a real loss of
 * durability, so it is logged and surfaced in `kind` — a degraded product must be able to say
 * so. A failure to OPEN the domain is not degraded: it means the durable data cannot be read
 * (corrupt record, name already open, backend missing), and quietly starting empty would
 * overwrite it on the next write.
 *
 * The caller owns the returned handle and must call `close()`.
 *
 * @param {object} ctx - Plugin context.
 * @param {{ layout?: 'single' | 'per-record', log?: { warn: Function } }} options
 * @returns {Promise<{ kind: 'storageDomain' | 'memory', memories: object, pending: object,
 * close: () => Promise<void> }>}
 */
export async function openMemoryStore(ctx, { layout, log = {} } = {}) {
  const facility = optional(ctx, 'storageDomain');
  if (facility === undefined || facility === null) {
    log.warn?.('memory store: storageDomain is unavailable; memory will not survive a restart');
    return {
      kind: 'memory',
      memories: validating(memoryTable(), memoryRecordSchema),
      pending: validating(memoryTable(), pendingRecordSchema),
      async close() {},
    };
  }

  const domain = await facility.open(memoryDomainSpec({ layout }));
  return {
    kind: 'storageDomain',
    memories: validating(domain.table(MEMORY_TABLES.memories), memoryRecordSchema),
    pending: validating(domain.table(MEMORY_TABLES.pending), pendingRecordSchema),
    async close() {
      await domain.close();
    },
  };
}
