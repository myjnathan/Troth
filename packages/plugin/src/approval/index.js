/**
 * Troth approval subsystem.
 *
 * Registers the gate on `tools/pre-execute` and hands back a disposer, so unloading removes
 * exactly what this subsystem added.
 *
 * adapted from dsh-ee (Apache-2.0), dsh-plugin/src/approval.ts — registerApproval().
 */

import { loggerFor } from '../config.js';
import { createGate } from './gate.js';

export { createGate } from './gate.js';
export { createLedger, approverProblem } from './ledger.js';
export { buildCard, describeArgs, plain, verifyCard, POLICY_VERSION } from './card.js';
export { ACTIONS, AGENT_LEVELS, DATA_CLASSES, consequenceOf, decide, resolveFactors, routeOf, urgencyOf } from './classify.js';

const gates = new WeakMap();

/**
 * The live gate of one context, for host-side surfaces that show or resolve the queue. It is
 * deliberately not a service and not a tool: a model that could reach `resolve` could approve
 * its own actions.
 */
export function gateOf(ctx) {
  return gates.get(ctx);
}

export async function register(ctx, config = {}) {
  const log = loggerFor(ctx, 'approval');
  const gate = createGate(ctx, config);
  const event = 'tools/pre-execute';
  const off = ctx.on(event, gate.preExecute);
  gates.set(ctx, gate);
  log.info(`gate listening on ${event}`);
  return function dispose() {
    if (gates.get(ctx) === gate) gates.delete(ctx);
    return typeof off === 'function' ? off() : ctx.off?.(event, gate.preExecute);
  };
}
