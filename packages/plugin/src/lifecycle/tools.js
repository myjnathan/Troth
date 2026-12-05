/**
 * The three tools this subsystem exposes.
 *
 * WHY tools and not only prompt text: a sentence in the system prompt is a request. A tool
 * whose call the platform holds for approval is a mechanism — the model cannot start a task
 * by wanting to, and it cannot report by staying quiet.
 */

import { REPORT_STATUSES } from './state.js';
import { REPORT_TOOL, START_TASK_TOOL, STATUS_TOOL } from './names.js';
import { TASK_ALREADY_OPEN } from './texts.js';

function text(value, max = 4000) {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

function renderReport(value) {
  const lines = [`任务报告 · Task report — ${value.status}`, '', value.summary];
  if (value.changes.length > 0) {
    lines.push('', '改动 · Changes:');
    for (const change of value.changes) lines.push(`- ${change}`);
  }
  if (value.needsUser !== '') lines.push('', `需要你 · Needs you: ${value.needsUser}`);
  if (value.next !== '') lines.push('', `下一步（未开始）· Next (not started): ${value.next}`);
  // The budget belongs to the person, so the report carries what this task cost them.
  lines.push(
    '',
    `打断 · Interruptions: this session ${value.interruptionsSession} · last 7 days ${value.interruptions7d}`,
  );
  return [{ type: 'text', text: lines.join('\n') }];
}

/**
 * @param {object} deps
 * @param {(agent: object) => object} deps.stateOfAgent - the folded lifecycle state of one agent
 * @param {{ summary: (sessionId?: string) => object }} deps.counter - interruption counter
 * @param {{ openTask: Function, closeTask: Function, normalizeReport: Function }} deps.fold - state mutators
 */
export function createLifecycleTools({ stateOfAgent, counter, fold }) {
  const { openTask, closeTask, normalizeReport } = fold;

  const startTask = {
    name: START_TASK_TOOL,
    description:
      'Ask the user to authorize a new task. The call is held until they answer: nothing '
      + 'starts without their approval, and a refusal ends the request. Use it only after the '
      + 'previous task has been reported, and only when the user has not already asked for this '
      + 'work themselves. Do not use it to continue the current task.',
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'One line: what the new task is.' },
        plan: {
          type: 'string',
          description: 'What you intend to do, in plain language. The user decides on this text.',
        },
      },
      required: ['title', 'plan'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          started: { type: 'boolean' },
          taskId: { type: 'string' },
          title: { type: 'string' },
        },
        required: ['started', 'taskId', 'title'],
        additionalProperties: false,
      },
      render: (_args, value) => [{ type: 'text', text: `任务已获批准 · Task authorized: ${value.title}` }],
    },
    async execute(args, exec) {
      const agent = exec?.agent;
      if (agent === undefined) throw new Error(`${START_TASK_TOOL} needs a calling agent`);
      const state = stateOfAgent(agent);
      const title = text(args?.title, 200);
      const plan = text(args?.plan);
      if (title === '' || plan === '') {
        throw new Error(`${START_TASK_TOOL} needs a title and a plan: the user approves the plan, not the intent`);
      }
      if (state.task !== null) throw new Error(TASK_ALREADY_OPEN);
      // Open it here as well as from the log: a sibling call in the same batch must already
      // see the authorization, and the `tool/result` fold confirms it when it commits.
      openTask(state, { id: String(exec.callId), title, openedBy: 'approval' });
      return { started: true, taskId: String(exec.callId), title };
    },
  };

  const reportDone = {
    name: REPORT_TOOL,
    description:
      'Close the current task with the completion report the user reads, and end the turn. '
      + 'Call it when the task is finished, and also when you are blocked, failing, or need the '
      + 'user: handing back is a report, not a silence. After this the task is closed and you '
      + 'may not start another one without asking.',
    parameters: {
      type: 'object',
      properties: {
        status: {
          type: 'string',
          enum: [...REPORT_STATUSES],
          description:
            '`done` — finished as asked. `blocked` — cannot continue without something. '
            + '`failed` — tried and it did not work. `needs-you` — a decision only the user can make.',
        },
        summary: {
          type: 'string',
          description: 'What you did, in plain language. The user reads this instead of the transcript.',
        },
        changes: {
          type: 'array',
          items: { type: 'string' },
          description: 'What changed in the world — files, messages, records. One line each.',
        },
        needsUser: { type: 'string', description: 'What you need from the user, if anything.' },
        next: {
          type: 'string',
          description: 'What you would do next if the user asks. State it; do not start it.',
        },
      },
      required: ['status', 'summary'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          reported: { type: 'boolean' },
          status: { type: 'string', enum: [...REPORT_STATUSES] },
          summary: { type: 'string' },
          changes: { type: 'array', items: { type: 'string' } },
          needsUser: { type: 'string' },
          next: { type: 'string' },
          interruptionsSession: { type: 'integer' },
          interruptions7d: { type: 'integer' },
        },
        required: [
          'reported', 'status', 'summary', 'changes', 'needsUser', 'next',
          'interruptionsSession', 'interruptions7d',
        ],
        additionalProperties: false,
      },
      render: (_args, value) => renderReport(value),
    },
    async execute(args, exec) {
      const agent = exec?.agent;
      if (agent === undefined) throw new Error(`${REPORT_TOOL} needs a calling agent`);
      const state = stateOfAgent(agent);
      if (state.task === null) throw new Error('there is no open task to report');
      const report = normalizeReport(args);
      if (report.summary === '') {
        throw new Error(`${REPORT_TOOL} needs a summary the user can read: a report without one is the silence this replaces`);
      }
      closeTask(state, { kind: 'report', report });
      state.counters.reports++;
      // Finish, report, stop. Without this the model gets another step in the same turn and
      // can walk straight into a task nobody authorized.
      exec.concludeTurn?.();
      return {
        reported: true,
        status: report.status,
        summary: report.summary,
        changes: report.changes,
        needsUser: report.needsUser,
        next: report.next,
        interruptionsSession: counter.summary(agent.id).window,
        interruptions7d: counter.summary().window,
      };
    },
  };

  const status = {
    name: STATUS_TOOL,
    description:
      'Read the task lifecycle: the open task, the last report, and how many times the user '
      + 'has been interrupted. Read-only; it changes nothing.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: {
      schema: {
        type: 'object',
        properties: {
          openTask: { type: 'string' },
          openedBy: { type: 'string' },
          workCalls: { type: 'integer' },
          lastReport: { type: 'string' },
          interruptions7d: { type: 'integer' },
          interruptionsSession: { type: 'integer' },
          tasks: { type: 'integer' },
          reports: { type: 'integer' },
          silentEnds: { type: 'integer' },
          cutEnds: { type: 'integer' },
          deniedCalls: { type: 'integer' },
          unauthorizedStarts: { type: 'integer' },
          unreported: { type: 'integer' },
        },
        required: [
          'openTask', 'openedBy', 'workCalls', 'lastReport', 'interruptions7d',
          'interruptionsSession', 'tasks', 'reports', 'silentEnds', 'cutEnds', 'deniedCalls',
          'unauthorizedStarts', 'unreported',
        ],
        additionalProperties: false,
      },
      render: (_args, value) => [{
        type: 'text',
        text: [
          `当前任务 · Open task: ${value.openTask === '' ? '(none)' : value.openTask}`,
          `上一份报告 · Last report: ${value.lastReport === '' ? '(none)' : value.lastReport}`,
          `近 7 天打断 · Interruptions in the last 7 days: ${value.interruptions7d} (this session: ${value.interruptionsSession})`,
          `任务 tasks: ${value.tasks} · 报告 reports: ${value.reports} · 静默结束 silent ends: ${value.silentEnds} · 被拒调用 denied calls: ${value.deniedCalls}`,
        ].join('\n'),
      }],
    },
    async execute(_args, exec) {
      const agent = exec?.agent;
      const state = agent === undefined ? null : stateOfAgent(agent);
      const global = counter.summary();
      const session = agent === undefined ? { window: 0 } : counter.summary(agent.id);
      const last = state?.lastTask?.outcome;
      return {
        openTask: state?.task?.title ?? '',
        openedBy: state?.task?.openedBy ?? '',
        workCalls: state?.task?.workCalls ?? 0,
        lastReport: last?.report?.summary ?? (typeof last?.text === 'string' ? last.text : ''),
        interruptions7d: global.window,
        interruptionsSession: session.window,
        tasks: state?.counters.tasks ?? 0,
        reports: (state?.counters.reports ?? 0) + (state?.counters.answerReports ?? 0),
        silentEnds: state?.counters.silentEnds ?? 0,
        cutEnds: state?.counters.cutEnds ?? 0,
        deniedCalls: state?.counters.deniedCalls ?? 0,
        unauthorizedStarts: state?.counters.unauthorizedStarts ?? 0,
        unreported: state?.counters.unreported ?? 0,
      };
    },
  };

  return [startTask, reportDone, status];
}
