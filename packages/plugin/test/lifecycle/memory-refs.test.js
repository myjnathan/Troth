import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  MEMORY_REF_KEY,
  MEMORY_REF_STATE_VERSION,
  applyMemoryRefEvent,
  createMemoryRefState,
  extractMemoryRef,
  memoryRefProjectionDefinition,
  reconcileMemory,
} from '../../src/lifecycle/memory-refs.js';

function toolResult(meta, { seq = 7, callId = 'c1' } = {}) {
  return {
    type: 'tool/result',
    seq,
    time: 0,
    data: {
      turn: 1,
      step: 1,
      message: { id: 'r1', role: 'tool', content: [], source: { kind: 'tool', callId }, toolCallId: callId },
      ...meta === undefined ? {} : { meta },
    },
  };
}

const ref = (id, rev, op = 'write') => ({ troth: { memory: { id, rev, op } } });

test('a memory reference rides on an event type the session already has', () => {
  const extracted = extractMemoryRef(toolResult(ref('m1', 3)));
  assert.deepEqual(extracted, { id: 'm1', rev: 3, op: 'write', seq: 7, callId: 'c1' });
  assert.equal(extractMemoryRef(toolResult(ref('m1', 3, 'delete')))?.op, 'delete');
});

test('every other event is ignored, and ignoring costs nothing downstream', () => {
  const state = createMemoryRefState();
  for (const event of [
    toolResult(undefined),
    toolResult({ troth: { memory: { id: '' } } }),
    toolResult({ somethingElse: true }),
    { type: 'tool/call', seq: 1, data: { name: 'memory_write', arguments: '{}' } },
    { type: 'user/message', seq: 2, data: {} },
  ]) {
    assert.equal(applyMemoryRefEvent(state, event), state, 'the same state reference suppresses publication');
  }
  assert.deepEqual(state.refs, []);
});

test('the unit is host-only, needs no schema library, and rejects a malformed row', () => {
  const definition = memoryRefProjectionDefinition();
  assert.equal(definition.key, MEMORY_REF_KEY);
  assert.equal(definition.stateVersion, MEMORY_REF_STATE_VERSION);
  assert.equal(definition.wire, undefined, 'no wire block: memory references never reach a client');
  assert.equal(typeof definition.stateSchema.parse, 'function');
  assert.deepEqual(definition.init(), { refs: [] });

  const good = { refs: [{ id: 'm1', rev: 1, op: 'write', seq: 1, callId: 'c' }] };
  assert.equal(definition.stateSchema.parse(good), good);
  // A strict parse is what makes the registry refold instead of serving a bad checkpoint.
  assert.throws(() => definition.stateSchema.parse({ refs: 'no' }));
  assert.throws(() => definition.stateSchema.parse({ refs: [{ id: 1 }] }));
});

test('the fold is pure: a reference appears once per committed event', () => {
  let state = createMemoryRefState();
  state = applyMemoryRefEvent(state, toolResult(ref('m1', 1), { seq: 1 }));
  state = applyMemoryRefEvent(state, toolResult(undefined, { seq: 2 }));
  state = applyMemoryRefEvent(state, toolResult(ref('m2', 1), { seq: 3 }));
  assert.deepEqual(state.refs.map((entry) => entry.id), ['m1', 'm2']);
  assert.equal(state.refs[1].seq, 3);
});

test('a store at or beyond the logged revision reconciles clean', () => {
  const refs = [
    { id: 'm1', rev: 1, op: 'write', seq: 1, callId: 'a' },
    { id: 'm1', rev: 2, op: 'write', seq: 2, callId: 'b' },
    { id: 'm2', rev: 1, op: 'write', seq: 3, callId: 'c' },
  ];
  const entries = [{ id: 'm1', rev: 2 }, { id: 'm2', rev: 4 }];
  const result = reconcileMemory(refs, entries);
  assert.equal(result.ok, true);
  assert.equal(result.clean, true);
  assert.equal(result.matched.length, 3);
  assert.equal(result.asOfSeq, 3);
});

test('a lost write shows as the log being ahead of the store', () => {
  const result = reconcileMemory(
    [{ id: 'm1', rev: 5, op: 'write', seq: 9, callId: 'a' }],
    [{ id: 'm1', rev: 2 }],
  );
  assert.equal(result.ok, false);
  assert.deepEqual(result.ahead, [{ id: 'm1', rev: 5, op: 'write', seq: 9, callId: 'a', storeRev: 2 }]);
});

test('an entry the store does not have is dangling; a lost delete is resurrected', () => {
  const result = reconcileMemory(
    [
      { id: 'gone', rev: 1, op: 'write', seq: 1, callId: 'a' },
      { id: 'kept', rev: 1, op: 'delete', seq: 2, callId: 'b' },
    ],
    [{ id: 'kept', rev: 1 }],
  );
  assert.equal(result.ok, false);
  assert.deepEqual(result.dangling.map((entry) => entry.id), ['gone']);
  assert.deepEqual(result.resurrected.map((entry) => entry.id), ['kept']);
});

test('a store entry this session never recorded is an orphan, and orphans are the safe direction', () => {
  const refs = [{ id: 'm1', rev: 1, op: 'write', seq: 1, callId: 'a' }];
  const entries = [
    { id: 'm1', rev: 1, origin: { sessionId: 's1' } },
    { id: 'm2', rev: 1, origin: { sessionId: 's1' } },
    { id: 'm3', rev: 1, origin: { sessionId: 's2' } },
  ];
  const result = reconcileMemory(refs, entries, { sessionId: 's1' });
  assert.equal(result.ok, true, 'the log\'s references are all satisfied');
  assert.equal(result.clean, false);
  assert.deepEqual(result.orphans.map((entry) => entry.id), ['m2'], 'another session\'s entry is not this session\'s orphan');
});
