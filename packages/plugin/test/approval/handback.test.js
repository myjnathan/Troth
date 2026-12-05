/**
 * Handback tools must never be denied.
 *
 * Regression guard for a defect found by installing the plugin into a live profile: with no
 * classification rules, every tool scored `beyond` and was handed back — including
 * `troth_report_done`, which is how the agent reports completion. The agent could neither
 * continue nor tell the user why. A fail-closed gate that traps the agent is not safety.
 *
 * These tests pin the exemption so a later change to the classification table cannot quietly
 * reintroduce it.
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { createGate } from '../../src/approval/gate.js';

/** A ctx with no approval service: reaching `askHuman` would fail, proving we never got there. */
function bareCtx() {
  return { get: () => undefined, logger: undefined };
}

/** Records what the gate returned instead of running the tool. */
function exec(name, args = {}) {
  return { name, arguments: args, agent: { id: 'agent-1' } };
}

test('troth_report_done is allowed with zero classification rules', async () => {
  const gate = createGate(bareCtx(), {});
  const outcome = await gate.preExecute(exec('troth_report_done', { status: 'done' }), () => ({
    kind: 'allow',
  }));
  assert.equal(outcome.kind, 'allow', 'reporting completion must never be denied');
});

test('ask_user_question is allowed with zero classification rules', async () => {
  const gate = createGate(bareCtx(), {});
  const outcome = await gate.preExecute(exec('ask_user_question', { question: 'which one?' }), () => ({
    kind: 'allow',
  }));
  assert.equal(outcome.kind, 'allow', 'asking the person must never be denied');
});

test('an unclassified work tool is still handed back', async () => {
  const gate = createGate(bareCtx(), {});
  const outcome = await gate.preExecute(exec('delete_everything'), () => ({ kind: 'allow' }));
  assert.equal(outcome.kind, 'deny');
  assert.match(outcome.reason, /outside what this agent may do/);
});

test('troth_start_task is queued, never handed back', async () => {
  const gate = createGate(bareCtx(), {});
  const outcome = await gate.preExecute(exec('troth_start_task', { subject: 'next thing' }), () => ({
    kind: 'allow',
  }));
  // Queued means denied-with-a-request: the person decides, the agent is not trapped.
  assert.equal(outcome.kind, 'deny');
  assert.match(outcome.reason, /Queued for the user/);
  assert.doesNotMatch(outcome.reason, /do not route around the gate/, 'must not be a handback');
});

test('the queue holds the start-task request so it is visible to the person', async () => {
  const gate = createGate(bareCtx(), {});
  await gate.preExecute(exec('troth_start_task', { subject: 'next thing' }), () => ({ kind: 'allow' }));
  const pending = gate.queue.list();
  assert.equal(pending.length, 1);
  assert.equal(pending[0].route, 'queue');
});

test('an approved start-task request is granted exactly once', async () => {
  const gate = createGate(bareCtx(), {});
  await gate.preExecute(exec('troth_start_task', { subject: 'x' }), () => ({ kind: 'allow' }));

  // Read the identity from the queue rather than parsing the denial text: the text is written
  // for a person, and a test that scrapes it breaks the moment the wording improves.
  const [{ operation_id, revision }] = gate.queue.list();

  const resolved = await gate.queue.resolve({
    operation_id,
    revision,
    decision: 'approve',
    approver: { kind: 'user' },
    // The ledger refuses a grant without provenance: text from outside is never the user's
    // approval, so an approval must say which trusted surface carried it.
    provenance: { origin: 'user', via: 'queue' },
  });
  assert.equal(resolved.ok, true);

  const first = await gate.preExecute(exec('troth_start_task', { subject: 'x' }), () => ({ kind: 'allow' }));
  assert.equal(first.kind, 'allow', 'the granted request runs');

  const second = await gate.preExecute(exec('troth_start_task', { subject: 'x' }), () => ({ kind: 'allow' }));
  assert.equal(second.kind, 'deny', 'a spent approval never runs twice');
  assert.match(second.reason, /already used once/);
});

test('a grant without provenance is refused', async () => {
  // The counterpart to the test above: an approval that cannot say where it came from is not
  // an approval. This is what stops a model from granting itself one.
  const gate = createGate(bareCtx(), {});
  await gate.preExecute(exec('troth_start_task', { subject: 'x' }), () => ({ kind: 'allow' }));
  const [{ operation_id, revision }] = gate.queue.list();

  const refused = await gate.queue.resolve({
    operation_id,
    revision,
    decision: 'approve',
    approver: { kind: 'user' },
  });
  assert.equal(refused.ok, false);
  assert.match(refused.reason, /never the user approval/);

  const stillPending = await gate.preExecute(exec('troth_start_task', { subject: 'x' }), () => ({ kind: 'allow' }));
  assert.equal(stillPending.kind, 'deny', 'a refused grant runs nothing');
});

test('handback tools stay exempt even when a rule classifies them as beyond', async () => {
  // A misconfigured rule must not be able to lock the escape hatch. The exemption is not
  // overridable by configuration — it is what makes the handback usable.
  const gate = createGate(bareCtx(), {
    approval: { rules: [{ tool: 'troth_report_done', action: 'execute', data: 'restricted' }] },
  });
  const outcome = await gate.preExecute(exec('troth_report_done', { status: 'done' }), () => ({
    kind: 'allow',
  }));
  assert.equal(outcome.kind, 'allow', 'no rule may deny reporting completion');
});

test('interruption counting still sees handback tools', async () => {
  const gate = createGate(bareCtx(), {});
  await gate.preExecute(exec('troth_report_done', { status: 'done' }), () => ({ kind: 'allow' }));
  assert.equal(gate.stats().auto, 1);
  assert.equal(gate.stats().handbacks, 0);
});
