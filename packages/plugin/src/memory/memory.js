/**
 * The memory facility: write, read, search, edit, invalidate, and the approval queue.
 *
 * Source: written for Troth. No third-party code adapted. Rules follow docs/ARCHITECTURE.md §2
 * and docs/REQUIREMENTS.md F3/F12; the shared helpers come from ../config.js.
 *
 * Why the shape of this API: every read takes a viewer. There is no "read everything" entry
 * point, because a memory store that can be read without an identity is a memory store whose
 * isolation is a convention. Every mutation goes through one queue, because a superseded record
 * and its successor must not be visible in the wrong order.
 */

import { randomUUID } from 'node:crypto';
import {
  CLASSIFICATIONS,
  OWNERSHIP,
  MemoryPolicyError,
  canApprove,
  canRead,
  canSeePending,
  decideWrite,
  requireViewer,
  resolveOwner,
} from './policy.js';
import { buildQuery } from './tokenize.js';
import { DEFAULT_RANK_WINDOW, IndexUnavailableError } from './search.js';

/** The record does not exist, is not visible to this viewer, or is no longer active. */
export class MemoryNotFoundError extends Error {
  constructor(id, kind = 'memory') {
    super(`${kind} '${id}' is not available`);
    this.name = 'MemoryNotFoundError';
    this.code = 'not-found';
  }
}

/** A request that cannot be applied as asked — the caller must change something. */
export class MemoryConflictError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'MemoryConflictError';
    this.code = code;
  }
}

/** Malformed input from the caller. */
export class MemoryInputError extends Error {
  constructor(message) {
    super(message);
    this.name = 'MemoryInputError';
    this.code = 'invalid-input';
  }
}

const PATCHABLE = new Set(['content', 'classification', 'type', 'scope', 'agent', 'source_ref', 'origin']);

function requireString(value, field) {
  if (typeof value !== 'string' || value === '') {
    throw new MemoryInputError(`${field} must be a non-empty string`);
  }
  return value;
}

function nullableString(value, field) {
  if (value === null) return null;
  return requireString(value, field);
}

/**
 * Provenance of a revision. The session id is what lets the lifecycle subsystem decide whether an
 * entry the log never recorded belongs to the session it is reconciling.
 */
function normalizeOrigin(origin) {
  if (origin === undefined || origin === null) return { sessionId: null };
  if (typeof origin !== 'object' || Array.isArray(origin)) {
    throw new MemoryInputError('origin must be an object');
  }
  const { sessionId = null } = origin;
  if (sessionId !== null && (typeof sessionId !== 'string' || sessionId === '')) {
    throw new MemoryInputError('origin.sessionId must be a non-empty string or null');
  }
  return { sessionId };
}

const defaultId = prefix => `${prefix}_${randomUUID()}`;

/**
 * Build the memory facility over an opened store and index.
 *
 * @param {object} options
 * @param {{ kind: string, memories: object, pending: object }} options.store
 * @param {object} options.index - From createSearchIndex / unavailableIndex.
 * @param {{ warn?: Function, error?: Function }} [options.log]
 * @param {() => number} [options.now] - Injectable clock; tests freeze it.
 * @param {(prefix: string) => string} [options.newId] - Injectable id factory.
 * @param {{ defaultClassification?: string, rankWindow?: number }} [options.config]
 */
export function createMemory({ store, index, log = {}, now = () => Date.now(), newId = defaultId, config = {} }) {
  const defaultClassification = config.defaultClassification ?? 'internal';
  const defaultRankWindow = config.rankWindow ?? DEFAULT_RANK_WINDOW;
  const diagnostics = {
    indexed: 0,
    indexFailures: 0,
    indexRebuilds: 0,
    /** Rows the SQL returned that the policy then refused — must stay 0; a non-zero value is a defect. */
    droppedAfterRecheck: 0,
    /** Rows that changed between the statement and hydration — ordinary under concurrent writes. */
    staleAfterQuery: 0,
  };
  let indexDirty = false;
  let disposed = false;

  // One write chain. A supersede writes the successor and invalidates the predecessor; if two of
  // them interleaved, a search could see the old record as active after the new one landed.
  let tail = Promise.resolve();
  const enqueue = job => {
    const run = tail.then(job);
    tail = run.then(() => undefined, () => undefined);
    return run;
  };

  const indexRecord = record => {
    try {
      index.upsert(record);
      diagnostics.indexed += 1;
    } catch (error) {
      // The store already accepted the record; the index is derived, so the honest response is
      // to flag it for a rebuild rather than to pretend the write failed.
      diagnostics.indexFailures += 1;
      indexDirty = true;
      log.error?.(`memory index: could not index ${record.id}: ${error?.message ?? error}`);
    }
  };

  const rebuildIndex = () => {
    index.rebuild([...store.memories.entries()].map(([, record]) => record));
    diagnostics.indexRebuilds += 1;
    indexDirty = false;
  };

  const ensureIndexFresh = () => {
    if (indexDirty) rebuildIndex();
  };

  const persist = async record => {
    await store.memories.put(record.id, record);
    indexRecord(record);
  };

  const invalidate = async (id, at, supersededBy) => {
    const next = await store.memories.update(id, current => ({
      ...current,
      valid_to: at,
      superseded_by: supersededBy ?? null,
    }));
    indexRecord(next);
    return next;
  };

  const queue = async (record, kind, targetId, viewer, reason) => {
    const pending = {
      id: newId('pend'),
      kind,
      target_id: targetId,
      record,
      requested_by: viewer.id,
      trust: viewer.trust,
      requested_at: now(),
      status: 'pending',
      decided_by: null,
      decided_at: null,
    };
    await store.pending.put(pending.id, pending);
    return { status: 'pending', record: null, pending, superseded: null, reason };
  };

  const buildRecord = (input, viewer, at) => {
    if (input === null || typeof input !== 'object') {
      throw new MemoryInputError('write input must be an object');
    }
    const {
      ownership,
      content,
      classification = defaultClassification,
      type = 'note',
      scope = 'default',
      agent = null,
      source_ref = null,
      origin,
      owner,
    } = input;
    if (typeof content !== 'string' || content.trim() === '') {
      throw new MemoryInputError('content must be a non-empty string');
    }
    if (!CLASSIFICATIONS.includes(classification)) {
      throw new MemoryInputError(`classification must be one of ${CLASSIFICATIONS.join(', ')}`);
    }
    const resolvedOwner = resolveOwner(ownership, viewer);
    if (owner !== undefined && owner !== resolvedOwner) {
      throw new MemoryPolicyError('owner-mismatch', `owner must be '${resolvedOwner}' for this viewer`);
    }
    return {
      id: newId('mem'),
      ownership,
      owner: resolvedOwner,
      agent: nullableString(agent, 'agent'),
      scope: requireString(scope, 'scope'),
      type: requireString(type, 'type'),
      classification,
      content,
      source_ref: nullableString(source_ref, 'source_ref'),
      rev: 1,
      origin: normalizeOrigin(origin),
      valid_from: at,
      valid_to: null,
      created_by: viewer.id,
      approved_by: null,
      superseded_by: null,
    };
  };

  /** Partitions this viewer may query, narrowed by an explicit ownership filter. */
  const partitionsFor = (viewer, ownershipFilter) => {
    const wanted = [];
    if (viewer.personalOwner !== undefined) wanted.push(OWNERSHIP.personal);
    if (viewer.orgId !== undefined) wanted.push(OWNERSHIP.organizational);
    if (ownershipFilter === undefined) return wanted;
    if (!Object.values(OWNERSHIP).includes(ownershipFilter)) {
      throw new MemoryInputError(`ownership filter must be one of ${Object.values(OWNERSHIP).join(', ')}`);
    }
    return wanted.filter(partition => partition === ownershipFilter);
  };

  /**
   * The visibility scope handed to SQL. Personal access is the explicit `personalOwner`; org
   * access is membership plus clearance. Nothing is inferred from the viewer's id.
   */
  const aclFor = (partition, viewer) => (partition === OWNERSHIP.personal
    ? { owner: viewer.personalOwner }
    : { owner: viewer.orgId, clearance: viewer.clearance });

  /**
   * Re-check a row the index returned.
   *
   * The statement already filtered, so there are only two reasons to drop a row here. A record
   * that vanished or was invalidated between the statement and this read is ordinary concurrency
   * and is counted quietly. A record the viewer may not read means the SQL and the policy
   * disagreed — that is a defect, so it is counted separately and logged.
   */
  const hydrate = (row, viewer, includeInvalid) => {
    const record = store.memories.get(row.id);
    if (record === undefined || (!includeInvalid && record.valid_to !== null)) {
      diagnostics.staleAfterQuery += 1;
      return undefined;
    }
    if (!canRead(record, viewer)) {
      diagnostics.droppedAfterRecheck += 1;
      log.error?.(`memory: index returned '${row.id}' which this viewer may not read; dropping it`);
      return undefined;
    }
    return record;
  };

  return {
    /**
     * Write one memory.
     *
     * Ownership and owner are derived from the viewer, never taken from the request: "personal
     * memory belongs to me" must hold without the caller having to be careful.
     *
     * @returns {Promise<{ status: 'active' | 'pending', record: object | null, pending: object | null,
     * superseded: string | null, reason: string }>}
     */
    async write(input, viewer) {
      const v = requireViewer(viewer);
      const record = buildRecord(input, v, now());
      const decision = decideWrite({ trust: v.trust, classification: record.classification });
      if (decision.status === 'pending') {
        return enqueue(() => queue(record, 'create', null, v, decision.reason));
      }
      return enqueue(async () => {
        await persist(record);
        return { status: 'active', record, pending: null, superseded: null, reason: decision.reason };
      });
    },

    /**
     * Read one memory by id.
     *
     * "Absent" and "not yours" are the same answer on purpose: a distinct error for a record the
     * viewer may not read would confirm that it exists.
     */
    read(id, viewer, { includeInvalid = true } = {}) {
      const v = requireViewer(viewer);
      const record = store.memories.get(id);
      if (record === undefined) return undefined;
      if (!canRead(record, v)) return undefined;
      if (!includeInvalid && record.valid_to !== null) return undefined;
      return record;
    },

    /**
     * Search visible memory.
     *
     * Synchronous: the store reads from memory and the index is a synchronous SQLite handle.
     *
     * @returns {{ hits: Array<{ record: object, score: number, partition: string }>,
     * degraded: { index: string | null, scan: boolean } }}
     */
    search(query, viewer, options = {}) {
      const v = requireViewer(viewer);
      const {
        limit = 20,
        includeInvalid = false,
        ownership,
        scope,
        type,
        rankWindow = defaultRankWindow,
      } = options;
      const { match, scan } = buildQuery(query);
      const degraded = { index: index.kind === 'unavailable' ? 'unavailable' : null, scan: scan.length > 0 };
      if (index.kind === 'unavailable') return { hits: [], degraded };
      if (match === null && scan.length === 0) return { hits: [], degraded };
      ensureIndexFresh();

      const rows = [];
      for (const partition of partitionsFor(v, ownership)) {
        for (const row of index.search(partition, {
          acl: aclFor(partition, v),
          match,
          scan,
          includeInvalid,
          scope,
          type,
          rankWindow,
          limit,
        })) {
          rows.push({ id: row.id, score: row.score, partition });
        }
      }
      // bm25 scores are comparable enough across the two partitions to merge on; lower is better.
      rows.sort((a, b) => a.score - b.score);

      const hits = [];
      for (const row of rows) {
        const record = hydrate(row, v, includeInvalid);
        if (record !== undefined) hits.push({ record, score: row.score, partition: row.partition });
      }
      // A scan has no relevance score, so recency is the only honest order across partitions.
      if (match === null) hits.sort((a, b) => b.record.valid_from - a.record.valid_from);
      return { hits: hits.slice(0, limit), degraded };
    },

    /** Browse visible memory, newest first. */
    list(viewer, options = {}) {
      const v = requireViewer(viewer);
      if (index.kind === 'unavailable') {
        // Listing needs the index's SQL filter. Falling back to a scan filtered in JavaScript
        // would be the pattern this subsystem exists to avoid, so it fails loudly instead.
        throw new IndexUnavailableError('memory index is unavailable; read records by id instead');
      }
      const { limit = 50, includeInvalid = false, ownership, scope, type } = options;
      ensureIndexFresh();

      const found = [];
      for (const partition of partitionsFor(v, ownership)) {
        for (const row of index.list(partition, {
          acl: aclFor(partition, v),
          includeInvalid,
          scope,
          type,
          limit,
        })) {
          const record = hydrate(row, v, includeInvalid);
          if (record !== undefined) found.push({ record, partition });
        }
      }
      found.sort((a, b) => b.record.valid_from - a.record.valid_from);
      return found.slice(0, limit);
    },

    /**
     * Edit one memory.
     *
     * An edit is a new record plus an invalidation marker on the old one — never a rewrite. The
     * old text stays readable, which is what makes "what did it remember last month" answerable.
     * Ownership is not editable: moving a memory across the isolation boundary is a new write,
     * not a patch.
     */
    async update(id, patch, viewer) {
      const v = requireViewer(viewer);
      if (patch === null || typeof patch !== 'object') {
        throw new MemoryInputError('patch must be an object');
      }
      for (const key of Object.keys(patch)) {
        if (key === 'ownership' || key === 'owner') {
          throw new MemoryPolicyError(`${key}-immutable`, `${key} is decided at write time and cannot be edited`);
        }
        if (!PATCHABLE.has(key)) throw new MemoryInputError(`unknown field '${key}'`);
      }
      const next = {};
      if ('content' in patch) {
        if (typeof patch.content !== 'string' || patch.content.trim() === '') {
          throw new MemoryInputError('content must be a non-empty string');
        }
        next.content = patch.content;
      }
      if ('classification' in patch) {
        if (!CLASSIFICATIONS.includes(patch.classification)) {
          throw new MemoryInputError(`classification must be one of ${CLASSIFICATIONS.join(', ')}`);
        }
        next.classification = patch.classification;
      }
      if ('type' in patch) next.type = requireString(patch.type, 'type');
      if ('scope' in patch) next.scope = requireString(patch.scope, 'scope');
      if ('agent' in patch) next.agent = nullableString(patch.agent, 'agent');
      if ('source_ref' in patch) next.source_ref = nullableString(patch.source_ref, 'source_ref');
      if ('origin' in patch) next.origin = normalizeOrigin(patch.origin);

      return enqueue(async () => {
        const current = store.memories.get(id);
        if (current === undefined || !canRead(current, v) || current.valid_to !== null) {
          throw new MemoryNotFoundError(id);
        }
        const at = now();
        const record = {
          ...current,
          ...next,
          id: newId('mem'),
          // The revision number is what the session log's reference is compared against, so it
          // must advance on every edit of the same memory.
          rev: (Number.isInteger(current.rev) ? current.rev : 0) + 1,
          valid_from: at,
          valid_to: null,
          created_by: v.id,
          approved_by: null,
          superseded_by: null,
        };
        const decision = decideWrite({ trust: v.trust, classification: record.classification });
        if (decision.status === 'pending') {
          // The old record stays active until a human decides: an unapproved edit must not
          // silently replace what the person already trusts.
          return queue(record, 'update', current.id, v, decision.reason);
        }
        await persist(record);
        await invalidate(current.id, at, record.id);
        return { status: 'active', record, pending: null, superseded: current.id, reason: decision.reason };
      });
    },

    /**
     * Invalidate one memory.
     *
     * Nothing is physically deleted: the record keeps its text and gains `valid_to`. That is
     * what lets a person see what was remembered and when it stopped applying, and what keeps an
     * audit trail honest.
     *
     * @returns {Promise<boolean>} whether an active record was invalidated.
     */
    async delete(id, viewer) {
      const v = requireViewer(viewer);
      return enqueue(async () => {
        const current = store.memories.get(id);
        if (current === undefined || !canRead(current, v) || current.valid_to !== null) return false;
        await invalidate(current.id, now(), null);
        return true;
      });
    },

    /** Queued writes this viewer may see: the ones they can decide, and their own. */
    listPending(viewer, { includeDecided = false } = {}) {
      const v = requireViewer(viewer);
      const found = [];
      for (const [, pending] of store.pending.entries()) {
        if (pending.status !== 'pending') {
          if (includeDecided && (canApprove(pending, v) || pending.requested_by === v.id)) found.push(pending);
          continue;
        }
        if (canSeePending(pending, v)) found.push(pending);
      }
      return found;
    },

    /** Approve a queued write, making it active memory. */
    async approvePending(id, viewer) {
      const v = requireViewer(viewer);
      return enqueue(async () => {
        const pending = store.pending.get(id);
        if (pending === undefined || pending.status !== 'pending' || !canApprove(pending, v)) {
          throw new MemoryNotFoundError(id, 'queued write');
        }
        const at = now();
        const record = { ...pending.record, valid_from: at, approved_by: v.id };
        let superseded = null;
        if (pending.kind === 'update') {
          const target = store.memories.get(pending.target_id);
          if (target === undefined || target.valid_to !== null) {
            throw new MemoryConflictError(
              'target-not-active',
              `queued update '${id}' targets a record that is no longer active`,
            );
          }
          // An edit may lower the classification, which would otherwise let an approver who
          // cannot read the current revision retire it unseen.
          if (!canRead(target, v)) throw new MemoryNotFoundError(id, 'queued write');
          await persist(record);
          await invalidate(target.id, at, record.id);
          superseded = target.id;
        } else {
          await persist(record);
        }
        const decided = await store.pending.update(id, current => ({
          ...current,
          status: 'approved',
          decided_by: v.id,
          decided_at: at,
        }));
        return { status: 'active', record, pending: decided, superseded, reason: 'approved' };
      });
    },

    /** Reject a queued write. Nothing becomes memory. */
    async rejectPending(id, viewer) {
      const v = requireViewer(viewer);
      return enqueue(async () => {
        const pending = store.pending.get(id);
        if (pending === undefined || pending.status !== 'pending' || !canApprove(pending, v)) {
          throw new MemoryNotFoundError(id, 'queued write');
        }
        return store.pending.update(id, current => ({
          ...current,
          status: 'rejected',
          decided_by: v.id,
          decided_at: now(),
        }));
      });
    },

    /** Rebuild the whole index from the store. Safe at any time: the index is derived data. */
    rebuildIndex,

    /**
     * The rows the session log's references are reconciled against (see
     * ../lifecycle/memory-refs.js), as `{ id, rev, origin }` and nothing else.
     *
     * Metadata only, deliberately: reconciliation is a bookkeeping comparison, and handing it
     * memory bodies would put content in a place that has no reason to hold it. Invalidated rows
     * are excluded unless asked for, because a tombstone means the store no longer holds the
     * entry — including it would make a correctly deleted memory look resurrected.
     *
     * @param {object} viewer - Same visibility rules as every other read.
     * @param {{ includeInvalid?: boolean }} [options]
     * @returns {Array<{ id: string, rev: number, origin: { sessionId: string | null } }>}
     */
    reconciliationRows(viewer, { includeInvalid = false } = {}) {
      const v = requireViewer(viewer);
      const rows = [];
      for (const [, record] of store.memories.entries()) {
        if (!includeInvalid && record.valid_to !== null) continue;
        if (!canRead(record, v)) continue;
        rows.push({ id: record.id, rev: record.rev, origin: { sessionId: record.origin?.sessionId ?? null } });
      }
      return rows;
    },

    /** What this facility is actually running on, for status surfaces and diagnostics. */
    status() {
      return {
        storage: store.kind,
        index: index.kind,
        records: store.memories.size,
        pending: store.pending.size,
        degraded: {
          storage: store.kind === 'memory' ? 'memory-only' : null,
          index: index.kind === 'unavailable' ? 'unavailable' : null,
          indexDirty,
        },
        diagnostics: { ...diagnostics },
      };
    },

    /** Release the index. The store is owned by whoever opened it. */
    dispose() {
      if (disposed) return;
      disposed = true;
      index.close();
    },
  };
}
