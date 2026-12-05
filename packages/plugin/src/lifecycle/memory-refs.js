/**
 * PROBE 3 — where memory's authoritative data lives, and how it reconciles with the session log.
 *
 * The platform refuses an appended event type it does not know: the session then cannot be
 * reopened. So memory cannot live in the log, and `appendPluginRecord()` — which writes
 * ignorable `plugin:` records — is reserved for DSH's own experimental packages and is kept
 * only best-effort across a Session format migration. The conclusion this module implements:
 *
 * 1. **Authoritative memory lives in plugin-owned storage**, not in the session and not in a
 *    projection: structured records in a `storageDomain` domain (the platform owns lifecycle,
 *    versions, and validation) and the search index in `node:sqlite` FTS5, because
 *    `storageDomain` is KV and cannot search. See docs/ARCHITECTURE.md §2.
 * 2. **The session log carries references only**, on an event type that already exists: a
 *    memory tool's `output.presentationMeta()` returns `{ troth: { memory: { id, rev, op } } }`,
 *    which the platform persists as `tool/result.meta` ("opaque to the core ... the durable log
 *    reproduces the identical card on replay").
 * 3. **Reconciliation is a fold plus a comparison.** A host-only `sessionProjections` unit folds
 *    those references out of committed events; `reconcileMemory()` compares the fold with the
 *    store and names the direction of any drift. The fold is derived state, so it can be rebuilt
 *    from the log at any time — which is what makes the store, not the fold, the authority.
 *
 * WHY the reference is a pure fold and not a write: the projection registry requires `apply` to
 * be synchronous and to return the same state reference for events it ignores. A reference
 * appended anywhere else would be a second source of truth that disagrees after a replay.
 *
 * The registry's structural minimum for a unit is `stateSchema: { parse(value) }` (see
 * `ErasedDefinition` in `@deepseek-ai/dsh-session-projection/src/index.ts`), so a host-only unit
 * needs no schema library: a strict `parse` is enough, and a malformed checkpoint row then makes
 * the registry refold from the log instead of serving a bad value.
 */

export const MEMORY_REF_KEY = 'troth.memoryRefs';

/** Bump when the state shape or the fold semantics change: a stale checkpoint row is discarded. */
export const MEMORY_REF_STATE_VERSION = 1;

/**
 * Read the memory reference a memory tool left on one committed `tool/result`.
 * @returns `{ id, rev, op, seq, callId }`, or undefined when the event carries no reference
 */
export function extractMemoryRef(event) {
  if (event?.type !== 'tool/result') return undefined;
  const ref = event.data?.meta?.troth?.memory;
  if (ref === null || typeof ref !== 'object' || typeof ref.id !== 'string' || ref.id === '') {
    return undefined;
  }
  return {
    id: ref.id,
    rev: Number.isInteger(ref.rev) ? ref.rev : 0,
    op: ref.op === 'delete' ? 'delete' : 'write',
    seq: typeof event.seq === 'number' ? event.seq : -1,
    callId: String(event.data?.message?.toolCallId ?? ''),
  };
}

export function createMemoryRefState() {
  return { refs: [] };
}

/** Pure fold: the same reference for every event that carries no memory reference. */
export function applyMemoryRefEvent(state, event) {
  const ref = extractMemoryRef(event);
  if (ref === undefined) return state;
  return { refs: [...state.refs, ref] };
}

function parseState(value) {
  if (value === null || typeof value !== 'object' || !Array.isArray(value.refs)) {
    throw new TypeError(`${MEMORY_REF_KEY} state must be { refs: [...] }`);
  }
  for (const ref of value.refs) {
    if (ref === null || typeof ref !== 'object' || typeof ref.id !== 'string'
      || !Number.isInteger(ref.rev) || !Number.isInteger(ref.seq)) {
      throw new TypeError(`${MEMORY_REF_KEY} state holds a malformed reference`);
    }
  }
  return value;
}

/**
 * The unit a memory owner registers with `await ctx.sessionProjections.register(definition)`.
 *
 * WHY no `wire`: a unit without it is host-only — its state never enters a client snapshot or
 * a Session summary. What a person remembers is not a value a UI may list (F3, F12).
 */
export function memoryRefProjectionDefinition() {
  return {
    key: MEMORY_REF_KEY,
    stateVersion: MEMORY_REF_STATE_VERSION,
    stateSchema: { parse: parseState },
    init: () => createMemoryRefState(),
    apply: applyMemoryRefEvent,
  };
}

/**
 * Compare the references a session log carries with what the store actually holds.
 *
 * The store write precedes the session append, so the directions mean different things:
 * - `ahead` — the log recorded a revision the store never reached. A write was lost. This is
 *   the dangerous direction: the session claims memory that is not there.
 * - `dangling` — the log references an id the store does not have. Either a lost write or the
 *   person deleting the entry afterwards; the store's tombstones tell the two apart.
 * - `resurrected` — the log recorded a delete and the store still holds the entry.
 * - `orphans` — the store holds an entry this session never recorded. The safe direction: the
 *   process died between the store write and the session append. The entry is real, its
 *   provenance is unproven, and the memory owner decides whether to keep it.
 *
 * @param {readonly object[]} refs - the folded references, in log order
 * @param {Iterable<object>} entries - the store's rows: `{ id, rev, origin?: { sessionId } }`
 * @param {{ sessionId?: string }} [options] - restrict orphans to entries this session wrote
 */
export function reconcileMemory(refs, entries, options = {}) {
  const live = new Map();
  for (const entry of entries ?? []) {
    if (entry !== null && typeof entry === 'object' && typeof entry.id === 'string') {
      live.set(entry.id, entry);
    }
  }
  const referenced = new Set();
  const matched = [];
  const ahead = [];
  const dangling = [];
  const resurrected = [];
  const list = Array.isArray(refs) ? refs : [];
  for (const ref of list) {
    referenced.add(ref.id);
    const entry = live.get(ref.id);
    if (ref.op === 'delete') {
      if (entry === undefined) matched.push(ref);
      else resurrected.push({ ...ref, storeRev: entry.rev });
      continue;
    }
    if (entry === undefined) {
      dangling.push(ref);
    } else if (entry.rev < ref.rev) {
      ahead.push({ ...ref, storeRev: entry.rev });
    } else {
      matched.push(ref);
    }
  }
  const orphans = [];
  for (const entry of live.values()) {
    if (referenced.has(entry.id)) continue;
    if (options.sessionId !== undefined && entry.origin?.sessionId !== options.sessionId) continue;
    orphans.push(entry);
  }
  return {
    /** Every reference in the log is satisfied by the store. */
    ok: ahead.length === 0 && dangling.length === 0 && resurrected.length === 0,
    /** `ok`, and the store holds nothing this session failed to record. */
    clean: ahead.length === 0 && dangling.length === 0 && resurrected.length === 0 && orphans.length === 0,
    matched,
    ahead,
    dangling,
    resurrected,
    orphans,
    asOfSeq: list.length === 0 ? -1 : list[list.length - 1].seq,
  };
}
