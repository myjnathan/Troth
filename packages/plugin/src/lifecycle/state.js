/**
 * Lifecycle state: a fold over committed session events.
 *
 * WHY a fold and not flags set by listeners: the session log is the only source of truth
 * (Harness practice 1). A resumed session, a plugin that loaded mid-turn, and a forked session
 * all reach the same answer to "was this task authorized?" by replaying the same events —
 * a listener that only remembers what it happened to see would answer differently after a
 * restart, which is exactly where "it kept going behind my back" would come from.
 *
 * WHY no new event type: the platform refuses an unknown appended type, so a session written
 * that way cannot be reopened. Everything here is derived from types that already exist
 * (`turn/*`, `user/message`, `assistant/message`, `tool/call`, `tool/result`).
 */

import { LIFECYCLE_TOOLS, REPORT_TOOL, START_TASK_TOOL } from './names.js';
import { textOf, titleOf } from './messages.js';

/**
 * Message-source kinds that authorize a task.
 *
 * WHY each one, and why nothing else:
 * - `user`, `retry` — the person typed it.
 * - `user-question-reply` — the person answered a question this agent asked.
 * - `schedule` — a run the person scheduled themselves; F8 wants every run reported and no run
 *   chaining into the next task, which is what a task boundary gives.
 * Everything else that can wake an agent — another agent's relay, a subagent's result, a goal
 * round, a plugin's own follow-up — is not the person's consent, so it opens nothing.
 */
export const DEFAULT_AUTHORIZED_SOURCES = Object.freeze([
  'user',
  'retry',
  'user-question-reply',
  'schedule',
]);

export const REPORT_STATUSES = Object.freeze(['done', 'blocked', 'failed', 'needs-you']);

const MAX_SUMMARY = 4000;
const MAX_DETAIL = 1000;
const MAX_CHANGE = 500;

function str(value, max) {
  if (typeof value !== 'string') return '';
  const text = value.trim();
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

function parseArguments(raw) {
  if (typeof raw !== 'string') return undefined;
  try {
    const parsed = JSON.parse(raw);
    return parsed !== null && typeof parsed === 'object' ? parsed : undefined;
  } catch {
    // A call whose arguments the log could not carry as JSON still happened; it just has no
    // readable title. Losing the label must never lose the authorization decision.
    return undefined;
  }
}

export function createState(options = {}) {
  return {
    authorizedSources: new Set(options.authorizedSources ?? DEFAULT_AUTHORIZED_SOURCES),
    /** A delegated (subagent) session acts on its parent's authorization, not on a person's. */
    delegated: options.delegated === true,
    /** Highest event seq folded; the guard against folding an event twice. */
    lastSeq: -1,
    turn: 0,
    turnOpen: false,
    /** Text of the latest assistant message in the open turn — what the person has been told. */
    turnText: '',
    /** Events in the open turn that could have produced something the person can see. */
    turnActivity: 0,
    /** A report reached the person in this turn; the turn is not silent whatever its text. */
    turnReported: false,
    turnSteers: 0,
    lastDemandedTurn: -1,
    lastToldTurn: -1,
    postTurnDemands: 0,
    unreportedTells: 0,
    task: null,
    lastTask: null,
    /** Open tool calls by id, so a result can be matched to the call that authorized it. */
    calls: new Map(),
    counters: {
      tasks: 0,
      reports: 0,
      answerReports: 0,
      silentEnds: 0,
      cutEnds: 0,
      unauthorizedStarts: 0,
      deniedCalls: 0,
      unreported: 0,
    },
  };
}

export function authorizes(state, kind) {
  return state.delegated === true || state.authorizedSources.has(kind);
}

/** Open one task. Authorization is one task wide; nothing carries over to the next. */
export function openTask(state, { id = '', title = '', openedBy = 'user' } = {}) {
  state.task = {
    id: String(id),
    title,
    openedBy,
    turn: state.turn,
    openedAtSeq: state.lastSeq,
    /** Tool calls that are not this subsystem's own — the evidence that work was done. */
    workCalls: 0,
    steers: 0,
  };
  state.counters.tasks++;
  return state.task;
}

/** Close the open task and keep it as `lastTask` so the status tool can still show it. */
export function closeTask(state, outcome = {}) {
  if (state.task === null) return null;
  const closed = { ...state.task, outcome, closedAtSeq: state.lastSeq };
  state.lastTask = closed;
  state.task = null;
  // A report of any kind is something the person has been told; the turn is not silent.
  if (outcome.kind === 'report' || outcome.kind === 'answer' || outcome.kind === 'synthesized') {
    state.turnReported = true;
  }
  return closed;
}

/** The report the person reads. Every field is bounded: it is written into a durable log. */
export function normalizeReport(args) {
  const status = REPORT_STATUSES.includes(args?.status) ? args.status : 'done';
  const changes = Array.isArray(args?.changes)
    ? args.changes.map((change) => str(change, MAX_CHANGE)).filter(Boolean)
    : [];
  return {
    status,
    summary: str(args?.summary, MAX_SUMMARY),
    changes,
    needsUser: str(args?.needsUser, MAX_DETAIL),
    next: str(args?.next, MAX_DETAIL),
  };
}

export function applyEvent(state, event) {
  const seq = typeof event?.seq === 'number' ? event.seq : undefined;
  // Replay and the live feed can both deliver the same event (a state created inside a
  // `session/event` listener has already seen it through the snapshot).
  if (seq !== undefined) {
    if (seq <= state.lastSeq) return state;
    state.lastSeq = seq;
  }
  const data = event?.data ?? {};
  switch (event?.type) {
    case 'turn/start':
      state.turn = typeof data.turn === 'number' ? data.turn : state.turn + 1;
      state.turnOpen = true;
      state.turnText = '';
      state.turnActivity = 0;
      state.turnReported = false;
      state.turnSteers = 0;
      break;
    case 'turn/end':
      // The open task survives its turn: an error or a token ceiling ends the turn, not the
      // obligation to say what happened.
      state.turnOpen = false;
      state.calls.clear();
      break;
    case 'user/message': {
      state.turnActivity++;
      const kind = data?.source?.kind;
      if (state.task === null && authorizes(state, kind)) {
        openTask(state, { id: data?.id, title: titleOf(data?.content), openedBy: kind });
      }
      break;
    }
    case 'assistant/message':
      state.turnActivity++;
      state.turnText = textOf(data?.message?.content).trim();
      break;
    case 'tool/call': {
      const name = data?.name;
      state.turnActivity++;
      state.calls.set(data?.callId, { name, args: parseArguments(data?.arguments) });
      if (state.task !== null && !LIFECYCLE_TOOLS.includes(name)) state.task.workCalls++;
      break;
    }
    case 'tool/result': {
      const callId = data?.message?.toolCallId;
      const call = state.calls.get(callId);
      state.calls.delete(callId);
      if (call === undefined) break;
      const failed = data?.error !== undefined || data?.message?.isError === true;
      // A failed call granted nothing: a denied start leaves no task, a rejected report
      // leaves the task open.
      if (failed) break;
      if (call.name === START_TASK_TOOL && state.task === null) {
        openTask(state, { id: callId, title: str(call.args?.title, 200), openedBy: 'approval' });
      } else if (call.name === REPORT_TOOL && state.task !== null) {
        closeTask(state, { kind: 'report', report: normalizeReport(call.args) });
        state.counters.reports++;
      }
      break;
    }
    default:
      break;
  }
  return state;
}
