/**
 * The storage-domain contract and the degradation path.
 *
 * Source: written for Troth's test suite. No third-party code adapted.
 *
 * The fake facility validates records at OPEN, exactly as the platform does, so these tests
 * exercise the durable boundary rather than a convenient in-memory shortcut.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { MEMORY_DOMAIN_NAME, memoryDomainSpec, memoryTable, openMemoryStore } from '../../src/memory/store.js';
import { memoryRecordSchema } from '../../src/memory/schema.js';
import { register } from '../../src/memory/index.js';
import { loggerFor } from '../../src/config.js';
import { UNIT_NAME_RE, createFakeContext, mountMemory, person } from './helpers.js';

const alice = person('u_alice', { orgId: 'org_acme' });

const validRecord = {
  id: 'mem_1',
  ownership: 'personal',
  owner: 'u_alice',
  agent: null,
  scope: 'default',
  type: 'note',
  classification: 'internal',
  content: '张三负责支付网关',
  source_ref: null,
  rev: 1,
  origin: { sessionId: null },
  valid_from: 1_700_000_000_000,
  valid_to: null,
  created_by: 'u_alice',
  approved_by: null,
  superseded_by: null,
};

test('the spec matches the platform naming rule and declares both tables', () => {
  const spec = memoryDomainSpec();
  assert.match(spec.name, UNIT_NAME_RE);
  assert.equal(spec.version, 1);
  assert.equal(spec.layout, 'per-record');
  for (const table of Object.keys(spec.tables)) assert.match(table, UNIT_NAME_RE);
  assert.deepEqual(Object.keys(spec.tables).sort(), ['memories', 'pending']);
  // Authoritative data must fail loudly, never be quietly moved aside.
  assert.equal(spec.invalidRecords, undefined);
  assert.equal(spec.name, MEMORY_DOMAIN_NAME);
});

test('the layout is configurable for backends that want a single document', () => {
  assert.equal(memoryDomainSpec({ layout: 'single' }).layout, 'single');
  assert.equal(memoryDomainSpec({ layout: undefined }).layout, 'per-record');
});

test('records survive a close and reopen, re-validated on the way in', async () => {
  const { ctx, facility } = createFakeContext();
  const first = await openMemoryStore(ctx, {});
  await first.memories.put(validRecord.id, validRecord);
  await first.close();

  const second = await openMemoryStore(ctx, {});
  assert.equal(second.kind, 'storageDomain');
  assert.deepEqual(second.memories.get(validRecord.id), validRecord);
  await second.close();
  assert.equal(facility.media.size, 1, 'the medium keeps the data; closing only releases the handle');
});

test('a record that bypassed validation makes the next open fail loudly', async () => {
  const { ctx, facility } = createFakeContext();
  // Simulate a write from a version that did not validate: the platform only checks on open.
  const medium = { tables: { memories: new Map([['mem_bad', { ...validRecord, classification: 'top-secret' }]]), pending: new Map() } };
  facility.media.set(MEMORY_DOMAIN_NAME, medium);

  await assert.rejects(() => openMemoryStore(ctx, {}), error => {
    assert.equal(error.code, 'invalid-record');
    assert.match(error.message, /mem_bad/);
    return true;
  });
});

test('the store refuses to write a record the platform would reject later', async () => {
  const { ctx } = createFakeContext();
  const store = await openMemoryStore(ctx, {});
  await assert.rejects(
    () => store.memories.put('mem_bad', { ...validRecord, ownership: 'team' }),
    /ownership/,
  );
  await assert.rejects(
    () => store.memories.update(validRecord.id, () => ({ ...validRecord, content: null })),
    /missing-key|content/,
  );
  // Nothing reached the medium, so the next open is still clean.
  await store.close();
  const reopened = await openMemoryStore(ctx, {});
  assert.equal(reopened.memories.size, 0);
  await reopened.close();
});

test('an update that would corrupt a record is refused and leaves the stored one intact', async () => {
  const { ctx } = createFakeContext();
  const store = await openMemoryStore(ctx, {});
  await store.memories.put(validRecord.id, validRecord);
  await assert.rejects(
    () => store.memories.update(validRecord.id, current => ({ ...current, valid_from: 'now' })),
    /valid_from/,
  );
  assert.deepEqual(store.memories.get(validRecord.id), validRecord);
  await store.close();
});

test('without storageDomain the store degrades to memory and says so', async () => {
  const { ctx, logs } = createFakeContext({ storageDomain: false });
  const store = await openMemoryStore(ctx, { log: loggerFor(ctx, 'memory') });
  assert.equal(store.kind, 'memory');
  await store.memories.put(validRecord.id, memoryRecordSchema.parse(validRecord));
  assert.equal(store.memories.size, 1);
  assert.ok(logs.some(([level, scope, message]) => level === 'warn' && scope === 'troth:memory' && /storageDomain/.test(message)));
  await store.close();
});

test('a failure to open the durable store is not silently downgraded to an empty one', async () => {
  const { ctx } = createFakeContext();
  const first = await openMemoryStore(ctx, {});
  // A second open of the same domain name is a hard error on the platform.
  await assert.rejects(() => openMemoryStore(ctx, {}), error => {
    assert.equal(error.code, 'already-open');
    return true;
  });
  await first.close();
});

test('the in-memory table honours the KvTable contract the platform exposes', async () => {
  const table = memoryTable();
  await table.put('a', { v: 1 });
  await table.put('b', { v: 2 });
  assert.equal(table.size, 2);
  assert.deepEqual([...table.keys()].sort(), ['a', 'b']);
  assert.deepEqual([...table.entries()].map(([key]) => key).sort(), ['a', 'b']);
  assert.equal(await table.delete('a'), true);
  assert.equal(await table.delete('a'), false);
  assert.equal(await table.deleteMany(['b', 'missing']), 1);
  await assert.rejects(() => table.update('gone', current => current), /missing-key/);
});

test('registering twice over one domain fails instead of starting an empty store', async () => {
  const { ctx } = createFakeContext();
  const dispose = await register(ctx, {});
  await assert.rejects(() => register(ctx, {}), error => {
    assert.equal(error.code, 'already-open');
    return true;
  });
  await dispose();
});

test('a disposed facility releases the domain and the service', async () => {
  const { memory, dispose, ctx } = await mountMemory();
  await memory.write({ ownership: 'personal', content: '张三负责支付网关' }, alice);
  assert.equal(ctx.get('trothMemory'), memory);

  await dispose();
  assert.equal(ctx.get('trothMemory'), undefined);
  // The domain name is free again, which is what "the caller owns the handle" means in practice.
  const again = await register(ctx, {});
  assert.equal(ctx.get('trothMemory').status().records, 1, 'the durable records outlive the facility');
  await again();
});

test('disposing twice is harmless', async () => {
  const { dispose } = await mountMemory();
  await dispose();
  await dispose();
});
