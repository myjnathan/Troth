/**
 * Invalidation: append-only memory with `valid_to`, never a physical delete.
 *
 * Source: written for Troth's test suite. No third-party code adapted.
 *
 * Why this matters beyond tidiness: a person has to be able to see what was remembered and when
 * it stopped applying, and an audit has to be able to answer the same question later. An edit
 * that overwrote the text would destroy both.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { MemoryConflictError, MemoryNotFoundError } from '../../src/memory/memory.js';
import { admin, mountMemory, person } from './helpers.js';

const alice = person('u_alice', { orgId: 'org_acme', clearance: 'secret' });
const acmeAdmin = admin('admin_bob', { orgId: 'org_acme', clearance: 'secret' });

async function withMemory() {
  const mounted = await mountMemory();
  return { ...mounted, memory: mounted.memory };
}

test('deleting marks the record invalid and keeps its text', async () => {
  const { memory, dispose } = await withMemory();
  const { record } = await memory.write({ ownership: 'personal', content: '张三负责支付网关' }, alice);

  assert.equal(await memory.delete(record.id, alice), true);
  const after = memory.read(record.id, alice);
  assert.equal(after.content, '张三负责支付网关');
  assert.equal(typeof after.valid_to, 'number');
  assert.equal(after.superseded_by, null);
  await dispose();
});

test('an invalidated record leaves search and listing but stays readable by id', async () => {
  const { memory, dispose } = await withMemory();
  const { record } = await memory.write({ ownership: 'personal', content: '张三负责支付网关' }, alice);
  await memory.delete(record.id, alice);

  assert.deepEqual(memory.search('张三', alice).hits, []);
  assert.deepEqual(memory.list(alice), []);
  assert.equal(memory.read(record.id, alice).id, record.id);
  assert.equal(memory.read(record.id, alice, { includeInvalid: false }), undefined);

  assert.equal(memory.search('张三', alice, { includeInvalid: true }).hits.length, 1);
  assert.deepEqual(memory.list(alice, { includeInvalid: true }).map(entry => entry.record.id), [record.id]);
  await dispose();
});

test('deleting twice reports that there was nothing left to invalidate', async () => {
  const { memory, dispose } = await withMemory();
  const { record } = await memory.write({ ownership: 'personal', content: '张三负责支付网关' }, alice);
  assert.equal(await memory.delete(record.id, alice), true);
  assert.equal(await memory.delete(record.id, alice), false);
  assert.equal(await memory.delete('mem_missing', alice), false);
  await dispose();
});

test('an edit writes a new revision and marks the old one superseded', async () => {
  const { memory, dispose } = await withMemory();
  const { record: first } = await memory.write({ ownership: 'personal', content: '张三负责支付网关' }, alice);
  const edited = await memory.update(first.id, { content: '张三负责支付网关的限流策略' }, alice);

  assert.equal(edited.status, 'active');
  assert.notEqual(edited.record.id, first.id);
  assert.equal(edited.superseded, first.id);
  assert.equal(edited.record.content, '张三负责支付网关的限流策略');

  const old = memory.read(first.id, alice);
  assert.equal(old.content, '张三负责支付网关', 'the superseded text must survive');
  assert.equal(old.valid_to, edited.record.valid_from);
  assert.equal(old.superseded_by, edited.record.id);

  const current = memory.read(edited.record.id, alice);
  assert.equal(current.valid_to, null);
  assert.equal(current.superseded_by, null);
  await dispose();
});

test('only the current revision is returned by search', async () => {
  const { memory, dispose } = await withMemory();
  const { record: first } = await memory.write({ ownership: 'personal', content: '张三负责支付网关' }, alice);
  const { record: second } = await memory.update(first.id, { content: '张三负责支付网关的限流策略' }, alice);

  assert.deepEqual(memory.search('张三', alice).hits.map(hit => hit.record.id), [second.id]);
  // The superseded text is still findable when the caller asks for history.
  assert.deepEqual(
    memory.search('张三', alice, { includeInvalid: true }).hits.map(hit => hit.record.id).sort(),
    [first.id, second.id].sort(),
  );
  await dispose();
});

test('nothing is physically removed from the store', async () => {
  const { memory, dispose } = await withMemory();
  const { record: first } = await memory.write({ ownership: 'personal', content: '第一版' }, alice);
  const { record: second } = await memory.update(first.id, { content: '第二版' }, alice);
  await memory.delete(second.id, alice);

  assert.equal(memory.status().records, 2);
  assert.equal(memory.read(first.id, alice).content, '第一版');
  assert.equal(memory.read(second.id, alice).content, '第二版');
  await dispose();
});

test('a queued edit leaves the current revision active until a human decides', async () => {
  const { memory, dispose } = await withMemory();
  const { record: first } = await memory.write(
    { ownership: 'organizational', content: '张三负责支付网关', classification: 'internal' },
    alice,
  );
  const queued = await memory.update(first.id, { content: '张三负责支付网关的限流策略', classification: 'secret' }, alice);

  assert.equal(queued.status, 'pending');
  assert.equal(memory.read(first.id, alice).valid_to, null, 'an unapproved edit must not replace what is trusted');
  assert.equal(memory.search('张三', alice).hits.length, 1);

  const approved = await memory.approvePending(queued.pending.id, acmeAdmin);
  assert.equal(approved.record.classification, 'secret');
  assert.equal(approved.record.approved_by, 'admin_bob');
  assert.equal(memory.read(first.id, alice).superseded_by, approved.record.id);
  assert.deepEqual(memory.search('限流策略', alice).hits.map(hit => hit.record.id), [approved.record.id]);
  await dispose();
});

test('a rejected edit changes nothing', async () => {
  const { memory, dispose } = await withMemory();
  const { record: first } = await memory.write(
    { ownership: 'organizational', content: '张三负责支付网关', classification: 'internal' },
    alice,
  );
  const queued = await memory.update(first.id, { classification: 'secret' }, alice);
  await memory.rejectPending(queued.pending.id, acmeAdmin);

  assert.equal(memory.read(first.id, alice).valid_to, null);
  assert.equal(memory.read(first.id, alice).classification, 'internal');
  assert.equal(memory.listPending(acmeAdmin, { includeDecided: true })[0].status, 'rejected');
  await dispose();
});

test('an invalidated record cannot be edited or approved over', async () => {
  const { memory, dispose } = await withMemory();
  const { record } = await memory.write({ ownership: 'personal', content: '张三负责支付网关' }, alice);
  await memory.delete(record.id, alice);
  await assert.rejects(() => memory.update(record.id, { content: '改写' }, alice), MemoryNotFoundError);
  await dispose();
});

test('approving an edit whose target is gone is refused rather than half-applied', async () => {
  const { memory, dispose } = await withMemory();
  const { record: first } = await memory.write(
    { ownership: 'organizational', content: '张三负责支付网关', classification: 'internal' },
    alice,
  );
  const queued = await memory.update(first.id, { classification: 'secret' }, alice);
  await memory.delete(first.id, alice);

  await assert.rejects(() => memory.approvePending(queued.pending.id, acmeAdmin), MemoryConflictError);
  assert.equal(memory.listPending(acmeAdmin).length, 1, 'the entry stays queued for a human to resolve');
  await dispose();
});

test('a revision records who made it and when it became valid', async () => {
  const { memory, dispose } = await withMemory();
  const { record: first } = await memory.write({ ownership: 'personal', content: '第一版' }, alice);
  const { record: second } = await memory.update(first.id, { content: '第二版' }, person('u_alice_editor', {
    orgId: 'org_acme',
    personalOwner: 'u_alice',
  }));
  assert.equal(second.created_by, 'u_alice_editor');
  // Two writes inside one millisecond are legitimate, so the clock is only required not to go
  // backwards; the old revision's invalidation marker is pinned to the new revision's start.
  assert.ok(second.valid_from >= first.valid_from);
  assert.equal(memory.read(first.id, alice).valid_to, second.valid_from);
  assert.equal(second.owner, 'u_alice', 'the owner does not change with the editor');
  await dispose();
});

test('the revision number advances along one chain, and provenance follows the writer', async () => {
  const { memory, dispose } = await withMemory();
  const { record: first } = await memory.write(
    { ownership: 'personal', content: '第一版', origin: { sessionId: 'sess_1' } },
    alice,
  );
  assert.equal(first.rev, 1);
  assert.deepEqual(first.origin, { sessionId: 'sess_1' });

  const { record: second } = await memory.update(first.id, { content: '第二版', origin: { sessionId: 'sess_2' } }, alice);
  assert.equal(second.rev, 2);
  assert.deepEqual(second.origin, { sessionId: 'sess_2' });

  const { record: third } = await memory.update(second.id, { content: '第三版' }, alice);
  assert.equal(third.rev, 3);
  assert.deepEqual(third.origin, { sessionId: 'sess_2' }, 'an edit without provenance keeps the chain origin');
  await dispose();
});

test('reconciliation rows carry identity and provenance, never content', async () => {
  const { memory, dispose } = await mountMemory();
  const { record: kept } = await memory.write(
    { ownership: 'personal', content: '张三的私事', origin: { sessionId: 'sess_1' } },
    alice,
  );
  const { record: removed } = await memory.write({ ownership: 'personal', content: '要删掉的' }, alice);
  await memory.delete(removed.id, alice);

  const rows = memory.reconciliationRows(alice);
  assert.deepEqual(rows, [{ id: kept.id, rev: 1, origin: { sessionId: 'sess_1' } }]);
  for (const row of rows) assert.deepEqual(Object.keys(row).sort(), ['id', 'origin', 'rev']);

  // A tombstone is not an entry the store still holds, so it is excluded unless asked for.
  assert.equal(memory.reconciliationRows(alice, { includeInvalid: true }).length, 2);
  // And nobody else's rows are in there.
  assert.deepEqual(memory.reconciliationRows(person('u_bob')), []);
  await dispose();
});
