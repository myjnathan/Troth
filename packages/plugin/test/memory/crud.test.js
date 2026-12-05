/**
 * The memory lifecycle: every entry readable, editable, deletable — and the queue in between.
 *
 * Source: written for Troth's test suite. No third-party code adapted.
 *
 * Acceptance for F3 is "every entry readable, editable, deletable", so these tests exercise the
 * whole path a person takes, including the case where a write is not allowed to land yet.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { MemoryInputError, MemoryNotFoundError } from '../../src/memory/memory.js';
import { MemoryPolicyError } from '../../src/memory/policy.js';
import { admin, mountMemory, person } from './helpers.js';

const alice = person('u_alice', { orgId: 'org_acme', clearance: 'secret' });
const bob = person('u_bob', { orgId: 'org_acme', clearance: 'secret' });
const acmeAdmin = admin('admin_bob', { orgId: 'org_acme', clearance: 'secret' });

test('a written memory is readable, with the fields the data model requires', async () => {
  const { memory, dispose } = await mountMemory();
  const { status, record } = await memory.write({
    ownership: 'personal',
    content: '张三负责支付网关',
    type: 'decision',
    scope: 'project:apollo',
    agent: 'agent_1',
    source_ref: 'session:42',
    classification: 'internal',
  }, alice);

  assert.equal(status, 'active');
  const read = memory.read(record.id, alice);
  for (const field of ['owner', 'agent', 'scope', 'type', 'classification', 'source_ref',
    'valid_from', 'valid_to', 'created_by', 'approved_by']) {
    assert.ok(field in read, `missing ${field}`);
  }
  assert.equal(read.owner, 'u_alice');
  assert.equal(read.created_by, 'u_alice');
  assert.equal(read.approved_by, null);
  assert.equal(read.valid_to, null);
  assert.equal(read.content, '张三负责支付网关');
  await dispose();
});

test('a memory can be edited and deleted by the person who owns it', async () => {
  const { memory, dispose } = await mountMemory();
  const { record } = await memory.write({ ownership: 'personal', content: '张三负责支付网关' }, alice);

  const edited = await memory.update(record.id, { content: '张三负责支付网关的限流策略' }, alice);
  assert.equal(edited.status, 'active');
  assert.equal(memory.read(edited.record.id, alice).content, '张三负责支付网关的限流策略');

  assert.equal(await memory.delete(edited.record.id, alice), true);
  assert.equal(memory.read(edited.record.id, alice, { includeInvalid: false }), undefined);
  assert.equal(memory.read(edited.record.id, alice).content, '张三负责支付网关的限流策略');
  await dispose();
});

test('a memory nobody can see reads the same as a memory that does not exist', async () => {
  const { memory, dispose } = await mountMemory();
  const { record } = await memory.write({ ownership: 'personal', content: '张三的私事' }, alice);
  assert.equal(memory.read(record.id, bob), undefined);
  assert.equal(memory.read('mem_missing', bob), undefined);
  // Not even the shape of the answer differs.
  assert.deepEqual(Object.keys(memory.read(record.id, bob) ?? {}), Object.keys(memory.read('mem_x', bob) ?? {}));
  await dispose();
});

test('a viewer is required for every read path', async () => {
  const { memory, dispose } = await mountMemory();
  const { record } = await memory.write({ ownership: 'personal', content: '张三' }, alice);
  assert.throws(() => memory.read(record.id, undefined), MemoryPolicyError);
  assert.throws(() => memory.search('张三', null), MemoryPolicyError);
  assert.throws(() => memory.list({}), MemoryPolicyError);
  await dispose();
});

test('trust gates the write: managed may self-write internal, and nothing above', async () => {
  const { memory, dispose } = await mountMemory();
  const internal = await memory.write(
    { ownership: 'organizational', content: '网关限流阈值是 1000', classification: 'internal' },
    alice,
  );
  assert.equal(internal.status, 'active');
  assert.equal(internal.record.approved_by, null);

  const secret = await memory.write(
    { ownership: 'organizational', content: '并购预算底线三千万', classification: 'secret' },
    alice,
  );
  assert.equal(secret.status, 'pending');
  assert.equal(secret.record, null);
  assert.equal(secret.pending.record.classification, 'secret');
  assert.equal(secret.pending.requested_by, 'u_alice');
  assert.equal(secret.pending.trust, 'managed');
  // Nothing became memory: the queue is not a store.
  assert.equal(memory.status().records, 1);
  assert.deepEqual(memory.search('并购预算', alice).hits, []);
  await dispose();
});

test('an unmanaged harness cannot self-write even a public memory', async () => {
  const { memory, dispose } = await mountMemory();
  const unmanaged = person('u_alice', { orgId: 'org_acme', trust: 'unmanaged' });
  const result = await memory.write(
    { ownership: 'organizational', content: '公开的值班表', classification: 'public' },
    unmanaged,
  );
  assert.equal(result.status, 'pending');
  assert.match(result.reason, /human/);
  assert.equal(memory.status().records, 0);
  await dispose();
});

test('the default classification is internal, never public', async () => {
  const { memory, dispose } = await mountMemory();
  const { record } = await memory.write({ ownership: 'organizational', content: '网关限流阈值' }, alice);
  assert.equal(record.classification, 'internal');
  await dispose();
});

test('approving a queued write makes it memory and records who approved it', async () => {
  const { memory, dispose } = await mountMemory();
  const queued = await memory.write(
    { ownership: 'organizational', content: '并购预算底线三千万', classification: 'secret' },
    alice,
  );
  const approved = await memory.approvePending(queued.pending.id, acmeAdmin);

  assert.equal(approved.status, 'active');
  assert.equal(approved.record.approved_by, 'admin_bob');
  assert.equal(approved.record.created_by, 'u_alice', 'the author is not rewritten by the approval');
  assert.equal(approved.pending.status, 'approved');
  assert.equal(approved.pending.decided_by, 'admin_bob');
  assert.equal(memory.read(approved.record.id, alice).classification, 'secret');
  assert.equal(memory.search('并购预算', alice).hits.length, 1);
  await dispose();
});

test('a queued write can only be decided once, and only by someone allowed to', async () => {
  const { memory, dispose } = await mountMemory();
  const queued = await memory.write(
    { ownership: 'organizational', content: '并购预算底线三千万', classification: 'secret' },
    alice,
  );
  await assert.rejects(() => memory.approvePending(queued.pending.id, bob), MemoryNotFoundError);
  await assert.rejects(() => memory.rejectPending(queued.pending.id, alice), MemoryNotFoundError);
  await memory.approvePending(queued.pending.id, acmeAdmin);
  await assert.rejects(() => memory.approvePending(queued.pending.id, acmeAdmin), MemoryNotFoundError);
  await assert.rejects(() => memory.rejectPending(queued.pending.id, acmeAdmin), MemoryNotFoundError);
  await dispose();
});

test('listing shows active memory newest first and can include history', async () => {
  const { memory, dispose } = await mountMemory();
  const first = await memory.write({ ownership: 'personal', content: '第一条' }, alice);
  const second = await memory.write({ ownership: 'personal', content: '第二条' }, alice);
  const third = await memory.write({ ownership: 'personal', content: '第三条' }, alice);
  await memory.delete(second.record.id, alice);

  assert.deepEqual(memory.list(alice).map(entry => entry.record.id), [third.record.id, first.record.id]);
  assert.equal(memory.list(alice, { includeInvalid: true }).length, 3);
  assert.equal(memory.list(alice, { limit: 1 }).length, 1);
  await dispose();
});

test('malformed writes are refused before anything is stored', async () => {
  const { memory, dispose } = await mountMemory();
  const invalid = [
    [{ ownership: 'personal' }, 'content'],
    [{ ownership: 'personal', content: '   ' }, 'content'],
    [{ ownership: 'personal', content: 42 }, 'content'],
    [{ ownership: 'personal', content: 'x', classification: 'top-secret' }, 'classification'],
    [{ ownership: 'personal', content: 'x', scope: '' }, 'scope'],
    [{ ownership: 'personal', content: 'x', type: 7 }, 'type'],
    [{ ownership: 'personal', content: 'x', agent: 7 }, 'agent'],
    [{ ownership: 'personal', content: 'x', source_ref: 7 }, 'source_ref'],
  ];
  for (const [input, field] of invalid) {
    await assert.rejects(() => memory.write(input, alice), MemoryInputError, field);
  }
  await assert.rejects(() => memory.write(null, alice), MemoryInputError);
  await assert.rejects(() => memory.write({ ownership: 'personal', content: 'x' }, undefined), MemoryPolicyError);
  assert.equal(memory.status().records, 0);
  assert.equal(memory.status().pending, 0);
  await dispose();
});

test('malformed edits are refused, including unknown fields', async () => {
  const { memory, dispose } = await mountMemory();
  const { record } = await memory.write({ ownership: 'personal', content: '张三' }, alice);
  await assert.rejects(() => memory.update(record.id, { content: '' }, alice), MemoryInputError);
  await assert.rejects(() => memory.update(record.id, { classification: 'nope' }, alice), MemoryInputError);
  await assert.rejects(() => memory.update(record.id, { unknown: 'x' }, alice), MemoryInputError);
  await assert.rejects(() => memory.update(record.id, null, alice), MemoryInputError);
  await assert.rejects(() => memory.update('mem_missing', { content: 'x' }, alice), MemoryNotFoundError);
  // A refused edit leaves the record exactly as it was.
  assert.equal(memory.read(record.id, alice).content, '张三');
  assert.equal(memory.read(record.id, alice).valid_to, null);
  await dispose();
});

test('an invalid ownership filter is an error, not a silent full scan', async () => {
  const { memory, dispose } = await mountMemory();
  await memory.write({ ownership: 'personal', content: '张三' }, alice);
  assert.throws(() => memory.search('张三', alice, { ownership: 'team' }), MemoryInputError);
  assert.throws(() => memory.list(alice, { ownership: 'team' }), MemoryInputError);
  await dispose();
});

test('a person with no memory and no org gets an empty, well-formed answer', async () => {
  const { memory, dispose } = await mountMemory();
  const stranger = person('u_stranger');
  assert.deepEqual(memory.search('张三', stranger).hits, []);
  assert.deepEqual(memory.list(stranger), []);
  await dispose();
});
