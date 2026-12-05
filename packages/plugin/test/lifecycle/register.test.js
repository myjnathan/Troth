import assert from 'node:assert/strict';
import { test } from 'node:test';

import { register } from '../../src/lifecycle/index.js';
import { textOf } from '../../src/lifecycle/messages.js';
import {
  assistantMessage,
  commit,
  createFakeAgent,
  createFakeHost,
  flush,
  userMessage,
} from './helpers/fake-host.js';

function setup(config = {}, services = {}) {
  const fake = createFakeHost({ services });
  const agent = createFakeAgent();
  const dispose = register(fake.host, config);
  fake.emit('agent/created', { agent, source: 'startup' });
  return { ...fake, agent, dispose };
}

const personAsks = (host, agent, text, kind = 'user') =>
  commit(host, agent, 'user/message', userMessage(text, kind));

const assistantSays = (host, agent, text) =>
  commit(host, agent, 'assistant/message', { turn: 1, step: 1, message: assistantMessage(text), stream: [] });

const toolCall = (host, agent, callId, name, args = {}) =>
  commit(host, agent, 'tool/call', { turn: 1, step: 1, callId, name, arguments: JSON.stringify(args) });

const toolResult = (host, agent, callId) =>
  commit(host, agent, 'tool/result', {
    turn: 1,
    step: 1,
    message: { id: `r-${callId}`, role: 'tool', content: [], source: { kind: 'tool', callId }, toolCallId: callId },
  });

const endTurn = (host, agent, reason) => commit(host, agent, 'turn/end', { turn: 1, reason });

const turnStopping = (host, agent, aborted = false) =>
  host.serial('agent/turn-stopping', { agent, turn: 1, signal: { aborted } });

const preStep = (host, agent, messages) =>
  host.waterfall(
    'agent/pre-step',
    { agent, messages, turn: 1, step: 1, signal: { aborted: false }, modelSelection: { provider: 'p', model: 'm' } },
    () => ({ kind: 'enter', messages }),
  );

function dummyTool(fake, name) {
  fake.tools.set(name, {    name,
    description: 'test tool',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: { schema: { type: 'object', properties: {}, additionalProperties: false }, render: () => [] },
    async execute() {
      return {};
    },
  });
}

/** A turn in which the person asked for something and the model did work, then said nothing. */
function workedWithoutReporting(host, agent) {
  commit(host, agent, 'turn/start', { turn: 1 });
  personAsks(host, agent, '整理这份周报');
  toolCall(host, agent, 'c1', 'read');
  toolResult(host, agent, 'c1');
  assistantSays(host, agent, '');
}

// ---- F1: no task ends silently ----------------------------------------------------------

test('F1: a task that did work may not end without a report', async () => {
  const { host, agent } = setup();
  workedWithoutReporting(host, agent);

  await turnStopping(host, agent);

  assert.equal(agent.steered.length, 1, 'the turn is steered, not closed');
  const demand = agent.steered[0];
  assert.equal(demand.source.kind, 'troth-lifecycle', 'it speaks for itself, never as the user');
  assert.match(textOf(demand.content), /troth_report_done/);
  assert.match(textOf(demand.content), /整理这份周报/);
});

test('F1: the report is what the person reads, and it ends the turn', async () => {
  const { host, agent, callTool } = setup();
  workedWithoutReporting(host, agent);

  const result = await callTool(
    'troth_report_done',
    { status: 'done', summary: '周报已整理完', changes: ['周报.md'], needsUser: '请确认第 3 节' },
    { agent },
  );

  assert.equal(result.isError, false);
  assert.equal(result.concluded, true, 'finish, report, stop');
  const text = result.content[0].text;
  assert.match(text, /周报已整理完/);
  assert.match(text, /周报\.md/);
  assert.match(text, /请确认第 3 节/);
  assert.match(text, /Interruptions: this session 0 · last 7 days 0/);

  await turnStopping(host, agent);
  assert.equal(agent.steered.length, 0, 'a reported task owes nothing more');
});

test('F1: a task that only answered needs no second statement', async () => {
  const { host, agent, callTool } = setup();
  commit(host, agent, 'turn/start', { turn: 1 });
  personAsks(host, agent, '2 + 2 等于几？');
  assistantSays(host, agent, '4');

  await turnStopping(host, agent);

  assert.equal(agent.steered.length, 0);
  const status = await callTool('troth_status', {}, { agent });
  assert.equal(status.value.reports, 1);
  assert.equal(status.value.openTask, '');
});

test('F1: a turn with no task still may not close in silence', async () => {
  const { host, agent } = setup();
  commit(host, agent, 'turn/start', { turn: 1 });
  personAsks(host, agent, '子任务的结果', 'subagent-settled');
  assistantSays(host, agent, '');

  await turnStopping(host, agent);

  assert.equal(agent.steered.length, 1);
  assert.match(textOf(agent.steered[0].content), /seen nothing from you/);
});

test('F1: a turn that errored still owes its report, after the driver settles', async () => {
  const { host, agent } = setup();
  workedWithoutReporting(host, agent);

  endTurn(host, agent, { kind: 'error', error: { message: 'provider down', code: 'X' } });
  await flush();

  assert.equal(agent.steered.length, 0, 'the turn is over; steering cannot reach it');
  assert.equal(agent.followed.length, 1);
  assert.match(textOf(agent.followed[0].content), /troth_report_done/);
});

test('F1: when the model will not report, the person is told without the model', async () => {
  const { host, agent, callTool } = setup({ lifecycle: { maxReportSteers: 0 } });
  workedWithoutReporting(host, agent);
  let asked;
  host.on('user-questions/request', (request) => {
    asked = request;
    return { answers: [{ id: 'troth-unreported', selected: ['OK'] }] };
  });

  await turnStopping(host, agent);

  assert.ok(asked, 'telling is not skipped because it interrupts');
  assert.match(asked.questions[0].question, /without a completion report/);
  const status = await callTool('troth_status', {}, { agent });
  assert.equal(status.value.unreported, 1);
  assert.equal(status.value.openTask, '', 'the task is closed, so nothing continues under it');
});

test('F1: with no channel to the person, the unreported end is counted and logged', async () => {
  const { host, agent, callTool, logs } = setup({ lifecycle: { maxReportSteers: 0 } }, { userQuestions: undefined });
  workedWithoutReporting(host, agent);

  await turnStopping(host, agent);

  assert.ok(logs.some(([level, ...rest]) => level === 'error' && rest.join(' ').includes('without a report')));
  const status = await callTool('troth_status', {}, { agent });
  assert.equal(status.value.unreported, 1);
});

test('F1: a turn the person stopped owes no report', async () => {
  const { host, agent, callTool } = setup();
  workedWithoutReporting(host, agent);

  endTurn(host, agent, { kind: 'aborted', reason: { kind: 'user' } });
  await flush();

  assert.equal(agent.followed.length, 0);
  const status = await callTool('troth_status', {}, { agent });
  assert.equal(status.value.cutEnds, 1);
  assert.equal(status.value.openTask, '');
});

// ---- F2: no new task without the person --------------------------------------------------

test('F2: after a report, the model cannot reach for another tool', async () => {
  const { host, agent, callTool } = setup();
  workedWithoutReporting(host, agent);
  await callTool('troth_report_done', { status: 'done', summary: 'done' }, { agent });

  const denied = await callTool('write', { path: 'x' }, { agent });

  assert.equal(denied.isError, true);
  assert.match(denied.reason, /No task is authorized/);
});

test('F2: the only way to start a task is an approved call', async () => {
  const { host, agent, callTool, tools } = setup();
  dummyTool({ tools }, 'write');
  commit(host, agent, 'turn/start', { turn: 1 });
  let asked;
  let off = host.on('approval/request', (request) => {
    asked = request;
    return 'rejected';
  });

  const refused = await callTool('troth_start_task', { title: 'B', plan: 'do B' }, { agent });

  assert.equal(refused.isError, true, 'a refusal starts nothing');
  assert.equal(asked.toolName, 'troth_start_task');
  assert.match(asked.displayReason.zh, /B/);
  assert.match((await callTool('write', {}, { agent })).reason, /No task is authorized/);

  off();
  off = host.on('approval/request', () => 'allowed-once');
  const started = await callTool('troth_start_task', { title: 'B', plan: 'do B' }, { agent });

  assert.equal(started.isError, false);
  assert.equal(started.value.started, true);
  assert.equal((await callTool('write', {}, { agent })).isError, false, 'steps inside the new task are automatic');
});

test('F2: an open task may not be abandoned by starting another', async () => {
  const { host, agent, callTool } = setup();
  commit(host, agent, 'turn/start', { turn: 1 });
  personAsks(host, agent, 'A');
  let approvals = 0;
  host.on('approval/request', () => {
    approvals++;
    return 'allowed-once';
  });

  const denied = await callTool('troth_start_task', { title: 'B', plan: 'do B' }, { agent });

  assert.equal(denied.isError, true);
  assert.match(denied.reason, /already open/);
  assert.equal(approvals, 0, 'the person is not asked to authorize an abandonment');
});

test('F2: standing authorization asks even inside an open task', async () => {
  const { host, agent, callTool, tools } = setup({ lifecycle: { alwaysAskTools: ['schedule_create'] } });
  dummyTool({ tools }, 'schedule_create');
  commit(host, agent, 'turn/start', { turn: 1 });
  personAsks(host, agent, 'A');
  let asked;
  host.on('approval/request', (request) => {
    asked = request;
    return 'allowed-once';
  });

  const result = await callTool('schedule_create', { prompt: '每天继续' }, { agent });

  assert.equal(asked?.toolName, 'schedule_create');
  assert.equal(result.isError, false);
});

test('F2: steps inside one task are automatic', async () => {
  const { host, agent, callTool, tools } = setup();
  dummyTool({ tools }, 'write');
  commit(host, agent, 'turn/start', { turn: 1 });
  personAsks(host, agent, 'A');

  assert.equal((await callTool('write', {}, { agent })).isError, false);
  assert.equal((await callTool('write', {}, { agent })).isError, false);
});

test('F2: a call that is not the model\'s own doing is not denied', async () => {
  const { agent, callTool, tools } = setup();
  dummyTool({ tools }, 'write');

  const result = await callTool('write', {}, { agent, toolSet: null });

  assert.equal(result.isError, false, 'a command or a click is the person\'s own action');
});

test('F2 (c): input that is not the person\'s never becomes work, and stays visible', async () => {
  const { host, agent } = setup();
  commit(host, agent, 'turn/start', { turn: 1 });
  const relay = userMessage('子任务结果：已完成', 'subagent-settled');

  const decision = await preStep(host, agent, [relay]);

  assert.equal(decision.messages.length, 2);
  assert.equal(decision.messages[0], relay, 'the input is kept: hiding it would hide the request');
  assert.match(textOf(decision.messages[1].content), /no task is authorized/);

  personAsks(host, agent, 'A');
  const inside = await preStep(host, agent, [userMessage('还有这个', 'agent-message')]);
  assert.equal(inside.messages.length, 1, 'inside an open task nothing is added');
});

test('F2 (c): a person\'s own message is admitted unchanged', async () => {
  const { host, agent } = setup();
  commit(host, agent, 'turn/start', { turn: 1 });
  const mine = userMessage('帮我改一下');

  const decision = await preStep(host, agent, [mine]);

  assert.deepEqual(decision.messages, [mine]);
});

// ---- Interruptions: counted and visible --------------------------------------------------

test('interruptions are counted at the seams that reach the person, and shown', async () => {
  const { host, agent, callTool, contexts } = setup();
  commit(host, agent, 'turn/start', { turn: 1 });
  let off = host.on('approval/request', () => 'allowed-once');

  await callTool('troth_start_task', { title: 'B', plan: 'do B' }, { agent });
  await callTool('troth_report_done', { status: 'done', summary: 'done' }, { agent });
  off();
  // No answerer: the platform fails closed and nobody was asked.
  await callTool('troth_start_task', { title: 'C', plan: 'do C' }, { agent });

  const status = await callTool('troth_status', {}, { agent });
  assert.equal(status.value.interruptions7d, 1);
  assert.equal(status.value.interruptionsSession, 1);
  assert.match(status.content[0].text, /Interruptions in the last 7 days: 1/);
  assert.match(contexts[0].text({ agent }), /interrupted 1 times in the last 7 days/);
});

test('a question that reached the person is an interruption too', async () => {
  const { host, agent, callTool } = setup();
  commit(host, agent, 'turn/start', { turn: 1 });
  host.on('user-questions/request', () => ({ answers: [{ id: 'q', selected: ['OK'] }] }));

  await host.get('userQuestions').ask({ agent, questions: [{ id: 'q', question: '哪个？', options: [{ label: 'OK' }] }] });

  assert.equal((await callTool('troth_status', {}, { agent })).value.interruptions7d, 1);
});

// ---- Registration surface -----------------------------------------------------------------

test('registration adds its tools, guard, and prompt contributions, and the disposer removes them', () => {
  const { host, tools, guards, sections, contexts, listeners, dispose } = setup();

  assert.deepEqual([...tools.keys()].sort(), ['troth_report_done', 'troth_start_task', 'troth_status']);
  assert.equal(guards.length, 1);
  assert.equal(sections.length, 1);
  assert.equal(contexts.length, 1);
  assert.match(sections[0].text, /Authorization covers one task/);

  dispose();

  assert.equal(tools.size, 0);
  assert.equal(guards.length, 0);
  assert.equal(sections.length, 0);
  assert.equal(contexts.length, 0);
  for (const [name, list] of listeners) assert.equal(list.length, 0, name);
});

test('a session state folded from the log survives a plugin reload', () => {
  const fake = createFakeHost();
  const agent = createFakeAgent();
  fake.emit('agent/created', { agent, source: 'startup' });
  commit(fake.host, agent, 'turn/start', { turn: 1 });
  personAsks(fake.host, agent, 'A');
  toolCall(fake.host, agent, 'c1', 'read');
  toolResult(fake.host, agent, 'c1');

  // A second registration sees only the log, not the first registration's memory.
  const dispose = register(fake.host, {});
  const denied = fake.guards[0]({ name: 'write', agent, toolSet: {} });
  assert.equal(denied, undefined, 'the task is open in the replayed state too');
  dispose();
});
