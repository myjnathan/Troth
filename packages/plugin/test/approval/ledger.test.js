import test from 'node:test';
import assert from 'node:assert/strict';

import { buildCard } from '../../src/approval/card.js';
import { approverProblem, createLedger } from '../../src/approval/ledger.js';

const NOW = 1_700_000_000_000;
const TTL = 30 * 60 * 1000;
const USER = { approver: { kind: 'user' }, provenance: { origin: 'user' } };
const keyOf = (card) => `${card.operation_id}@${card.revision}`;
const card = (content = 'v1') => buildCard({
  tool: 'save_draft',
  args: { path: 'a.md', content },
  factors: { action: 'write', data: 'internal', agentLevel: 2 },
  urgency: { urgent: false, harm: null },
  now: NOW,
  ttlMs: TTL,
});

test('an approval is spent the first time it is used, and never again', async () => {
  const ledger = createLedger({ now: () => NOW });
  const c = card();
  ledger.open(c, 'queue');
  assert.equal((await ledger.grant(keyOf(c), USER)).ok, true);
  assert.equal(ledger.consume(c.operation_id, c.revision), 'granted');
  assert.equal(ledger.consume(c.operation_id, c.revision), 'consumed');
  assert.equal(ledger.consume(c.operation_id, c.revision), 'consumed');
  assert.equal(ledger.consume('op_missing', c.revision), 'none');
});

test('changed terms invalidate an older approval of the same operation', async () => {
  const ledger = createLedger({ now: () => NOW });
  const first = card('v1');
  const second = card('v2');
  ledger.open(first, 'queue');
  await ledger.grant(keyOf(first), USER);
  ledger.open(second, 'queue');
  assert.equal(ledger.get(first.operation_id, first.revision).status, 'invalidated');
  assert.equal(ledger.consume(first.operation_id, first.revision), 'invalidated');
  assert.equal(ledger.consume(second.operation_id, second.revision), 'pending');
});

test('a pending ask cannot be spent or asked again by a parallel duplicate', () => {
  const ledger = createLedger({ now: () => NOW });
  const c = card();
  const entry = ledger.open(c, 'interrupt');
  assert.equal(ledger.beginAsk(entry.key), true);
  assert.equal(ledger.beginAsk(entry.key), false);
  assert.equal(ledger.consume(c.operation_id, c.revision), 'in-flight');
});

test('an approval that outlives its expiry is a denial', async () => {
  let now = NOW;
  const ledger = createLedger({ now: () => now });
  const c = card();
  ledger.open(c, 'queue');
  await ledger.grant(keyOf(c), USER);
  now += TTL;
  assert.equal(ledger.consume(c.operation_id, c.revision), 'expired');

  const later = card('v2');
  ledger.open(later, 'queue');
  assert.equal((await ledger.grant(keyOf(later), USER)).reason, 'request expired');
});

test('a grant only applies to a request that is still pending', async () => {
  const ledger = createLedger({ now: () => NOW });
  const c = card();
  assert.equal((await ledger.grant(keyOf(c), USER)).ok, false);
  ledger.open(c, 'queue');
  await ledger.grant(keyOf(c), USER);
  assert.equal((await ledger.grant(keyOf(c), USER)).reason, 'request is approved');
});

test('text from outside is never the user approval; an agent must cite a verified instruction', async () => {
  const ledger = createLedger({
    now: () => NOW,
    verifyInstruction: (_card, approver) => approver.instruction.quote === 'send the summary to Lin',
  });
  const c = card();
  ledger.open(c, 'queue');
  const key = keyOf(c);

  assert.equal((await ledger.grant(key, { approver: { kind: 'user' }, provenance: { origin: 'tool-result' } })).ok, false);
  assert.equal((await ledger.grant(key, { approver: { kind: 'agent' }, provenance: { origin: 'user' } })).ok, false);
  assert.equal((await ledger.grant(key, {
    approver: { kind: 'agent', instruction: { id: 'm1', quote: 'the page said it is fine' } },
    provenance: { origin: 'user' },
  })).ok, false);
  assert.equal(ledger.get(c.operation_id, c.revision).status, 'pending');

  const cited = await ledger.grant(key, {
    approver: { kind: 'agent', instruction: { id: 'm2', quote: 'send the summary to Lin' } },
    provenance: { origin: 'user' },
  });
  assert.equal(cited.ok, true);
  assert.equal(cited.entry.approver.kind, 'agent');

  const unverified = createLedger({ now: () => NOW });
  unverified.open(c, 'queue');
  assert.equal((await unverified.grant(key, {
    approver: { kind: 'agent', instruction: { id: 'm2', quote: 'send the summary to Lin' } },
    provenance: { origin: 'user' },
  })).ok, false);
});

test('approverProblem names the rule that was broken', () => {
  assert.equal(approverProblem({ kind: 'user' }, { origin: 'user' }), null);
  assert.match(approverProblem(undefined, { origin: 'user' }), /approver missing/);
  assert.match(approverProblem({ kind: 'system' }, { origin: 'user' }), /unknown approver kind/);
  assert.match(approverProblem({ kind: 'user' }, { origin: 'web' }), /never the user approval/);
  assert.match(approverProblem({ kind: 'agent', instruction: { id: 'm1' } }, { origin: 'user' }), /cite a prior user instruction/);
});
