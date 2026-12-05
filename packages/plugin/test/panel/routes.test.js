/**
 * Panel Host routes.
 *
 * These are the surface the person actually reads, so they are tested against a real gate
 * rather than a stub: the panel must never invent a number, and a route that cannot reach
 * its source has to say so instead of answering wrongly.
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { register as registerApproval } from '../../src/approval/index.js';
import { register as registerPanel, PANEL_PREFIX } from '../../src/panel/index.js';

/**
 * A context that captures registered routes and hands back a way to call them.
 *
 * `webServer.register` is the only thing the panel needs from the platform, so everything
 * else is absent on purpose: a route that depends on something else must degrade, not throw.
 */
function fakeHost() {
  const routes = new Map();
  return {
    ctx: {
      get: (name) => (name === 'webServer' ? { register: (route) => { routes.set(route.path, route); return () => routes.delete(route.path); } } : undefined),
      on: () => () => undefined,
      off: () => undefined,
    },
    call: async (path, request) => {
      const route = routes.get(`${PANEL_PREFIX}${path}`);
      assert.ok(route, `route ${path} was not registered`);
      return route.resource(request ?? new Request(`http://x${PANEL_PREFIX}${path}`));
    },
    paths: () => [...routes.keys()],
  };
}

/** A memory stub whose list/status/delete are observable, so the route is the thing under test. */
function fakeMemory(overrides = {}) {
  const calls = [];
  return {
    calls,
    memory: {
      status: () => ({ storage: 'memory', index: 'fts5', records: 3, pending: 1, degraded: {} }),
      list: (viewer, options) => {
        calls.push({ op: 'list', viewer, options });
        return [{ record: { id: 'm1', content: 'hello', classification: 'internal' }, partition: 'personal' }];
      },
      delete: async (id, viewer) => {
        calls.push({ op: 'delete', id, viewer });
      },
      ...overrides,
    },
  };
}

async function mount({ memory } = {}) {
  const host = fakeHost();
  await registerApproval(host.ctx, {});
  const dispose = await registerPanel(host.ctx, {
    panel: { personId: 'person-1' },
    ...(memory ? { memory: undefined } : {}),
  });
  // The panel reads memory through ctx.get, so inject it after mounting when a stub is given.
  if (memory) host.ctx.get = (name) => (name === 'webServer' ? { register: (r) => { host.paths(); return () => undefined; } } : name === 'trothMemory' ? memory : undefined);
  return { ...host, dispose };
}

test('routes are registered under the panel prefix', async () => {
  const host = fakeHost();
  await registerApproval(host.ctx, {});
  await registerPanel(host.ctx, {});
  assert.deepEqual(host.paths().sort(), [
    `${PANEL_PREFIX}/memory`,
    `${PANEL_PREFIX}/memory/delete`,
    `${PANEL_PREFIX}/queue/resolve`,
    `${PANEL_PREFIX}/state`,
  ].sort());
});

test('state reports the gate even when memory is absent', async () => {
  const host = await mount();
  const body = await (await host.call('/state')).json();
  assert.equal(body.ok, true);
  assert.ok(body.gate, 'the gate is mounted, so its counters must be present');
  assert.equal(typeof body.gate.stats.interruptions, 'number');
  assert.deepEqual(body.gate.queue, [], 'nothing queued yet, and an empty list is a real reading');
  assert.equal(body.memory, null, 'memory is not mounted, and that must be null rather than zeros');
});

test('state reports memory status when memory is mounted', async () => {
  const { memory } = fakeMemory();
  const host = fakeHost();
  await registerApproval(host.ctx, {});
  host.ctx.get = (name) =>
    name === 'webServer'
      ? { register: (route) => { host.routes?.set?.(route.path, route); return () => undefined; } }
      : name === 'trothMemory'
        ? memory
        : undefined;
  const routes = new Map();
  host.ctx.get = (name) =>
    name === 'webServer'
      ? { register: (route) => { routes.set(route.path, route); return () => routes.delete(route.path); } }
      : name === 'trothMemory'
        ? memory
        : undefined;
  await registerPanel(host.ctx, { panel: { personId: 'person-1' } });
  const res = await routes.get(`${PANEL_PREFIX}/state`).resource(new Request(`http://x${PANEL_PREFIX}/state`));
  const body = await res.json();
  assert.equal(body.memory.status.records, 3);
});

test('queue resolve refuses a non-POST', async () => {
  const host = await mount();
  const res = await host.call('/queue/resolve', new Request(`http://x${PANEL_PREFIX}/queue/resolve`));
  assert.equal(res.status, 405);
});

test('queue resolve refuses a body without an operation identity', async () => {
  const host = await mount();
  const res = await host.call(
    '/queue/resolve',
    new Request(`http://x${PANEL_PREFIX}/queue/resolve`, { method: 'POST', body: JSON.stringify({ decision: 'approve' }) }),
  );
  assert.equal(res.status, 400);
  const body = await res.json();
  assert.match(body.reason, /operation_id and revision are required/);
});

test('queue resolve refuses an unknown decision', async () => {
  const host = await mount();
  const res = await host.call(
    '/queue/resolve',
    new Request(`http://x${PANEL_PREFIX}/queue/resolve`, {
      method: 'POST',
      body: JSON.stringify({ operation_id: 'op_x', revision: 'r1', decision: 'maybe' }),
    }),
  );
  assert.equal(res.status, 400);
});

test('queue resolve reports a request that does not exist', async () => {
  const host = await mount();
  const res = await host.call(
    '/queue/resolve',
    new Request(`http://x${PANEL_PREFIX}/queue/resolve`, {
      method: 'POST',
      body: JSON.stringify({ operation_id: 'op_missing', revision: 'r1', decision: 'approve' }),
    }),
  );
  // 409, not 500: the panel asked about something that is not there, which is a conflict with
  // the queue's state rather than a fault in the panel.
  assert.equal(res.status, 409);
});

test('memory route is 503 when memory is not mounted, not an empty list', async () => {
  const host = await mount();
  const res = await host.call('/memory');
  assert.equal(res.status, 503, 'an unavailable source must not read as "no memories"');
});

test('memory delete refuses a non-POST once memory is mounted', async () => {
  const { memory } = fakeMemory();
  const routes = new Map();
  const ctx = {
    get: (name) =>
      name === 'webServer'
        ? { register: (route) => { routes.set(route.path, route); return () => routes.delete(route.path); } }
        : name === 'trothMemory'
          ? memory
          : undefined,
    on: () => () => undefined,
  };
  await registerApproval(ctx, {});
  await registerPanel(ctx, {});
  const res = await routes.get(`${PANEL_PREFIX}/memory/delete`).resource(
    new Request(`http://x${PANEL_PREFIX}/memory/delete`),
  );
  assert.equal(res.status, 405);
});

test('memory delete refuses a missing id', async () => {
  const { memory } = fakeMemory();
  const routes = new Map();
  const ctx = {
    get: (name) =>
      name === 'webServer'
        ? { register: (route) => { routes.set(route.path, route); return () => routes.delete(route.path); } }
        : name === 'trothMemory'
          ? memory
          : undefined,
    on: () => () => undefined,
  };
  await registerApproval(ctx, {});
  await registerPanel(ctx, {});
  const res = await routes.get(`${PANEL_PREFIX}/memory/delete`).resource(
    new Request(`http://x${PANEL_PREFIX}/memory/delete`, { method: 'POST', body: JSON.stringify({}) }),
  );
  assert.equal(res.status, 400);
});

test('memory delete is 503 when memory is not mounted', async () => {
  // Availability before validation: telling someone "POST only" about a feature that does not
  // exist is a worse answer than telling them it is not there.
  const host = await mount();
  const res = await host.call('/memory/delete', new Request(`http://x${PANEL_PREFIX}/memory/delete`));
  assert.equal(res.status, 503);
});

test('memory delete reaches memory with the panel viewer', async () => {
  const { memory, calls } = fakeMemory();
  const routes = new Map();
  const ctx = {
    get: (name) =>
      name === 'webServer'
        ? { register: (route) => { routes.set(route.path, route); return () => routes.delete(route.path); } }
        : name === 'trothMemory'
          ? memory
          : undefined,
    on: () => () => undefined,
  };
  await registerApproval(ctx, {});
  await registerPanel(ctx, { panel: { personId: 'person-1' } });
  const res = await routes.get(`${PANEL_PREFIX}/memory/delete`).resource(
    new Request(`http://x${PANEL_PREFIX}/memory/delete`, { method: 'POST', body: JSON.stringify({ id: 'm1' }) }),
  );
  assert.equal(res.status, 200);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].op, 'delete');
  assert.equal(calls[0].id, 'm1');
  // The viewer is what makes the delete legitimate: it must name the person and claim personal
  // ownership, so the store decides visibility from the viewer rather than from the request.
  assert.equal(calls[0].viewer.id, 'person-1');
  assert.equal(calls[0].viewer.personalOwner, 'person-1');
  assert.equal(calls[0].viewer.role, 'person');
});

test('unload removes every route it registered', async () => {
  const host = fakeHost();
  const registered = new Map();
  host.ctx.get = (name) =>
    name === 'webServer'
      ? { register: (route) => { registered.set(route.path, route); return () => registered.delete(route.path); } }
      : undefined;
  await registerApproval(host.ctx, {});
  const dispose = await registerPanel(host.ctx, {});
  assert.equal(registered.size, 4);
  dispose();
  assert.equal(registered.size, 0, 'a panel left behind would keep answering with stale state');
});

test('a missing webServer degrades instead of throwing', async () => {
  const ctx = { get: () => undefined, on: () => () => undefined };
  const dispose = await registerPanel(ctx, {});
  assert.equal(typeof dispose, 'function');
  assert.doesNotThrow(() => dispose());
});
