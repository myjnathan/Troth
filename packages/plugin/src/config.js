/**
 * Shared configuration and small helpers for Troth subsystems.
 *
 * Sources: adapted from dsh-ee (Apache-2.0), dsh-plugin/src/config.ts. See NOTICE.
 */

/** Services we take at runtime and degrade without. Never declare these in `inject`. */
export const OPTIONAL_SERVICES = [
  'storageDomain',
  'credentials',
  'approval',
  'userQuestions',
  'schedule',
  'agentTeams',
  'subagents',
  'sessionProjections',
];

/**
 * Read one optional service. Returns undefined when the platform does not provide it, so
 * callers can degrade instead of throwing. See the PROBE 1 rule in ../../index.js.
 */
export function optional(ctx, name) {
  try {
    return ctx.get?.(name) ?? ctx[name];
  } catch {
    return undefined;
  }
}

/** A logger that never throws, even when the platform has no logger. */
export function loggerFor(ctx, scope) {
  const emit = (level) => (...args) => {
    try {
      ctx.logger?.[level]?.(`troth:${scope}`, ...args);
    } catch {
      /* logging must never break a subsystem */
    }
  };
  return { info: emit('info'), warn: emit('warn'), error: emit('error') };
}

/** Default configuration. Tunable values belong in the plugin's Config, not in code. */
export const DEFAULTS = Object.freeze({
  /** Approval card timeout. Timeout denies — it never waits forever. */
  approvalTimeoutMs: 30 * 60 * 1000,
  /** Interruption budget is tracked, not just respected. */
  countInterruptions: true,
});
