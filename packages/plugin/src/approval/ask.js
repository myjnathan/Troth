/**
 * Asking a person, with a deadline.
 *
 * The platform's own `ask` decision waits for the approval service without a bound (the tools
 * registry awaits `approval.request` for as long as it takes). "Timeout denies" cannot be a
 * promise the gate makes on someone else's wait, so the gate owns the wait: it calls the same
 * service itself and races it against its own clock.
 *
 * adapted from dsh-ee (Apache-2.0), dsh-plugin/src/approval.ts — the `{ kind: 'ask', reason,
 * displayReason: { en, zh } }` decision is kept as the fallback for a platform whose approval
 * seam the plugin cannot reach; the registry denies it when approval is unsupported.
 */

import { optional } from '../config.js';

const VOCABULARY = new Set(['allowed-once', 'rejected', 'cancelled', 'unavailable']);

/** `reason` is what the model and the log see; the card's summary is already plain text. */
export function askReason(card) {
  return `troth: ${card.summary.en}`;
}

/** `displayReason` is what the person sees. Only the terms they need, and nothing renderable. */
export function askDisplay(card) {
  const t = card.terms;
  return {
    en: `${card.summary.en}\noperation ${card.operation_id} · terms ${card.revision} · action ${t.action} · data ${t.data} · agent level ${t.agent_level}`,
    zh: `${card.summary.zh}\n操作 ${card.operation_id} · 条款 ${card.revision} · 行动 ${t.action} · 密级 ${t.data} · Agent 等级 ${t.agent_level}`,
  };
}

/**
 * Returns one of the service's four outcomes, or:
 * - `timeout`     — nobody answered in time; the caller treats it as a denial
 * - `failed`      — the service threw; the caller hands back
 * - `unsupported` — no approval service to ask through
 */
export async function askHuman(ctx, exec, card, { timeoutMs, clock }) {
  const approval = optional(ctx, 'approval');
  if (typeof approval?.request !== 'function') return { outcome: 'unsupported' };
  // The service routes by agent: with no agent there is no session to audit to and no person to ask.
  if (!exec?.agent) return { outcome: 'unavailable' };

  const own = new AbortController();
  // Aborting our own controller on timeout tells the service to close its audit pair as
  // cancelled, instead of leaving an ask open that a late answer would later resolve.
  const signal = exec.signal ? AbortSignal.any([exec.signal, own.signal]) : own.signal;
  let timer;
  const timeout = new Promise((resolve) => {
    timer = clock.setTimeout(() => {
      own.abort();
      resolve({ outcome: 'timeout' });
    }, timeoutMs);
  });
  const request = Promise.resolve()
    .then(() => approval.request({
      agent: exec.agent,
      toolName: String(exec.name),
      callId: exec.callId,
      reason: askReason(card),
      displayReason: askDisplay(card),
      signal,
    }))
    .then(
      (outcome) => ({ outcome: VOCABULARY.has(outcome) ? outcome : 'unavailable' }),
      // The rejection handler stays attached even after the race is lost, so a late failure
      // after a timeout does not surface as an unhandled rejection.
      (error) => ({ outcome: 'failed', error }),
    );
  try {
    return await Promise.race([request, timeout]);
  } finally {
    clock.clearTimeout(timer);
  }
}
