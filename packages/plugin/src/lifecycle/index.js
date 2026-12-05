/**
 * Task lifecycle — F1 (report when done) and F2 (ask before the next task).
 *
 * The two complaints this exists for, in the user's words: "afterwards it doesn't tell me"
 * and "it keeps going without my consent". So the mechanism is built so that the model
 * cannot satisfy either by forgetting:
 *
 * - **End detection** listens to `agent/turn-stopping` ("the model owes no response") and to
 *   the committed `turn/end`, because a turn that errored, hit a token ceiling, or was
 *   blocked never reaches the stopping boundary.
 * - **Continuation** is a mechanism, not a request: with no open task, `ctx.tools.guard()`
 *   denies every model-step tool call, and the only way to open a task is `troth_start_task`,
 *   whose call the platform holds for approval. A guard runs after every other policy and
 *   cannot be turned back into permission by listener order.
 * - **Steps inside one task stay automatic**: an open task is the one condition under which
 *   the guard is silent.
 * - **Interruptions are counted** at the two seams that reach the person (`approval/request`,
 *   `user-questions/request`), and the count is readable by the model, by the report, and in
 *   the log.
 *
 * Telling is never traded for quiet: where the platform offers a quieter channel (queueing
 * rather than a modal), the quieter channel is used; where only a blocking ask exists, the
 * ask is made. Nothing here removes a report because it would have interrupted.
 */

import { DEFAULTS, loggerFor, optional } from '../config.js';
import { createInterruptionCounter, WEEK_MS } from './interruptions.js';
import { lifecycleMessage } from './messages.js';
import { REPORT_TOOL, START_TASK_TOOL, STATUS_TOOL } from './names.js';
import { lifecyclePromptContext, lifecyclePromptSection } from './prompt.js';
import {
  DEFAULT_AUTHORIZED_SOURCES,
  applyEvent,
  authorizes,
  closeTask,
  createState,
  normalizeReport,
  openTask,
} from './state.js';
import {
  NO_TASK_REASON,
  NO_TASK_TO_REPORT,
  SAY_SOMETHING_DEMAND,
  TASK_ALREADY_OPEN,
  UNAUTHORIZED_NOTICE,
  askStanding,
  askToStart,
  reportDemand,
  synthesizedReport,
} from './texts.js';
import { createLifecycleTools } from './tools.js';

/**
 * WHY `nonWorkTools` is non-empty and `alwaysAskTools` is empty by default:
 * - `ask_user_question` asks the person something. Asking is telling; it is not doing work
 *   behind their back, and denying it would remove the agent's only way to hand back.
 * - Standing authorization (a schedule, a goal) can be gated with `alwaysAskTools`, but the
 *   default is off: REQUIREMENTS §3 puts "reminders, follow-up" in the hand-it-over column, and
 *   a second card for a reminder the person just asked for spends their interruption budget on
 *   nothing. What already prevents chaining is the task boundary: a scheduled run is one task,
 *   it must report, and after the report no tool is callable.
 */
const DEFAULT_NON_WORK_TOOLS = Object.freeze(['ask_user_question']);
const DEFAULT_ALWAYS_ASK_TOOLS = Object.freeze([]);

const DEFAULTS_LOCAL = Object.freeze({
  maxReportSteers: 2,
  maxPostTurnDemands: 3,
  maxUnreportedTells: 2,
});

function nameSet(value, fallback) {
  const source = Array.isArray(value) ? value.filter((name) => typeof name === 'string') : fallback;
  return new Set(source);
}

function boundedInt(value, fallback) {
  return Number.isInteger(value) && value >= 0 ? value : fallback;
}

/** Tunables live in the plugin's Config so the person's patch survives an upgrade. */
export function resolveConfig(config = {}) {
  const raw = config?.lifecycle ?? {};
  return {
    authorizedSources: nameSet(raw.authorizedSources, DEFAULT_AUTHORIZED_SOURCES),
    nonWorkTools: nameSet(raw.nonWorkTools, DEFAULT_NON_WORK_TOOLS),
    alwaysAskTools: nameSet(raw.alwaysAskTools, DEFAULT_ALWAYS_ASK_TOOLS),
    acceptAnswerAsReport: raw.acceptAnswerAsReport !== false,
    askOnUnreported: raw.askOnUnreported !== false,
    maxReportSteers: boundedInt(raw.maxReportSteers, DEFAULTS_LOCAL.maxReportSteers),
    maxPostTurnDemands: boundedInt(raw.maxPostTurnDemands, DEFAULTS_LOCAL.maxPostTurnDemands),
    maxUnreportedTells: boundedInt(raw.maxUnreportedTells, DEFAULTS_LOCAL.maxUnreportedTells),
    countInterruptions: config?.countInterruptions !== false && DEFAULTS.countInterruptions,
    windowMs: typeof raw.windowMs === 'number' && raw.windowMs > 0 ? raw.windowMs : WEEK_MS,
    now: typeof raw.now === 'function' ? raw.now : () => Date.now(),
  };
}

/**
 * @param {object} ctx - the plugin's Cordis context
 * @param {object} [config] - the plugin's Config
 * @returns {() => void} disposer removing every registration this subsystem made
 */
export function register(ctx, config = {}) {
  const cfg = resolveConfig(config);
  const log = loggerFor(ctx, 'lifecycle');
  const counter = createInterruptionCounter({ now: cfg.now, windowMs: cfg.windowMs });
  const states = new Map();
  const agents = new Map();
  const disposers = [];

  const listen = (event, listener, options) => {
    const off = ctx.on?.(event, listener, options);
    if (typeof off === 'function') disposers.push(off);
  };

  function replay(session) {
    try {
      return session?.snapshotEvents?.() ?? session?.ownEvents?.() ?? [];
    } catch (error) {
      // A log we cannot read is not a license to act: the state starts empty, which denies.
      log.warn(`lifecycle: could not replay a session log — ${error?.message ?? error}`);
      return [];
    }
  }

  function stateOfSession(session) {
    const id = session?.id;
    let state = states.get(id);
    if (state !== undefined) return state;
    state = createState({
      authorizedSources: cfg.authorizedSources,
      // A subagent runs on its parent's authorization; its prompt is the parent's instruction.
      delegated: session?.header?.origin === 'subagent',
    });
    for (const event of replay(session)) applyEvent(state, event);
    states.set(id, state);
    return state;
  }

  function stateOfAgent(agent) {
    return stateOfSession(agent?.session ?? { id: agent?.id });
  }

  function agentOf(session) {
    return agents.get(session?.id) ?? optional(ctx, 'agents')?.get?.(session?.id);
  }

  /** Whether the turn already told the person how the task ended. */
  function reportSatisfied(state, task) {
    if (state.turnText === '') return false;
    // A delegated session's final message is its report to the agent that sent it.
    if (state.delegated) return true;
    // A task that only answered needs no second statement: the answer is the report. A task
    // that did something has to say what it did.
    return cfg.acceptAnswerAsReport && task.workCalls === 0;
  }

  /**
   * Ask for a missing report after the driver has settled.
   *
   * WHY after idle and not inline: `turn/end` is appended inside the driver's own unwind. A
   * follow-up queued there is not delivered — the live driver never claims it and an error
   * path never latches the wake — so the demand would sit in the inbox until something else
   * woke the agent, which is exactly the silence being fixed.
   */
  function demandAfterIdle(agent, sessionId, state, text, stillNeeded) {
    void Promise.resolve()
      .then(() => agent.whenIdle())
      .then(() => {
        // The person may have moved on while the driver settled; never resurrect what they left.
        if (states.get(sessionId) !== state || !stillNeeded()) return;
        agent.followup(lifecycleMessage(text));
      })
      .catch((error) => {
        log.warn(`lifecycle: could not ask for the missing report — ${error?.message ?? error}`);
      });
  }

  /**
   * The model would not report. Tell the person anyway, through a channel that does not
   * depend on the model, and close the task so nothing can continue under it.
   */
  async function tellUnreported(agent, state, where, signal) {
    const text = synthesizedReport(state);
    state.counters.unreported++;
    state.lastToldTurn = state.turn;
    closeTask(state, { kind: 'synthesized', text });
    log.error(`task ended without a report (${where}): ${text}`);
    if (!cfg.askOnUnreported || state.unreportedTells >= cfg.maxUnreportedTells) return;
    const questions = optional(ctx, 'userQuestions');
    // A delegated session has no person to ask: the agent that sent it reads its result.
    if (typeof questions?.ask !== 'function' || agent?.session?.header?.origin === 'subagent') return;
    try {
      await questions.ask({
        agent,
        ...signal === undefined ? {} : { signal },
        questions: [{
          id: 'troth-unreported',
          header: '任务未报告 · Task ended unreported',
          question: text,
          options: [{ label: 'OK' }],
        }],
      });
      state.unreportedTells++;
    } catch (error) {
      log.error(`lifecycle: could not tell the user about the unreported task — ${error?.message ?? error}`);
    }
  }

  /**
   * A turn ended without the stopping boundary — an error, a token ceiling, a blocked step,
   * or a turn this plugin was not loaded for. The obligation to report did not end with it.
   */
  function reactToTurnEnd(session, state, reason) {
    if (state.lastToldTurn === state.turn) return;
    if (cutBy(reason)) {
      // The person stopped it (or a parent did, or the session is being torn down). They were
      // there; no report is owed, and demanding one would undo their stop.
      if (state.task !== null) {
        closeTask(state, { kind: 'cut', reason: reason?.kind });
        state.counters.cutEnds++;
      }
      return;
    }
    const task = state.task;
    const silent = task !== null
      || (!state.turnReported && state.turnText === '' && state.turnActivity > 0);
    if (!silent) return;
    state.counters.silentEnds++;
    const agent = agentOf(session);
    if (agent === undefined) return;
    const canAskLater = typeof agent.whenIdle === 'function' && typeof agent.followup === 'function';
    if (canAskLater && state.lastDemandedTurn !== state.turn
      && state.postTurnDemands < cfg.maxPostTurnDemands) {
      state.lastDemandedTurn = state.turn;
      state.postTurnDemands++;
      const taskId = task?.id;
      demandAfterIdle(
        agent,
        session.id,
        state,
        task === null ? SAY_SOMETHING_DEMAND : reportDemand(task.title),
        () => (taskId === undefined ? state.turnText === '' : state.task?.id === taskId),
      );
      return;
    }
    void tellUnreported(agent, state, 'post-turn');
  }

  /** Whether the turn was ended by something other than the model finishing. */
  function cutBy(reason) {
    const kind = reason?.kind;
    if (kind === 'interrupted' || kind === 'forked') return true;
    // A hook stopping the turn is not the person stopping it: it still owes them an account.
    return kind === 'aborted' && reason?.reason?.kind !== 'hook';
  }

  listen('agent/created', (payload) => {
    const agent = payload?.agent;
    if (agent === undefined) return;
    agents.set(agent.id, agent);
    stateOfAgent(agent);
  });
  listen('agent/disposed', (payload) => {
    agents.delete(payload?.agent?.id);
  });
  listen('session/disposed', (session) => {
    states.delete(session?.id);
    agents.delete(session?.id);
  });

  listen('session/event', (session, event) => {
    if (session === undefined || event === undefined) return;
    const state = stateOfSession(session);
    applyEvent(state, event);
    if (event.type === 'turn/end') reactToTurnEnd(session, state, event.data?.reason);
  });

  // ---- F1: no task ends without a report -------------------------------------------------
  listen('agent/turn-stopping', async (payload) => {
    const agent = payload?.agent;
    // An aborted turn owes nothing: the person (or teardown) already ended it.
    if (agent === undefined || payload.signal?.aborted === true) return;
    const state = stateOfAgent(agent);
    const canSteer = typeof agent.steer === 'function';
    const task = state.task;
    if (task !== null) {
      if (reportSatisfied(state, task)) {
        closeTask(state, { kind: 'answer', text: state.turnText });
        state.counters.answerReports++;
        return;
      }
      if (canSteer && state.turnSteers < cfg.maxReportSteers) {
        // Steering is data: the machine re-reads its inbox and runs another step, so the
        // report is produced inside this turn rather than in a turn nobody asked for.
        state.turnSteers++;
        task.steers++;
        agent.steer(lifecycleMessage(reportDemand(task.title)));
        return;
      }
      await tellUnreported(agent, state, 'in-turn', payload.signal);
      return;
    }
    // No task, and the person still saw nothing: a turn may not close in silence either.
    if (!state.turnReported && state.turnText === '' && state.turnActivity > 0) {
      if (canSteer && state.turnSteers < cfg.maxReportSteers) {
        state.turnSteers++;
        agent.steer(lifecycleMessage(SAY_SOMETHING_DEMAND));
        return;
      }
      state.counters.silentEnds++;
      log.warn('lifecycle: a turn is closing with nothing shown to the user and no way to ask for a statement');
    }
  });

  // ---- F2 (b): a new task exists only as an approved tool call ----------------------------
  listen('tools/pre-execute', async (exec, next) => {
    const decision = await next();
    // Only strengthen an allow. A denial or an ask from another policy is that policy's.
    if (decision?.kind !== 'allow' || exec?.agent === undefined) return decision;
    if (exec.name === START_TASK_TOOL) {
      if (stateOfAgent(exec.agent).task !== null) {
        return {
          kind: 'deny',
          reason: TASK_ALREADY_OPEN,
          info: { name: 'TrothLifecycle', code: 'TASK_ALREADY_OPEN' },
        };
      }
      return askToStart(exec.arguments);
    }
    if (cfg.alwaysAskTools.has(exec.name)) return askStanding(exec.name);
    return decision;
  });

  // ---- F2 (b): the mechanism that holds regardless of order -------------------------------
  const tools = optional(ctx, 'tools');
  if (tools === undefined) {
    log.warn('lifecycle: no tools service — neither the approval gate nor the no-task denial is installed');
  }
  const offGuard = tools?.guard?.((exec) => {
    // Only a model step can continue on its own. A call without step admission is not the
    // model's doing — a command, a UI action — and denying it would break the person's click.
    if (exec?.agent === undefined || exec?.toolSet === undefined || exec?.toolSet === null) return undefined;
    const state = stateOfAgent(exec.agent);
    if (state.task !== null) return undefined;
    const name = exec.name;
    if (name === START_TASK_TOOL || name === STATUS_TOOL) return undefined;
    if (cfg.nonWorkTools.has(name) || cfg.alwaysAskTools.has(name)) return undefined;
    state.counters.deniedCalls++;
    return {
      reason: name === REPORT_TOOL ? NO_TASK_TO_REPORT : NO_TASK_REASON,
      info: { name: 'TrothLifecycle', code: 'NO_AUTHORIZED_TASK' },
    };
  });
  if (typeof offGuard === 'function') disposers.push(offGuard);

  // ---- F2 (c): hardening — input that is not the person's never becomes work --------------
  listen('agent/pre-step', async (payload, next) => {
    const decision = await next();
    if (decision?.kind !== 'enter' || payload?.agent === undefined) return decision;
    const state = stateOfAgent(payload.agent);
    if (state.task !== null) return decision;
    const claimed = Array.isArray(payload.messages) ? payload.messages : [];
    if (claimed.some((message) => authorizes(state, message?.source?.kind))) return decision;
    // Keep the input and add the constraint: the person can see what arrived, and the model
    // is told why it may not act. Dropping the message would hide the request instead.
    state.counters.unauthorizedStarts++;
    const entering = Array.isArray(decision.messages) ? decision.messages : claimed;
    return { ...decision, messages: [...entering, lifecycleMessage(UNAUTHORIZED_NOTICE)] };
  });

  // ---- Interruption count: every seam that reaches the person ----------------------------
  if (cfg.countInterruptions) {
    // `prepend` so the count is taken even when another answerer claims the request without
    // delegating: a question that reached a person is an interruption whoever asked it.
    listen('approval/request', async (request, next) => {
      const outcome = await next();
      // 'unavailable' means nobody was asked. A grant, a refusal, or a withdrawal means the
      // person was.
      if (outcome !== 'unavailable') {
        counter.record('approval', { tool: request?.toolName, outcome }, request?.agent?.id);
      }
      return outcome;
    }, { prepend: true });
    listen('user-questions/request', async (request, next) => {
      // Rejects when no answerer accepted: nobody was asked, so nothing is counted.
      const answer = await next();
      counter.record(
        'question',
        { questions: Array.isArray(request?.questions) ? request.questions.length : 0 },
        request?.agent?.id,
      );
      return answer;
    }, { prepend: true });
  }

  if (typeof tools?.register === 'function') {
    const definitions = createLifecycleTools({
      stateOfAgent,
      counter,
      fold: { openTask, closeTask, normalizeReport },
    });
    for (const definition of definitions) {
      const off = tools.register(definition);
      if (typeof off === 'function') disposers.push(off);
    }
  }

  const systemPrompt = optional(ctx, 'systemPrompt');
  const offSection = systemPrompt?.section?.(lifecyclePromptSection());
  if (typeof offSection === 'function') disposers.push(offSection);
  const offContext = systemPrompt?.context?.(lifecyclePromptContext({ stateOfAgent, counter }));
  if (typeof offContext === 'function') disposers.push(offContext);

  return () => {
    for (const dispose of disposers.splice(0)) {
      try {
        dispose();
      } catch (error) {
        log.warn(`lifecycle: a disposer failed — ${error?.message ?? error}`);
      }
    }
    states.clear();
    agents.clear();
  };
}
