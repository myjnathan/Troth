/**
 * Policy: trust levels, the classification lattice, ownership and visibility.
 *
 * Source: written for Troth's test suite. No third-party code adapted.
 *
 * These are the rules that decide whether the product can exist at all, so they are tested
 * without a database — a rule that only holds when the SQL happens to agree is not a rule.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CLASSIFICATIONS,
  MemoryPolicyError,
  TRUST_LEVELS,
  canApprove,
  canRead,
  canSeePending,
  classificationsUpTo,
  decideWrite,
  rankOf,
  requireViewer,
  resolveOwner,
} from '../../src/memory/policy.js';

const personalRecord = (owner, classification = 'secret') => ({
  ownership: 'personal', owner, classification,
});
const orgRecord = (owner, classification) => ({
  ownership: 'organizational', owner, classification,
});

test('classification is an ordered lattice and an unknown value is an error', () => {
  assert.deepEqual([...CLASSIFICATIONS], ['public', 'internal', 'confidential', 'secret']);
  assert.ok(rankOf('public') < rankOf('internal'));
  assert.ok(rankOf('internal') < rankOf('confidential'));
  assert.ok(rankOf('confidential') < rankOf('secret'));
  assert.throws(() => rankOf('top-secret'), MemoryPolicyError);
  assert.deepEqual(classificationsUpTo('internal'), ['public', 'internal']);
  assert.deepEqual(classificationsUpTo('secret'), [...CLASSIFICATIONS]);
});

test('a managed writer may self-write up to internal, and nothing above it', () => {
  assert.equal(decideWrite({ trust: 'managed', classification: 'public' }).status, 'active');
  assert.equal(decideWrite({ trust: 'managed', classification: 'internal' }).status, 'active');
  assert.equal(decideWrite({ trust: 'managed', classification: 'confidential' }).status, 'pending');
  assert.equal(decideWrite({ trust: 'managed', classification: 'secret' }).status, 'pending');
});

test('an unmanaged harness cannot self-write anything', () => {
  for (const classification of CLASSIFICATIONS) {
    const decision = decideWrite({ trust: 'unmanaged', classification });
    assert.equal(decision.status, 'pending', classification);
    assert.match(decision.reason, /human/);
  }
});

test('an unknown trust level is refused rather than treated as the weakest one', () => {
  assert.throws(() => decideWrite({ trust: 'root', classification: 'public' }), MemoryPolicyError);
  assert.deepEqual([...TRUST_LEVELS], ['unmanaged', 'managed']);
});

test('a viewer without a viewer is refused; every default is the denying one', () => {
  assert.throws(() => requireViewer(null), MemoryPolicyError);
  assert.throws(() => requireViewer('u_alice'), MemoryPolicyError);
  assert.throws(() => requireViewer({}), MemoryPolicyError);
  const viewer = requireViewer({ id: 'u_alice' });
  assert.equal(viewer.trust, 'unmanaged');
  assert.equal(viewer.clearance, 'public');
  assert.equal(viewer.role, 'person');
  assert.equal(viewer.personalOwner, undefined);
  assert.equal(viewer.orgId, undefined);
});

test('viewer fields are validated', () => {
  assert.throws(() => requireViewer({ id: '' }), MemoryPolicyError);
  assert.throws(() => requireViewer({ id: 'u', role: 'root' }), MemoryPolicyError);
  assert.throws(() => requireViewer({ id: 'u', trust: 'root' }), MemoryPolicyError);
  assert.throws(() => requireViewer({ id: 'u', clearance: 'nope' }), MemoryPolicyError);
  assert.throws(() => requireViewer({ id: 'u', orgId: '' }), MemoryPolicyError);
  assert.throws(() => requireViewer({ id: 'u', personalOwner: 7 }), MemoryPolicyError);
});

test('the owner of a write is derived from the viewer, never taken from the request', () => {
  const alice = requireViewer({ id: 'u_alice', personalOwner: 'u_alice', orgId: 'org_acme' });
  assert.equal(resolveOwner('personal', alice), 'u_alice');
  assert.equal(resolveOwner('organizational', alice), 'org_acme');

  const adminViewer = requireViewer({ id: 'admin_bob', role: 'admin', orgId: 'org_acme' });
  assert.equal(resolveOwner('organizational', adminViewer), 'org_acme');
  assert.throws(() => resolveOwner('personal', adminViewer), MemoryPolicyError);

  const loner = requireViewer({ id: 'u_carol', personalOwner: 'u_carol' });
  assert.throws(() => resolveOwner('organizational', loner), MemoryPolicyError);

  assert.throws(() => resolveOwner('team', alice), MemoryPolicyError);
});

test('personal memory is readable only by the person it belongs to', () => {
  const alice = requireViewer({ id: 'u_alice', personalOwner: 'u_alice', orgId: 'org_acme', clearance: 'secret' });
  const bob = requireViewer({ id: 'u_bob', personalOwner: 'u_bob', orgId: 'org_acme', clearance: 'secret' });
  const aliceAdmin = requireViewer({ id: 'admin_bob', role: 'admin', orgId: 'org_acme', clearance: 'secret' });
  const orgOnly = requireViewer({ id: 'svc_1', orgId: 'org_acme', clearance: 'secret' });

  assert.equal(canRead(personalRecord('u_alice'), alice), true);
  assert.equal(canRead(personalRecord('u_alice'), bob), false);
  assert.equal(canRead(personalRecord('u_alice'), aliceAdmin), false);
  assert.equal(canRead(personalRecord('u_alice'), orgOnly), false);
});

test('an admin who happens to share the owner id still cannot read personal memory', () => {
  // Access comes from `personalOwner` — the explicit "I am reading as this person" — not from
  // the id, so an administrator account named after an employee gains nothing.
  const adminViewer = requireViewer({ id: 'u_alice', role: 'admin', orgId: 'org_acme', clearance: 'secret' });
  assert.equal(canRead(personalRecord('u_alice'), adminViewer), false);
});

test('personal memory ignores clearance: a label on your own memory must not hide it', () => {
  const alice = requireViewer({ id: 'u_alice', personalOwner: 'u_alice', clearance: 'public' });
  assert.equal(canRead(personalRecord('u_alice', 'secret'), alice), true);
});

test('organizational memory needs membership and clearance', () => {
  const member = requireViewer({ id: 'u_alice', orgId: 'org_acme', clearance: 'internal' });
  const outsider = requireViewer({ id: 'u_bob', orgId: 'org_other', clearance: 'secret' });
  const cleared = requireViewer({ id: 'u_carol', orgId: 'org_acme', clearance: 'confidential' });

  assert.equal(canRead(orgRecord('org_acme', 'internal'), member), true);
  assert.equal(canRead(orgRecord('org_acme', 'public'), member), true);
  assert.equal(canRead(orgRecord('org_acme', 'confidential'), member), false);
  assert.equal(canRead(orgRecord('org_acme', 'confidential'), cleared), true);
  assert.equal(canRead(orgRecord('org_acme', 'internal'), outsider), false);
  assert.equal(canRead(orgRecord('org_acme', 'public'), requireViewer({ id: 'u_x' })), false);
});

test('an ownership this build does not know is never readable', () => {
  const viewer = requireViewer({ id: 'u_alice', personalOwner: 'u_alice', orgId: 'org_acme', clearance: 'secret' });
  assert.equal(canRead({ ownership: 'team', owner: 'u_alice', classification: 'public' }, viewer), false);
  assert.equal(canRead(null, viewer), false);
  assert.equal(canRead('text', viewer), false);
});

test('a queued personal write is decided by its owner and nobody else', () => {
  const alice = requireViewer({ id: 'u_alice', personalOwner: 'u_alice', orgId: 'org_acme' });
  const bob = requireViewer({ id: 'u_bob', personalOwner: 'u_bob', orgId: 'org_acme' });
  const adminViewer = requireViewer({ id: 'admin_bob', role: 'admin', orgId: 'org_acme', clearance: 'secret' });
  const entry = { status: 'pending', requested_by: 'u_alice', record: personalRecord('u_alice', 'internal') };

  assert.equal(canApprove(entry, alice), true);
  assert.equal(canApprove(entry, bob), false);
  assert.equal(canApprove(entry, adminViewer), false);
});

test('a queued organizational write is decided by an admin of that org who can read it', () => {
  const entry = { status: 'pending', requested_by: 'u_alice', record: orgRecord('org_acme', 'confidential') };
  const adminViewer = requireViewer({ id: 'admin_bob', role: 'admin', orgId: 'org_acme', clearance: 'secret' });
  const lowAdmin = requireViewer({ id: 'admin_low', role: 'admin', orgId: 'org_acme', clearance: 'internal' });
  const otherAdmin = requireViewer({ id: 'admin_other', role: 'admin', orgId: 'org_other', clearance: 'secret' });
  const member = requireViewer({ id: 'u_alice', orgId: 'org_acme', clearance: 'secret' });

  assert.equal(canApprove(entry, adminViewer), true);
  // An admin whose clearance does not cover the record cannot approve what they cannot read.
  assert.equal(canApprove(entry, lowAdmin), false);
  assert.equal(canApprove(entry, otherAdmin), false);
  assert.equal(canApprove(entry, member), false);
});

test('the queue shows a requester their own entry and an approver the ones they decide', () => {
  const entry = { status: 'pending', requested_by: 'u_alice', record: orgRecord('org_acme', 'internal') };
  const alice = requireViewer({ id: 'u_alice', orgId: 'org_acme', clearance: 'internal' });
  const bob = requireViewer({ id: 'u_bob', orgId: 'org_acme', clearance: 'internal' });
  const adminViewer = requireViewer({ id: 'admin_bob', role: 'admin', orgId: 'org_acme', clearance: 'internal' });

  assert.equal(canSeePending(entry, alice), true);
  assert.equal(canSeePending(entry, bob), false);
  assert.equal(canSeePending(entry, adminViewer), true);
  assert.equal(canSeePending({ ...entry, status: 'approved' }, alice), false);
});
