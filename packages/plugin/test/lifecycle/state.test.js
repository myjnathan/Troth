import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  DEFAULT_AUTHORIZED_SOURCES,
  applyEvent,
  authorizes,
  closeTask,
  createState,
  normalizeReport,
  openTask,
} from '../../src/lifecycle/state.js';
import { REPORT_TOOL, START_TASK_TOOL } from '../../src/lifecycle/names.js';

let seq = 0;
function event(type, data) {
  return { type, seq: seq++, time: 0, data };
}

function startTurn(state, turn = 1) {
  applyEvent(state, event('turn/start', { turn }));
}

function userSays(state, kind, text = 'do the thing') {
  applyEvent(state, event('user/message', {
    id: `m${seq}`,
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind },
  }));
}

function callToolEvent(state, callId, name, args = {}) {
  applyEvent(state, event('tool/call', { turn: 1, step: 1, callId, name, arguments: JSON.stringify(args) }));
}

function resultEvent(state, callId, { failed = false } = {}) {
  applyEvent(state, event('tool/result', {
    turn: 1,
    step: 1,
    message: { id: `r${callId}`, role: 'tool', content: [], source: { kind: 'tool', callId }, toolCallId: callId, isError: failed },
    ...failed ? { error: { name: 'Error', code: 'X' } } : {},
  }));
}

test('a person\'s message opens a task; an agent\'s relay does not', () => {
  const state = createState();
  startTurn(state);
  userSays(state, 'subagent-settled');
  assert.equal(state.task, null, 'another agent\'s result is not the person\'s consent');

  userSays(state, 'user', '整理这份周报');
  assert.equal(state.task?.openedBy, 'user');
  assert.equal(state.task?.title, '整理这份周报');
  assert.equal(state.counters.tasks, 1);
});

test('every default authorized source is the person, or a run the person scheduled', () => {
  const state = createState();
  for (const kind of DEFAULT_AUTHORIZED_SOURCES) assert.equal(authorizes(state, kind), true);
  for (const kind of ['agent-message', 'subagent-settled', 'goal', 'troth-lifecycle', 'runtime-context']) {
    assert.equal(authorizes(state, kind), false, kind);
  }
});

test('a delegated session acts on its parent\'s authorization', () => {
  const state = createState({ delegated: true });
  startTurn(state);
  userSays(state, 'agent-message');
  assert.equal(state.task?.openedBy, 'agent-message');
});

test('steps inside a task count as work; this subsystem\'s own tools do not', () => {
  const state = createState();
  startTurn(state);
  userSays(state, 'user');
  callToolEvent(state, 'c1', 'read');
  callToolEvent(state, 'c2', 'write');
  callToolEvent(state, 'c3', 'troth_status');
  assert.equal(state.task?.workCalls, 2);
});

test('a successful report closes the task; a rejected one leaves it open', () => {
  const state = createState();
  startTurn(state);
  userSays(state, 'user');

  callToolEvent(state, 'c1', REPORT_TOOL, { status: 'done', summary: 'x' });
  resultEvent(state, 'c1', { failed: true });
  assert.notEqual(state.task, null, 'a rejected report does not close the task');

  callToolEvent(state, 'c2', REPORT_TOOL, { status: 'done', summary: 'done the thing' });
  resultEvent(state, 'c2');
  assert.equal(state.task, null);
  assert.equal(state.lastTask?.outcome.kind, 'report');
  assert.equal(state.lastTask?.outcome.report.summary, 'done the thing');
  assert.equal(state.turnReported, true);
  assert.equal(state.counters.reports, 1);
});

test('a new task exists only after an approved start call', () => {
  const state = createState();
  startTurn(state);

  callToolEvent(state, 'c1', START_TASK_TOOL, { title: 'next thing' });
  resultEvent(state, 'c1', { failed: true });
  assert.equal(state.task, null, 'a denied start grants nothing');

  callToolEvent(state, 'c2', START_TASK_TOOL, { title: 'next thing' });
  resultEvent(state, 'c2');
  assert.equal(state.task?.openedBy, 'approval');
  assert.equal(state.task?.title, 'next thing');
});

test('the same event folded twice changes nothing', () => {
  const state = createState();
  startTurn(state);
  const message = event('user/message', {
    id: 'm1',
    role: 'user',
    content: [{ type: 'text', text: 'go' }],
    source: { kind: 'user' },
  });
  applyEvent(state, message);
  applyEvent(state, message);
  assert.equal(state.counters.tasks, 1);
});

test('a new turn forgets the previous turn\'s facts but not its open task', () => {
  const state = createState();
  startTurn(state, 1);
  userSays(state, 'user');
  applyEvent(state, event('assistant/message', {
    turn: 1,
    step: 1,
    message: { id: 'a1', role: 'assistant', content: [{ type: 'text', text: 'ok' }], source: { kind: 'model' } },
    stream: [],
  }));
  assert.equal(state.turnText, 'ok');

  startTurn(state, 2);
  assert.equal(state.turnText, '');
  assert.equal(state.turnActivity, 0);
  assert.equal(state.turnReported, false);
  assert.notEqual(state.task, null, 'an unreported task survives its turn');
});

test('a turn that ends leaves the open task open: the obligation outlives the turn', () => {
  const state = createState();
  startTurn(state);
  userSays(state, 'user');
  applyEvent(state, event('turn/end', { turn: 1, reason: { kind: 'error', error: { message: 'boom', code: 'X' } } }));
  assert.equal(state.turnOpen, false);
  assert.notEqual(state.task, null);
});

test('closeTask records what the person was told', () => {
  const state = createState();
  openTask(state, { id: 't', title: 't', openedBy: 'user' });
  const closed = closeTask(state, { kind: 'answer', text: 'here you go' });
  assert.equal(closed?.outcome.kind, 'answer');
  assert.equal(state.task, null);
  assert.equal(state.lastTask, closed);
  assert.equal(state.turnReported, true);
});

test('a report is bounded and never carries an unknown status', () => {
  const report = normalizeReport({
    status: 'almost-done',
    summary: `  ${'x'.repeat(5000)}  `,
    changes: ['a', 42, '  ', 'b'],
    needsUser: null,
  });
  assert.equal(report.status, 'done');
  assert.equal(report.summary.length, 4000);
  assert.deepEqual(report.changes, ['a', 'b']);
  assert.equal(report.needsUser, '');
  assert.equal(report.next, '');
});
