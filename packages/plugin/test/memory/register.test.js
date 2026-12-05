/**
 * Mounting: the service, the configuration, and what happens when the index cannot exist.
 *
 * Source: written for Troth's test suite. No third-party code adapted.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { IndexUnavailableError, createSearchIndex, unavailableIndex } from '../../src/memory/search.js';
import { MemoryInputError, createMemory } from '../../src/memory/memory.js';
import { memoryTable } from '../../src/memory/store.js';
import { MEMORY_SERVICE, register } from '../../src/memory/index.js';
import { createFakeContext, mountMemory, person, sequentialIds, steppingClock } from './helpers.js';

const alice = person('u_alice', { orgId: 'org_acme', clearance: 'secret' });

test('register exposes the facility as a service and returns a disposer', async () => {
  const { ctx, provided } = createFakeContext();
  const dispose = await register(ctx, {});
  assert.equal(typeof dispose, 'function');
  assert.ok(provided.has(MEMORY_SERVICE));
  assert.equal(ctx.get(MEMORY_SERVICE), provided.get(MEMORY_SERVICE));
  await dispose();
  assert.equal(provided.has(MEMORY_SERVICE), false);
});

test('the index is rebuilt from the store at start, not trusted from disk', async () => {
  const { ctx } = createFakeContext();
  const first = await register(ctx, {});
  const memory = ctx.get(MEMORY_SERVICE);
  await memory.write({ ownership: 'personal', content: '张三负责支付网关' }, alice);
  await first();

  const second = await register(ctx, {});
  const reopened = ctx.get(MEMORY_SERVICE);
  assert.equal(reopened.status().diagnostics.indexRebuilds, 1);
  assert.equal(reopened.search('张三', alice).hits.length, 1);
  await second();
});

test('configuration reaches the facility', async () => {
  const { memory, dispose } = await mountMemory({ config: { memory: { defaultClassification: 'public' } } });
  const { record } = await memory.write({ ownership: 'organizational', content: '公开的值班表' }, alice);
  assert.equal(record.classification, 'public');
  await dispose();
});

test('an unusable index path falls back to an in-memory index and warns', async () => {
  const { ctx, logs } = createFakeContext();
  const dispose = await register(ctx, { memory: { indexPath: 'Z:/troth-does-not-exist/index.db' } });
  const memory = ctx.get(MEMORY_SERVICE);
  assert.equal(memory.status().index, 'sqlite-fts5');
  assert.ok(logs.some(([level, , message]) => level === 'warn' && /in-memory index/.test(message)));
  await memory.write({ ownership: 'personal', content: '张三负责支付网关' }, alice);
  assert.equal(memory.search('张三', alice).hits.length, 1);
  await dispose();
});

test('without an index, writes and reads by id still work and search says it is unavailable', async () => {
  const store = { kind: 'memory', memories: memoryTable(), pending: memoryTable(), async close() {} };
  const memory = createMemory({
    store,
    index: unavailableIndex('node:sqlite is not available'),
    now: steppingClock(),
    newId: sequentialIds(),
  });

  const { record } = await memory.write({ ownership: 'personal', content: '张三负责支付网关' }, alice);
  assert.equal(memory.read(record.id, alice).content, '张三负责支付网关');

  // An empty result from a broken index would read as "you have no memories", so it is labelled.
  const result = memory.search('张三', alice);
  assert.deepEqual(result.hits, []);
  assert.equal(result.degraded.index, 'unavailable');
  assert.equal(memory.status().degraded.index, 'unavailable');

  // Listing needs the SQL filter; falling back to a JavaScript filter is the pattern this
  // subsystem exists to avoid, so it fails loudly instead.
  assert.throws(() => memory.list(alice), IndexUnavailableError);
  memory.dispose();
});

test('an index failure during a write is flagged for rebuild instead of failing the write', async () => {
  const store = { kind: 'memory', memories: memoryTable(), pending: memoryTable(), async close() {} };
  const base = await createSearchIndex();
  let failures = 0;
  const flaky = {
    ...base,
    upsert(record) {
      failures += 1;
      if (failures === 1) throw new Error('disk full');
      base.upsert(record);
    },
  };
  const errors = [];
  const memory = createMemory({
    store,
    index: flaky,
    now: steppingClock(),
    newId: sequentialIds(),
    log: { error: message => errors.push(message) },
  });

  const { record } = await memory.write({ ownership: 'personal', content: '张三负责支付网关' }, alice);
  assert.equal(memory.read(record.id, alice).id, record.id, 'the durable write still happened');
  assert.equal(memory.status().degraded.indexDirty, true);
  assert.equal(memory.status().diagnostics.indexFailures, 1);
  assert.equal(errors.length, 1);

  // The next search rebuilds, so the record is findable again.
  assert.equal(memory.search('张三', alice).hits.length, 1);
  assert.equal(memory.status().degraded.indexDirty, false);
  memory.dispose();
});

test('an empty query is not a search and never touches the index', async () => {
  const store = { kind: 'memory', memories: memoryTable(), pending: memoryTable(), async close() {} };
  let asked = 0;
  const base = await createSearchIndex();
  const spy = { ...base, search: (...args) => { asked += 1; return base.search(...args); } };
  const memory = createMemory({ store, index: spy, now: steppingClock(), newId: sequentialIds() });
  assert.deepEqual(memory.search('   ', alice).hits, []);
  assert.equal(asked, 0);
  memory.dispose();
});

test('an unknown ownership filter is refused before the index is touched', async () => {
  const store = { kind: 'memory', memories: memoryTable(), pending: memoryTable(), async close() {} };
  const base = await createSearchIndex();
  let asked = 0;
  const spy = { ...base, search: (...args) => { asked += 1; return base.search(...args); } };
  const memory = createMemory({ store, index: spy, now: steppingClock(), newId: sequentialIds() });
  assert.throws(() => memory.search('张三', alice, { ownership: 'team' }), MemoryInputError);
  assert.equal(asked, 0);
  memory.dispose();
});
