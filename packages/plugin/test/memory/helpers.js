/**
 * Test doubles for the platform contracts the memory subsystem depends on.
 *
 * Source: written for Troth's test suite. No third-party code adapted.
 *
 * The fake storage-domain facility mirrors the behaviour the real one is documented to have
 * (verified against @deepseek-ai/dsh-storage-domain): single-open per domain name, `UNIT_NAME_RE`
 * on domain and table names, synchronous reads from validated memory, awaited writes, and — the
 * part that matters most here — validation of every stored record at OPEN time, not at write
 * time. Tests therefore exercise the same durable boundary the platform applies.
 */

import { register } from '../../src/memory/index.js';

/** The platform's name rule, copied from @deepseek-ai/dsh-storage (`UNIT_NAME_RE`). */
export const UNIT_NAME_RE = /^[a-z][a-z0-9_]*$/;

/** A KvTable over a validated live map plus the raw medium a later open re-validates. */
function fakeTable(live, raw) {
  return {
    get: key => live.get(key),
    entries: () => live.entries(),
    keys: () => live.keys(),
    get size() {
      return live.size;
    },
    async put(key, value) {
      live.set(key, value);
      raw.set(key, value);
    },
    async delete(key) {
      const existed = live.delete(key);
      raw.delete(key);
      return existed;
    },
    async deleteMany(keys) {
      let removed = 0;
      for (const key of keys) {
        if (live.delete(key)) removed += 1;
        raw.delete(key);
      }
      return removed;
    },
    async update(key, transform) {
      const current = live.get(key);
      if (current === undefined) {
        const error = new Error(`missing-key: ${key}`);
        error.code = 'missing-key';
        throw error;
      }
      const next = transform(current);
      live.set(key, next);
      raw.set(key, next);
      return next;
    },
  };
}

/** A storageDomain facility over in-process media that survive close/reopen. */
export function createFakeFacility() {
  const media = new Map();
  const openNames = new Set();

  return {
    media,

    async open(spec) {
      if (!UNIT_NAME_RE.test(spec.name)) throw new Error(`domain name '${spec.name}' must match ${UNIT_NAME_RE}`);
      for (const table of Object.keys(spec.tables)) {
        if (!UNIT_NAME_RE.test(table)) throw new Error(`table name '${table}' must match ${UNIT_NAME_RE}`);
      }
      if (openNames.has(spec.name)) {
        const error = new Error(`domain '${spec.name}' is already open`);
        error.code = 'already-open';
        throw error;
      }
      openNames.add(spec.name);

      const medium = media.get(spec.name) ?? { tables: {} };
      media.set(spec.name, medium);
      const tables = new Map();
      try {
        for (const [name, tableSpec] of Object.entries(spec.tables)) {
          const raw = medium.tables[name] ?? new Map();
          medium.tables[name] = raw;
          const live = new Map();
          for (const [key, value] of raw) {
            try {
              live.set(key, tableSpec.valueSchema.parse(value));
            } catch (cause) {
              const error = new Error(`domain '${spec.name}': record '${key}' in table '${name}' does not match its schema`);
              error.code = 'invalid-record';
              error.cause = cause;
              throw error;
            }
          }
          tables.set(name, fakeTable(live, raw));
        }
      } catch (error) {
        openNames.delete(spec.name);
        throw error;
      }

      return {
        name: spec.name,
        table(name) {
          const table = tables.get(name);
          if (table === undefined) throw new Error(`domain '${spec.name}' has no table '${name}'`);
          return table;
        },
        async close() {
          openNames.delete(spec.name);
        },
      };
    },
  };
}

/**
 * A plugin context with the pieces memory touches: `get`, `provide`, and a logger.
 *
 * @param {{ storageDomain?: boolean }} options - `false` removes the service to exercise the
 * degradation path.
 */
export function createFakeContext({ storageDomain = true } = {}) {
  const facility = createFakeFacility();
  const provided = new Map();
  const logs = [];
  const record = level => (...args) => logs.push([level, ...args]);

  const ctx = {
    get: name => {
      if (name === 'storageDomain') return storageDomain ? facility : undefined;
      return provided.get(name);
    },
    provide: (name, value) => {
      provided.set(name, value);
      return () => provided.delete(name);
    },
    logger: { info: record('info'), warn: record('warn'), error: record('error') },
  };

  return { ctx, facility, provided, logs };
}

/**
 * A person acting for themselves. `personalOwner` is what grants access to their own memory;
 * overriding it models an agent or delegate acting on that person's behalf.
 */
export function person(id, { orgId, clearance = 'internal', trust = 'managed', personalOwner = id } = {}) {
  return { id, role: 'person', trust, orgId, clearance, personalOwner };
}

/** An administrator of an org. Deliberately carries no `personalOwner`: admins never read personal memory. */
export function admin(id, { orgId, clearance = 'secret', trust = 'managed' } = {}) {
  return { id, role: 'admin', trust, orgId, clearance };
}

/** A clock that advances one step per call, so ordering in tests is explicit. */
export function steppingClock(start = 1_700_000_000_000, step = 1_000) {
  let current = start - step;
  return () => {
    current += step;
    return current;
  };
}

/** Ids that read well in assertions. */
export function sequentialIds() {
  const counters = {};
  return prefix => {
    counters[prefix] = (counters[prefix] ?? 0) + 1;
    return `${prefix}_${counters[prefix]}`;
  };
}

/**
 * Mount memory the way the plugin does and hand back the facility plus its disposer.
 *
 * @returns {Promise<{ memory: object, dispose: () => Promise<void>, ctx: object,
 * facility: object, logs: Array }>}
 */
export async function mountMemory({ storageDomain = true, config = {} } = {}) {
  const { ctx, facility, provided, logs } = createFakeContext({ storageDomain });
  const dispose = await register(ctx, config);
  return { memory: provided.get('trothMemory'), dispose, ctx, facility, logs };
}
