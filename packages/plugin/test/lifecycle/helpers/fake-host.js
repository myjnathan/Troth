/**
 * A stand-in for the Cordis context and the services this subsystem takes at runtime.
 *
 * WHY hand-written instead of the platform's own test harness: the tests must run on plain
 * `node --test` with no new dependency, and they must exercise the real registration path —
 * the same listeners, guard, tools, and disposers the plugin installs.
 */

import { randomUUID } from 'node:crypto';

export function createFakeHost({ services = {} } = {}) {
  const listeners = new Map();
  const tools = new Map();
  const guards = [];
  const sections = [];
  const contexts = [];
  const logs = [];

  const allServices = {
    // The platform's approval seam: policy first, then the answerer waterfall, fail closed.
    approval: {
      async request(request) {
        return waterfall('approval/request', request, () => 'unavailable');
      },
    },
    userQuestions: {
      async ask(request) {
        return waterfall('user-questions/request', request, () => {
          throw new Error('NO_PROVIDER');
        });
      },
    },
    ...services,
  };

  const host = {
    logger: {
      info: (...args) => logs.push(['info', ...args]),
      warn: (...args) => logs.push(['warn', ...args]),
      error: (...args) => logs.push(['error', ...args]),
    },
    on(name, listener, options) {
      const prepend = options === true || options?.prepend === true;
      const list = listeners.get(name) ?? [];
      if (prepend) list.unshift(listener);
      else list.push(listener);
      listeners.set(name, list);
      return () => {
        const index = list.indexOf(listener);
        if (index >= 0) list.splice(index, 1);
        return true;
      };
    },
    get(name) {
      return allServices[name];
    },
    tools: {
      register(definition) {
        tools.set(definition.name, definition);
        return () => tools.delete(definition.name);
      },
      guard(guard) {
        guards.push(guard);
        return () => {
          const index = guards.indexOf(guard);
          if (index >= 0) guards.splice(index, 1);
        };
      },
    },
    systemPrompt: {
      section(section) {
        sections.push(section);
        return () => sections.splice(sections.indexOf(section), 1);
      },
      context(context) {
        contexts.push(context);
        return () => contexts.splice(contexts.indexOf(context), 1);
      },
      getSectionOrder: () => 0,
      getContextOrder: () => 0,
    },
  };

  function emit(name, ...args) {
    for (const listener of [...(listeners.get(name) ?? [])]) listener(...args);
  }

  async function serial(name, payload) {
    for (const listener of [...(listeners.get(name) ?? [])]) await listener(payload);
  }

  async function waterfall(name, payload, base) {
    const list = [...(listeners.get(name) ?? [])];
    let index = 0;
    const next = async () => {
      const listener = list[index++];
      return listener === undefined ? base() : listener(payload, next);
    };
    return next();
  }

  // A real Cordis context dispatches through itself; tests use the same surface.
  host.emit = emit;
  host.serial = serial;
  host.waterfall = waterfall;

  /**
   * One tool call through the platform's order: pre-execute policy, then approval for an
   * `ask`, then guards, then the body. The order is what the denial depends on.
   */
  async function callTool(name, args, { agent, callId = randomUUID(), toolSet = {} } = {}) {
    const exec = {
      name,
      arguments: args,
      agent,
      callId,
      toolSet,
      signal: new AbortController().signal,
      concluded: false,
    };
    const failure = (reason) => ({
      isError: true,
      content: [{ type: 'text', text: `Error: ${reason}` }],
      reason,
    });
    let decision = await waterfall('tools/pre-execute', exec, () => ({ kind: 'allow' }));
    if (decision.kind === 'ask') {
      const outcome = allServices.approval === undefined
        ? 'unavailable'
        : await allServices.approval.request({
          agent,
          toolName: name,
          callId,
          reason: decision.reason,
          displayReason: decision.displayReason,
          signal: exec.signal,
        });
      decision = outcome === 'allowed-once'
        ? { kind: 'allow' }
        : { kind: 'deny', reason: `approval ${outcome}` };
    }
    if (decision.kind === 'deny') return failure(decision.reason);
    for (const guard of [...guards]) {
      const denial = guard(exec);
      if (denial !== undefined) return failure(typeof denial === 'string' ? denial : denial.reason);
    }
    const definition = tools.get(name);
    if (definition === undefined) return failure(`unknown tool "${name}"`);
    try {
      const value = await definition.execute(args, {
        ...exec,
        concludeTurn() {
          exec.concluded = true;
        },
        deferContext() {},
      });
      return {
        isError: false,
        value,
        content: definition.output.render(args, value),
        concluded: exec.concluded,
      };
    } catch (error) {
      return failure(error.message);
    }
  }

  return { host, tools, guards, sections, contexts, logs, listeners, emit, serial, waterfall, callTool };
}

export function userMessage(text, kind = 'user') {
  return {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind },
  };
}

export function assistantMessage(text) {
  return {
    id: randomUUID(),
    role: 'assistant',
    content: text === '' ? [] : [{ type: 'text', text }],
    source: { kind: 'model', provider: 'fake', model: 'fake' },
  };
}

export function createFakeAgent({ id = 'session-1', origin, events = [] } = {}) {
  const session = { id, header: { origin }, events, snapshotEvents: () => session.events };
  return {
    id,
    session,
    steered: [],
    followed: [],
    injected: [],
    steer(message) {
      this.steered.push(message);
    },
    followup(message) {
      this.followed.push(message);
    },
    inject(message) {
      this.injected.push(message);
    },
    async whenIdle() {},
  };
}

/** Append one event to the session log and publish it on the post-commit feed. */
export function commit(host, agent, type, data) {
  const event = { type, seq: agent.session.events.length, time: 1_700_000_000_000, data };
  agent.session.events.push(event);
  host.emit('session/event', agent.session, event);
  return event;
}

/** Let queued microtasks (the after-idle demand) run. */
export async function flush(times = 3) {
  for (let index = 0; index < times; index++) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}
