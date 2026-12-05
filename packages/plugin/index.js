/**
 * Troth — Host plugin.
 *
 * Cross-harness identity, memory, and accountability layer. See docs/PHILOSOPHY.md.
 *
 * PROBE 1 — dependency declaration rule.
 * Declare here ONLY services that have existed since the platform's earliest supported
 * version. A newer service declared `required: false` can leave this entire plugin stuck
 * in `pending` on older platforms (login and directory 404, no diagnostic).
 *
 * Everything else is taken at runtime with `ctx.get(name)` and degrades to a no-op when
 * absent. This is not a style preference — it is the difference between loading and not.
 *
 * Sources: adapted from dsh-ee (Apache-2.0), dsh-plugin/src/index.ts. See NOTICE.
 */

export const name = 'troth';

/** Only long-standing core services. See the rule above. */
export const inject = {
  tools: { required: true },
};

export function apply(ctx, config) {
  const log = (...args) => ctx.logger?.('troth')?.info(...args) ?? undefined;

  // Each subsystem registers inside its own ctx.effect and returns its disposer, so
  // unload removes exactly what it added. Subsystems are loaded defensively: a failure in
  // one must not take the whole plugin down.
  const subsystems = [
    ['memory', () => import('./src/memory/index.js')],
    ['approval', () => import('./src/approval/index.js')],
    ['lifecycle', () => import('./src/lifecycle/index.js')],
    // Loaded last: it reads the gate and memory the others mount, and it is the surface the
    // person actually sees. A panel without them is a degraded panel, not a broken one.
    ['panel', () => import('./src/panel/index.js')],
  ];

  for (const [id, load] of subsystems) {
    ctx.effect(async () => {
      let dispose;
      try {
        const mod = await load();
        dispose = await mod.register(ctx, config ?? {});
        log(`subsystem ready: ${id}`);
      } catch (error) {
        // Degrade, don't crash. A missing subsystem is a degraded product, not a dead one.
        log(`subsystem unavailable: ${id} — ${error?.message ?? error}`);
        return undefined;
      }
      return typeof dispose === 'function' ? dispose : undefined;
    });
  }
}
