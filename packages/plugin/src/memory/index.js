/**
 * Memory subsystem entry point.
 *
 * Source: written for Troth. No third-party code adapted. Loaded by ../../index.js inside its
 * own `ctx.effect`, so the disposer returned here removes exactly what this subsystem added.
 *
 * Why the platform services are taken at runtime: see the PROBE 1 note in ../../index.js — a
 * newer service declared in `inject` can leave the whole plugin stuck in `pending` on an older
 * platform. `storageDomain` is therefore read with `optional()` and the subsystem degrades
 * instead of failing.
 */

import { loggerFor } from '../config.js';
import { createMemory } from './memory.js';
import { createSearchIndex, unavailableIndex } from './search.js';
import { openMemoryStore } from './store.js';

/** Service key other subsystems use to reach memory: `ctx.get('trothMemory')`. */
export const MEMORY_SERVICE = 'trothMemory';

export { createMemory } from './memory.js';
export { createSearchIndex, unavailableIndex, PARTITIONS } from './search.js';
export { openMemoryStore, memoryDomainSpec, memoryTable } from './store.js';
export { MemoryPolicyError, canRead, decideWrite, requireViewer } from './policy.js';
export { buildQuery, tokenizeForIndex } from './tokenize.js';

/**
 * Mount memory.
 *
 * @param {object} ctx - Plugin context.
 * @param {object} [config] - Plugin config; `config.memory` tunes this subsystem.
 * @param {{ layout?: 'single' | 'per-record', indexPath?: string, defaultClassification?: string,
 * rankWindow?: number }} [config.memory]
 * @returns {Promise<() => Promise<void>>} disposer.
 */
export async function register(ctx, config = {}) {
  const log = loggerFor(ctx, 'memory');
  const settings = config?.memory ?? {};

  // A failure to open the store is fatal on purpose: it means durable memory cannot be read,
  // and starting an empty store would overwrite it. The caller (index.js) degrades the plugin.
  const store = await openMemoryStore(ctx, { layout: settings.layout, log });

  let index;
  try {
    index = await createSearchIndex({ path: settings.indexPath ?? ':memory:', log });
  } catch (error) {
    // Without an index, writes still work and reads by id still work; only search and listing
    // are unavailable, and they say so instead of answering wrongly.
    log.warn(`memory index unavailable: ${error?.message ?? error}`);
    index = unavailableIndex(`memory index unavailable: ${error?.message ?? error}`);
  }

  // The index is derived from the store, so it is rebuilt on every start rather than trusted.
  const memory = createMemory({ store, index, log, config: settings });
  memory.rebuildIndex();

  let unprovide;
  try {
    unprovide = ctx.provide?.(MEMORY_SERVICE, memory);
  } catch (error) {
    // Another fiber already provides the key, or the platform has no `provide`. Memory still
    // works through the returned disposer; only cross-subsystem lookup is missing.
    log.warn(`memory service not provided: ${error?.message ?? error}`);
  }

  return async () => {
    try {
      unprovide?.();
    } finally {
      memory.dispose();
      await store.close();
    }
  };
}
