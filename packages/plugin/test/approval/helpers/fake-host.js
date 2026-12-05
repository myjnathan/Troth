/**
 * Fakes of the Host surface the gate touches.
 *
 * Only what the runtime inspection promises is faked: the approval service (`request`), the
 * logger, and `ctx.on` returning a disposer. Anything more would test the fake, not the gate.
 */

export function fakeClock(start = 1_700_000_000_000) {
  let now = start;
  let seq = 0;
  const timers = new Map();
  return {
    now: () => now,
    /** Every delay the gate asked for, so a test can assert the 30-minute default. */
    delays: [],
    setTimeout(fn, ms) {
      const id = ++seq;
      this.delays.push(ms);
      timers.set(id, { at: now + ms, fn });
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
    },
    advance(ms) {
      now += ms;
      for (const [id, timer] of [...timers].sort((a, b) => a[1].at - b[1].at)) {
        if (timer.at > now) continue;
        timers.delete(id);
        timer.fn();
      }
    },
  };
}

export function fakeCtx({ approval } = {}) {
  const listeners = [];
  const lines = [];
  const record = (level) => (...args) => {
    lines.push([level, ...args]);
  };
  return {
    get: (name) => (name === 'approval' ? approval : undefined),
    logger: { info: record('info'), warn: record('warn'), error: record('error') },
    on(event, listener) {
      const entry = { event, listener };
      listeners.push(entry);
      return () => {
        const index = listeners.indexOf(entry);
        if (index < 0) return false;
        listeners.splice(index, 1);
        return true;
      };
    },
    listeners,
    lines,
  };
}

/** An approval service whose answer each test controls: a value, or a function of the request. */
export function fakeApproval(answer = 'allowed-once') {
  const calls = [];
  return {
    calls,
    request(req) {
      calls.push(req);
      const outcome = typeof answer === 'function' ? answer(req, calls.length) : answer;
      return outcome && typeof outcome.then === 'function' ? outcome : Promise.resolve(outcome);
    },
  };
}

export function exec(name, args = {}, agentId = 's1') {
  return { name, arguments: args, agent: { id: agentId }, callId: `call-${name}` };
}

export const next = () => ({ kind: 'allow' });

/** Let queued microtasks and immediates run, so a call has reached the ask before we assert. */
export const tick = () => new Promise((resolve) => setImmediate(resolve));
