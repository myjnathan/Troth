/**
 * Ownership isolation: personal and organizational memory never bleed into each other.
 *
 * Source: written for Troth's test suite. No third-party code adapted.
 *
 * This is the precondition of the product (docs/REQUIREMENTS.md §5), so it is tested from three
 * angles: what a viewer can read, what a writer can create, and the physical separation that
 * makes a leak impossible rather than merely unlikely.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { PARTITIONS, buildSearchSql } from '../../src/memory/search.js';
import { MemoryPolicyError } from '../../src/memory/policy.js';
import { MemoryNotFoundError } from '../../src/memory/memory.js';
import { admin, mountMemory, person } from './helpers.js';

const alice = person('u_alice', { orgId: 'org_acme', clearance: 'secret' });
const bob = person('u_bob', { orgId: 'org_acme', clearance: 'secret' });
const carol = person('u_carol', { orgId: 'org_other', clearance: 'secret' });
const acmeAdmin = admin('admin_bob', { orgId: 'org_acme', clearance: 'secret' });

/** One shared sentence written on both sides, so only ownership can decide who sees what. */
const SHARED = '张三负责支付网关的限流策略';

async function seeded() {
  const mounted = await mountMemory();
  const { memory } = mounted;
  const personal = await memory.write({ ownership: 'personal', content: SHARED }, alice);
  const organizational = await memory.write(
    { ownership: 'organizational', content: SHARED, classification: 'internal' },
    alice,
  );
  return { ...mounted, personal: personal.record, organizational: organizational.record };
}

test('a person sees their own personal memory and nothing of another person', async () => {
  const { memory, dispose, personal, organizational } = await seeded();
  assert.equal(memory.read(personal.id, alice).id, personal.id);
  assert.equal(memory.read(personal.id, bob), undefined);
  // Bob is a member of the same org, so he does see the organizational row — and only that.
  assert.deepEqual(memory.search('张三', bob).hits.map(hit => hit.record.id), [organizational.id]);
  assert.deepEqual(memory.list(bob).map(entry => entry.record.id), [organizational.id]);
  await dispose();
});

test('an administrator of the org cannot read, search or list personal memory', async () => {
  const { memory, dispose, personal, organizational } = await seeded();
  assert.equal(memory.read(personal.id, acmeAdmin), undefined);
  const { hits } = memory.search('张三', acmeAdmin);
  assert.deepEqual(hits.map(hit => hit.record.id), [organizational.id]);
  assert.deepEqual(hits.map(hit => hit.record.ownership), ['organizational']);
  assert.deepEqual(memory.list(acmeAdmin).map(entry => entry.record.id), [organizational.id]);
  await dispose();
});

test('personal memory is invisible to a service account that only belongs to the org', async () => {
  const { memory, dispose, personal } = await seeded();
  const service = { id: 'svc_indexer', role: 'person', trust: 'managed', orgId: 'org_acme', clearance: 'secret' };
  assert.equal(memory.read(personal.id, service), undefined);
  assert.deepEqual(memory.search('支付网关', service).hits.map(hit => hit.record.ownership), ['organizational']);
  await dispose();
});

test('organizational memory is invisible outside its org', async () => {
  const { memory, dispose, organizational } = await seeded();
  assert.equal(memory.read(organizational.id, alice).id, organizational.id);
  assert.equal(memory.read(organizational.id, carol), undefined);
  assert.deepEqual(memory.search('张三', carol).hits, []);
  assert.deepEqual(memory.list(carol), []);
  await dispose();
});

test('the same sentence on both sides resolves to one row per viewer', async () => {
  const { memory, dispose, personal, organizational } = await seeded();
  const forAlice = memory.search('限流策略', alice, { limit: 50 }).hits.map(hit => hit.record.id).sort();
  assert.deepEqual(forAlice, [organizational.id, personal.id].sort());

  const personalOnly = memory.search('限流策略', alice, { ownership: 'personal' }).hits;
  assert.deepEqual(personalOnly.map(hit => hit.record.id), [personal.id]);

  const orgOnly = memory.search('限流策略', alice, { ownership: 'organizational' }).hits;
  assert.deepEqual(orgOnly.map(hit => hit.record.id), [organizational.id]);
  await dispose();
});

test('clearance separates organizational rows inside one org', async () => {
  const { memory, dispose } = await mountMemory();
  const low = person('u_low', { orgId: 'org_acme', clearance: 'internal' });
  const high = person('u_high', { orgId: 'org_acme', clearance: 'secret' });
  // A managed writer cannot self-write above internal, so the secret row arrives through the
  // queue — which is the gate working, not a workaround.
  const queued = await memory.write(
    { ownership: 'organizational', content: '并购预算的底线是三千万', classification: 'secret' },
    high,
  );
  assert.equal(queued.status, 'pending');
  const secret = (await memory.approvePending(queued.pending.id, acmeAdmin)).record;

  assert.equal(memory.read(secret.id, high).id, secret.id);
  assert.equal(memory.read(secret.id, low), undefined);
  assert.deepEqual(memory.search('并购预算', low).hits, []);
  assert.equal(memory.search('并购预算', high).hits.length, 1);
  await dispose();
});

test('ownership is decided at write time and cannot be edited afterwards', async () => {
  const { memory, dispose, personal } = await seeded();
  await assert.rejects(
    () => memory.update(personal.id, { ownership: 'organizational' }, alice),
    MemoryPolicyError,
  );
  await assert.rejects(() => memory.update(personal.id, { owner: 'org_acme' }, alice));
  assert.equal(memory.read(personal.id, alice).ownership, 'personal');
  await dispose();
});

test('a write cannot name someone else as the owner', async () => {
  const { memory, dispose } = await mountMemory();
  await assert.rejects(
    () => memory.write({ ownership: 'personal', content: '张三的私事', owner: 'u_bob' }, alice),
    MemoryPolicyError,
  );
  await assert.rejects(
    () => memory.write({ ownership: 'organizational', content: '别的公司', owner: 'org_other' }, alice),
    MemoryPolicyError,
  );
  assert.equal(memory.status().records, 0);
  await dispose();
});

test('writing personal memory requires a personal identity, and org memory an org', async () => {
  const { memory, dispose } = await mountMemory();
  await assert.rejects(
    () => memory.write({ ownership: 'personal', content: '张三的私事' }, acmeAdmin),
    MemoryPolicyError,
  );
  await assert.rejects(
    () => memory.write({ ownership: 'organizational', content: '公司的事' }, person('u_loner')),
    MemoryPolicyError,
  );
  await assert.rejects(
    () => memory.write({ ownership: 'team', content: '不明归属' }, alice),
    MemoryPolicyError,
  );
  assert.equal(memory.status().records, 0);
  await dispose();
});

test('the two ownerships live in physically separate tables', () => {
  assert.notEqual(PARTITIONS.personal.content, PARTITIONS.organizational.content);
  assert.notEqual(PARTITIONS.personal.fts, PARTITIONS.organizational.fts);
  const personal = buildSearchSql('personal', { acl: { owner: 'u_alice' }, match: '"张三"' }).sql;
  const organizational = buildSearchSql('organizational', {
    acl: { owner: 'org_acme', clearance: 'secret' },
    match: '"张三"',
  }).sql;
  assert.doesNotMatch(personal, /org_memories|org_fts/);
  assert.doesNotMatch(organizational, /personal_memories|personal_fts/);
});

test('an index row cannot cross partitions: ownership is immutable, so a rebuild keeps sides apart', async () => {
  const { memory, dispose, personal, organizational } = await seeded();
  memory.rebuildIndex();
  const { hits } = memory.search('张三', alice, { limit: 50 });
  const byId = new Map(hits.map(hit => [hit.record.id, hit.record.ownership]));
  assert.equal(byId.get(personal.id), 'personal');
  assert.equal(byId.get(organizational.id), 'organizational');
  await dispose();
});

test('the approval queue is isolated too', async () => {
  const { memory, dispose } = await mountMemory();
  const unmanaged = person('u_alice', { orgId: 'org_acme', trust: 'unmanaged' });
  const personalPending = await memory.write({ ownership: 'personal', content: '张三的私事' }, unmanaged);
  const orgPending = await memory.write(
    { ownership: 'organizational', content: '公司的机密', classification: 'secret' },
    unmanaged,
  );
  assert.equal(personalPending.status, 'pending');
  assert.equal(orgPending.status, 'pending');

  // The admin sees only the org entry — and cannot decide Alice's personal one.
  assert.deepEqual(memory.listPending(acmeAdmin).map(entry => entry.id), [orgPending.pending.id]);
  await assert.rejects(
    () => memory.approvePending(personalPending.pending.id, acmeAdmin),
    MemoryNotFoundError,
  );
  // Bob sees neither; Alice sees both of her own.
  assert.deepEqual(memory.listPending(bob), []);
  assert.deepEqual(
    memory.listPending(unmanaged).map(entry => entry.id).sort(),
    [orgPending.pending.id, personalPending.pending.id].sort(),
  );
  // And a personal entry can only be decided by its owner.
  await assert.rejects(
    () => memory.approvePending(personalPending.pending.id, bob),
    MemoryNotFoundError,
  );
  const approved = await memory.approvePending(personalPending.pending.id, alice);
  assert.equal(approved.record.ownership, 'personal');
  assert.equal(approved.record.approved_by, 'u_alice');
  assert.equal(memory.read(approved.record.id, bob), undefined);
  await dispose();
});
