/**
 * The approval gate: one decision per tool call, before dispatch.
 *
 * Order matters here. An existing approval is spent before anything else happens, so a retry
 * cannot run twice; then the consequence table decides whether a person is asked at all; then
 * urgency decides whether that person is interrupted or finds the request waiting.
 *
 * adapted from dsh-ee (Apache-2.0), dsh-plugin/src/approval.ts — the `tools/pre-execute`
 * listener shape and the deny/ask decision vocabulary.
 */

import { DEFAULTS, loggerFor } from '../config.js';
import { askDisplay, askHuman, askReason } from './ask.js';
import { buildCard, verifyCard } from './card.js';
import { consequenceOf, resolveFactors, routeOf, urgencyOf } from './classify.js';
import { createLedger } from './ledger.js';

const ERROR_NAME = 'TrothApprovalError';
const HAND_BACK = ' Handed back to the user; do not retry and do not route around the gate.';

/**
 * Tools whose purpose is to hand control back to the person. A gate that can deny these has
 * trapped the agent: it cannot report, cannot ask, cannot stop.
 *
 * Principle 3 says stop and hand back. That only works if handing back is always possible, so
 * these are exempt from the classification handback — not configurable, because the exemption
 * is what makes the handback itself a usable escape. Denying them is not safety; it is a locked
 * door with the key inside.
 *
 * - `troth_report_done`, `ask_user_question` — pure handback. Reporting and asking are not work
 *   done behind the person's back, and blocking them removes the agent's only way out.
 * - `troth_start_task` — the mechanism for asking to begin the next task (F2). It must reach
 *   the person as a request, never as a denial: a denial here would mean the agent can neither
 *   continue nor ask to continue.
 */
const HANDBACK_ROUTES = new Map([
  ['troth_report_done', 'auto'],
  ['ask_user_question', 'auto'],
  ['troth_start_task', 'queue'],
]);

/**
 * @param ctx     Cordis context. Only `approval` is used, and only at call time.
 * @param config  `config.approval`: { timeoutMs, agentLevel, agentLevels, rules, verifyInstruction,
 *                countInterruptions, clock }. `rules` is the classification table
 *                ([{ tool, action, data }]); nothing is classified that is not in it.
 */
export function createGate(ctx, config = {}) {
  const settings = {
    timeoutMs: DEFAULTS.approvalTimeoutMs,
    agentLevel: 1,
    rules: [],
    ...(config.approval ?? {}),
  };
  const clock = settings.clock ?? { now: () => Date.now(), setTimeout, clearTimeout };
  const log = loggerFor(ctx, 'approval');
  const ledger = createLedger({ now: clock.now, verifyInstruction: settings.verifyInstruction });
  const counters = { auto: 0, queued: 0, interruptions: 0, granted: 0, denied: 0, handbacks: 0, timedOut: 0 };
  const watchers = new Set();

  const deny = (code, reason) => ({ kind: 'deny', reason, info: { name: ERROR_NAME, code, reason } });
  // Allowing by delegating keeps every later listener in force: this gate is not a bypass for the rest.
  const allow = (next) => (typeof next === 'function' ? next() : { kind: 'allow' });

  function notify(entry) {
    for (const watcher of watchers) {
      try {
        watcher(entry);
      } catch {
        // A surface that cannot render a card must not be able to change a decision.
      }
    }
  }

  const handback = (code, reason) => {
    counters.handbacks++;
    return deny(code, `troth: ${reason}${HAND_BACK}`);
  };

  async function decide(exec, next) {
    const tool = String(exec?.name ?? '');
    const args = exec?.arguments;

    // Handback first, before any classification: an unclassified handback tool would score
    // `beyond` and be denied, which is the one outcome that must never happen to it.
    const forced = HANDBACK_ROUTES.get(tool);
    if (forced === 'auto') {
      counters.auto++;
      return allow(next);
    }

    const factors = resolveFactors({ tool, agentId: exec?.agent?.id, settings });
    const urgency = urgencyOf(args);
    const verdict = consequenceOf(factors);
    // A forced route overrides the consequence table but never the queue/interrupt choice: an
    // urgent claim may still decide how the person is reached, just not whether they are asked.
    const route = forced ?? routeOf(verdict.consequence, urgency.urgent);

    if (route === 'auto') {
      counters.auto++;
      return allow(next);
    }

    if (route === 'handback') {
      const why = verdict.why.length
        ? verdict.why.join('; ')
        : `${verdict.action}/${verdict.data} at agent level ${verdict.agentLevel} (score ${verdict.score})`;
      log.warn(`handback: ${tool} - ${why}`);
      return handback('TROTH_APPROVAL_HANDBACK', `${tool} is outside what this agent may do - ${why}.`);
    }

    const card = buildCard({ tool, args, factors: verdict, urgency, now: clock.now(), ttlMs: settings.timeoutMs });
    if (!verifyCard(card, { tool, args, factors: verdict, urgency })) {
      return handback('TROTH_APPROVAL_HANDBACK', `the terms for ${tool} could not be verified.`);
    }

    const state = ledger.consume(card.operation_id, card.revision);
    if (state === 'granted') {
      counters.granted++;
      log.info(`granted ${card.operation_id} ${card.revision}`);
      return allow(next);
    }
    if (state === 'in-flight') {
      return deny('TROTH_APPROVAL_IN_FLIGHT', `troth: ${card.operation_id} is already waiting for an answer. Do not run it twice.`);
    }
    if (state === 'consumed') {
      return deny('TROTH_APPROVAL_ALREADY_USED', `troth: the approval for ${card.operation_id} ${card.revision} was already used once. Request a new approval or hand the task back.`);
    }
    const prior = ledger.get(card.operation_id, card.revision);
    if (prior?.status === 'denied' && prior.decision === 'rejected') {
      // An explicit no is remembered: asking again for the same terms would be pressure, not consent.
      return handback('TROTH_APPROVAL_DENIED', `the user already rejected ${card.operation_id} ${card.revision}.`);
    }

    const entry = ledger.open(card, route);

    if (route === 'queue') {
      counters.queued++;
      notify(entry);
      log.info(`queued ${card.operation_id} ${card.revision}`);
      return deny(
        'TROTH_APPROVAL_QUEUED',
        `troth: ${card.summary.en} Queued for the user as operation ${card.operation_id}, terms ${card.revision}. Nothing ran. `
          + 'Retry this exact call after the user approves, or hand the task back; do not change the arguments to get a different answer.',
      );
    }

    if (!ledger.beginAsk(entry.key)) {
      return deny('TROTH_APPROVAL_IN_FLIGHT', `troth: ${card.operation_id} is already waiting for an answer. Do not run it twice.`);
    }
    if (settings.countInterruptions !== false) counters.interruptions++;
    notify(entry);

    let answer;
    try {
      answer = await askHuman(ctx, exec, card, { timeoutMs: settings.timeoutMs, clock });
    } catch (error) {
      // Leave no entry claimed: a stuck "asking" would lock these exact terms out for good.
      ledger.settle(entry.key, 'failed', { decision: 'failed' });
      throw error;
    }
    const { outcome, error } = answer;
    switch (outcome) {
      case 'allowed-once': {
        ledger.settle(entry.key, 'approved', {
          decision: 'allowed-once',
          approver: { kind: 'user' },
          provenance: { origin: 'user', via: 'approval-service' },
        });
        if (ledger.consume(card.operation_id, card.revision) !== 'granted') {
          // Only a parallel duplicate could have spent it first, and a second run is the one thing
          // an approval must never buy.
          return deny('TROTH_APPROVAL_ALREADY_USED', `troth: the approval for ${card.operation_id} ${card.revision} was already used once.`);
        }
        counters.granted++;
        log.info(`granted ${card.operation_id} ${card.revision}`);
        return allow(next);
      }
      case 'timeout':
        counters.timedOut++;
        ledger.settle(entry.key, 'expired', { decision: 'timeout' });
        log.warn(`timeout ${card.operation_id} ${card.revision}`);
        return handback('TROTH_APPROVAL_TIMEOUT', `nobody answered within ${Math.round(settings.timeoutMs / 60000)} minutes, so ${card.operation_id} is denied.`);
      case 'rejected':
      case 'cancelled':
      case 'unavailable':
        counters.denied++;
        ledger.settle(entry.key, 'denied', { decision: outcome });
        log.info(`denied ${card.operation_id} ${card.revision}: ${outcome}`);
        return handback('TROTH_APPROVAL_DENIED', `the user did not approve ${card.operation_id} (${outcome}).`);
      case 'unsupported':
        // dsh-ee's shape, for a platform whose approval seam this plugin cannot reach: the
        // registry's own ask path decides, and denies when approval is unsupported.
        ledger.settle(entry.key, 'failed', { decision: 'unsupported' });
        return { kind: 'ask', reason: askReason(card), displayReason: askDisplay(card) };
      default:
        ledger.settle(entry.key, 'failed', { decision: 'failed' });
        log.error(`ask failed ${card.operation_id} ${card.revision}`, error);
        return handback('TROTH_APPROVAL_GATE_FAILED', 'the approval request failed.');
    }
  }

  async function preExecute(exec, next) {
    try {
      return await decide(exec, next);
    } catch (error) {
      // A gate that cannot decide must fail shut. "It threw, so let it through" is how a gate dies.
      log.error('gate failed', error);
      return handback('TROTH_APPROVAL_GATE_FAILED', `the approval gate failed (${error?.message ?? error}).`);
    }
  }

  /**
   * The "needs you" queue. `resolve` is for trusted surfaces only — never for a tool the model
   * can call — because an approval is a fact about what the user said, not something an agent
   * can assert on the user's behalf.
   */
  async function resolve({ operation_id, revision, decision, approver, provenance } = {}) {
    const entry = ledger.get(operation_id, revision);
    if (!entry) return { ok: false, reason: 'no such request' };
    if (decision === 'approve') {
      const result = await ledger.grant(entry.key, { approver, provenance });
      if (result.ok) {
        notify(entry);
        log.info(`approved ${operation_id} ${revision} by ${approver.kind}`);
      }
      return result;
    }
    if (decision === 'deny') {
      // A refusal needs no citation: the worst a forged refusal can do is stop the agent.
      const settled = ledger.settle(entry.key, 'denied', { decision: 'rejected', approver, provenance });
      if (!settled) return { ok: false, reason: `request is ${entry.status}` };
      notify(entry);
      return { ok: true, entry };
    }
    return { ok: false, reason: 'decision must be approve or deny' };
  }

  const view = (entry) => ({
    operation_id: entry.card.operation_id,
    revision: entry.card.revision,
    summary: entry.card.summary,
    terms: entry.card.terms,
    expires_at: entry.card.expires_at,
    route: entry.route,
    status: entry.status,
  });

  return {
    preExecute,
    queue: {
      list: () => ledger.list().filter((entry) => entry.status === 'pending').map(view),
      resolve,
    },
    ledger,
    stats: () => ({ ...counters }),
    onChange: (watcher) => {
      watchers.add(watcher);
      return () => watchers.delete(watcher);
    },
  };
}
