/**
 * Panel subsystem — the Host half of the visible surface.
 *
 * Why this exists: the first condition for handing work to an agent is that you can SEE it.
 * A governance layer that only appears when it blocks you is not perceivable — and an
 * invisible layer cannot be trusted with anything consequential. Every number on the panel
 * is therefore read from the live gate and memory, never cached or estimated.
 *
 * The Client half (client.js) fetches these routes. It is the person's own UI, so queue
 * resolution carries provenance marking it as a trusted surface — the ledger refuses a
 * grant that cannot say where it came from.
 *
 * Source: written for Troth. No third-party code adapted.
 */

import { loggerFor, optional } from '../config.js';
import { gateOf } from '../approval/index.js';

export const PANEL_PREFIX = '/api/troth';

/** How many memory entries the panel lists. The store can hold far more; this is a window. */
const MEMORY_WINDOW = 50;

/**
 * The viewer the panel reads memory as.
 *
 * The panel is the person's own screen, so it reads as that person. Until the identity
 * server exists there is no authenticated identity to derive this from, so it comes from
 * config and defaults to a local placeholder — which is exactly why organizational
 * deployment is not safe yet. `docs/ARCHITECTURE.md` §1: identity must be server-issued.
 */
function viewerFor(config) {
  const id = config?.panel?.personId ?? 'local';
  return { id, role: 'person', trust: 'managed', personalOwner: id };
}

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
  });
}

/** A gate that is not mounted yet is a degraded panel, not a broken page. */
function unavailable(what) {
  return json({ ok: false, reason: `${what} is not available` }, 503);
}

export async function register(ctx, config = {}) {
  const log = loggerFor(ctx, 'panel');
  const web = optional(ctx, 'webServer');
  if (!web) {
    log.warn('webServer unavailable: the panel has no HTTP surface');
    return () => undefined;
  }

  const viewer = viewerFor(config);
  const disposers = [];

  const route = (path, resource) => {
    try {
      disposers.push(web.register({ kind: 'exact', path: `${PANEL_PREFIX}${path}`, resource }));
    } catch (error) {
      // A duplicate (kind, path) is a composition-level misconfiguration, not a runtime
      // condition to paper over.
      log.error(`route ${path} failed: ${error?.message ?? error}`);
    }
  };

  /** Everything the panel needs in one read, so a refresh cannot show a half-updated view. */
  route('/state', async () => {
    const gate = gateOf(ctx);
    const memory = optional(ctx, 'trothMemory');

    let queue = [];
    let stats = null;
    if (gate) {
      queue = gate.queue.list();
      stats = gate.stats();
    }

    let memoryState = null;
    if (memory) {
      try {
        memoryState = memory.status();
      } catch (error) {
        log.warn(`memory status failed: ${error?.message ?? error}`);
      }
    }

    return json({
      ok: true,
      gate: gate ? { queue, stats } : null,
      memory: memory ? { status: memoryState } : null,
    });
  });

  route('/memory', async (request) => {
    const memory = optional(ctx, 'trothMemory');
    if (!memory) return unavailable('memory');
    const limit = Number(new URL(request.url).searchParams.get('limit')) || MEMORY_WINDOW;
    try {
      const found = memory.list(viewer, { limit: Math.min(limit, 200) });
      return json({
        ok: true,
        entries: found.map(({ record, partition }) => ({ ...record, partition })),
      });
    } catch (error) {
      // An unavailable index throws rather than answering wrongly; say so instead.
      return json({ ok: false, reason: String(error?.message ?? error) }, 503);
    }
  });

  /**
   * Approve or deny one queued operation.
   *
   * User-only by construction: this is an HTTP route the panel calls, not a tool the model
   * can reach. The ledger still requires provenance, so a forged request without it is
   * refused — text from outside is never the user's approval.
   */
  route('/queue/resolve', async (request) => {
    const gate = gateOf(ctx);
    if (!gate) return unavailable('the approval gate');
    if (request.method !== 'POST') return json({ ok: false, reason: 'POST only' }, 405);

    let body;
    try {
      body = await request.json();
    } catch {
      return json({ ok: false, reason: 'body must be JSON' }, 400);
    }
    const { operation_id: operationId, revision, decision } = body ?? {};
    if (typeof operationId !== 'string' || typeof revision !== 'string') {
      return json({ ok: false, reason: 'operation_id and revision are required' }, 400);
    }
    if (decision !== 'approve' && decision !== 'deny') {
      return json({ ok: false, reason: 'decision must be approve or deny' }, 400);
    }

    const result = await gate.queue.resolve({
      operation_id: operationId,
      revision,
      decision,
      approver: { kind: 'user' },
      provenance: { origin: 'user', via: 'troth-panel' },
    });
    return json(result, result.ok ? 200 : 409);
  });

  route('/memory/delete', async (request) => {
    const memory = optional(ctx, 'trothMemory');
    if (!memory) return unavailable('memory');
    if (request.method !== 'POST') return json({ ok: false, reason: 'POST only' }, 405);
    let body;
    try {
      body = await request.json();
    } catch {
      return json({ ok: false, reason: 'body must be JSON' }, 400);
    }
    const id = body?.id;
    if (typeof id !== 'string' || id === '') return json({ ok: false, reason: 'id is required' }, 400);
    try {
      await memory.delete(id, viewer);
      return json({ ok: true });
    } catch (error) {
      return json({ ok: false, reason: String(error?.message ?? error) }, 409);
    }
  });

  log.info(`panel routes registered under ${PANEL_PREFIX}`);
  return function dispose() {
    for (const off of disposers) {
      try {
        off?.();
      } catch {
        /* a route already gone is not worth failing unload over */
      }
    }
  };
}
