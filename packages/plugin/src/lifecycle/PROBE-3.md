# Probe 3 — where memory lives, and how it reconciles with the session log

**Conclusion.** Memory's authoritative data lives in plugin-owned storage. The session log carries
*references only*, on event types the platform already has. A host-only `sessionProjections` unit
folds those references so that drift between log and store can be named in both directions.
`sessionProjections` is derived state — a fold shortcut — and must never be treated as the store.

Implementation of the fold and the comparison: [`memory-refs.js`](memory-refs.js).

## Why the log cannot hold memory

- A new appended `type` makes the session refuse to reopen: readers accept an unknown stored event
  only when its envelope carries `ignorable: true`, and live `Session.append()` cannot set that
  marker (dsh-doc `references/practices.md`, "Stability"; the catalog is
  `@deepseek-ai/dsh-session/src/known-event-types.ts`).
- `appendPluginRecord()` writes ignorable `plugin:` records, but it is reserved for DSH's own
  experimental packages and a Session format migration keeps those records only best-effort. Not
  for memory.
- The platform's own guidance for this exact case: "Derive state from existing events, or keep
  plugin-owned data in a storage service found through inspection."

## Where each part lives

| What | Where | Why |
|---|---|---|
| Structured records (the authority) | a `storageDomain` domain: `await ctx.storageDomain.open(spec)` | the platform owns lifecycle, versions, and validation; on open every stored record is validated with `valueSchema.parse`, the global with `schema.safeParse` |
| Search index | `node:sqlite` + FTS5 | `storageDomain` is KV and cannot search; CJK needs a bigram layer (docs/ARCHITECTURE.md §2) |
| References | `tool/result.meta` | an existing event type. `meta` is "opaque to the core … MUST be JSON-serializable … the durable log reproduces the identical card on replay" (`dsh-session/src/types.ts`). A memory tool puts `{ troth: { memory: { id, rev, op } } }` there through `output.presentationMeta()` |
| Derived view of the references | host-only projection unit `troth.memoryRefs` | rebuildable from the log at any time, so it can never disagree with the log after a replay |

## How log and store reconcile

The store write precedes the session append, so the two failure directions mean different things.
`reconcileMemory(refs, entries, { sessionId })` returns:

| Result | Meaning | Direction |
|---|---|---|
| `ahead` | the log recorded a revision the store never reached | a write was lost — the dangerous direction: the session claims memory that is not there |
| `dangling` | the log references an id the store does not hold | a lost write, or the person deleted the entry afterwards; the store's tombstones tell the two apart |
| `resurrected` | the log recorded a delete and the store still holds the entry | a lost delete, or another session rewrote it |
| `orphans` | the store holds an entry this session never recorded | the safe direction: the process died between the store write and the session append. Real entry, unproven provenance; the memory owner decides whether to keep it |
| `matched` | store revision ≥ logged revision | consistent |

`ok` means every reference in the log is satisfied by the store; `clean` adds "and the store holds
nothing this session failed to record". `asOfSeq` is the last event the fold covers, so a
reconciliation can be repeated deterministically at a given log position.

Ownership, visibility, expiry, and deletion (F3, F12) stay with the memory owner; this probe only
fixes where the truth lives and how the log is checked against it.

## `sessionProjections` — exact contract (read-only inspection, host `Service.listService`)

- **Registration.** `await ctx.sessionProjections.register(definition)` returns a handle
  `{ stateOf(session), readerFor(session), dispose(): Promise<void> }`. The runtime value is a
  callable thenable, not a native `Promise`: await it, and release with `handle.dispose()`
  (calling the returned value is deprecated). Registrants sharing a key and `stateVersion` share
  one unit and are counted; an incompatible version rejects.
- **Definition.** `{ key, stateSchema, stateVersion, init(header, inheritedEventCount),
  apply(state, event), wire? }`.
  - `apply` is synchronous and pure and must return the **same state reference** for events it
    ignores; a changed reference means downstream work.
  - `wire: { viewSchema, view, summary? }` makes a unit client-visible. Without `wire` the unit is
    **host-only**: its state never enters a client snapshot or a Session summary, and it is still
    checkpointed.
  - The registry's structural minimum is `stateSchema: { parse(value) }` and
    `viewSchema: { parse(value) }` (`ErasedDefinition` in
    `@deepseek-ai/dsh-session-projection/src/index.ts`), so a host-only unit needs **no schema
    library**. A strict `parse` is the right choice: a malformed row makes `viewCheckpoint` omit
    the key and makes `restore` throw so the caller refolds from seq 0.
  - State must be plain JSON. Bump `stateVersion` when fields or fold semantics change; a
    mismatched row is discarded.
- **Reads.** `handle.stateOf(session)`; `snapshot(session, keys?)` → `{ asOfSeq, values }` for
  client-visible units only; `onChanged(listener)` / `onEventChanged(listener)` change feeds.
- **Checkpoints.** `checkpoint(session)` → `Record<key, { ver, seq, val }>` for **every** unit,
  host-only included; `val` is a detached structured clone; `seq` is a `SessionSeqCursor` (`-1` for
  an empty log). A row is "never authoritative, only a fold shortcut". `restoreFloor(checkpoint)`,
  `restore(checkpoint, events, baseSeq, header, inheritedEventCount)`, `viewCheckpoint(rows, keys)`,
  and `hydrate(...)` implement cold reads. `summaryKeys()` is the Session-summary key set.
- **Lifetime.** Cells live in memory only; a restart rebuilds by folding the log on first touch,
  unless the sibling `dsh-session-projection-cache` is mounted and seeds the fold from persisted
  rows. A released unit's row stops advancing.
- **Scope note.** The unit table is process-wide: a key registered by any preset appears in every
  session's snapshot, so presence is not a per-session capability signal.

## What this probe does not establish

- Registering `memoryRefProjectionDefinition()` against the **live** registry was not exercised —
  the contract above is from inspection and the package source, and the unit tests cover the fold,
  the schema, and the reconciliation with synthetic events only.
- Whether `dsh-session-projection-cache` is mounted in this profile (it decides whether a cold
  read replays the whole log or a tail).
- `storageDomain` with a hand-written `{ parse, safeParse }` schema instead of zod: the source
  calls only those two methods, but a live open was not run.
