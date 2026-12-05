import assert from 'node:assert/strict';
import { test } from 'node:test';

import { WEEK_MS, createInterruptionCounter } from '../../src/lifecycle/interruptions.js';

test('every ask that reached the person is counted, by cause', () => {
  let now = 1_000;
  const counter = createInterruptionCounter({ now: () => now });
  counter.record('approval', { tool: 'troth_start_task', outcome: 'allowed-once' }, 's1');
  now += 10;
  counter.record('question', { questions: 1 }, 's1');
  now += 10;
  counter.record('approval', { tool: 'write', outcome: 'rejected' }, 's2');

  const all = counter.summary();
  assert.equal(all.window, 3);
  assert.deepEqual(all.byKind, { approval: 2, question: 1 });
  assert.equal(all.lastAt, 1_020);
  assert.equal(counter.summary('s1').window, 2);
  assert.equal(counter.summary('s2').window, 1);
});

test('the budget is weekly: an ask older than the window stops counting', () => {
  let now = 0;
  const counter = createInterruptionCounter({ now: () => now, windowMs: WEEK_MS });
  counter.record('approval');
  now += WEEK_MS - 1;
  assert.equal(counter.summary().window, 1);
  now += 2;
  assert.equal(counter.summary().window, 0, 'last week\'s interruption is not this week\'s');
  assert.equal(counter.summary().allTime, 1, 'the running total still remembers it');
});

test('rows survive a round trip so a durable owner can persist them', () => {
  const counter = createInterruptionCounter({ now: () => 5 });
  counter.record('approval', { tool: 'write' }, 's1');
  const saved = counter.snapshot();

  const restored = createInterruptionCounter({ now: () => 6 });
  restored.restore([...saved, { at: 'nonsense' }, null]);
  assert.equal(restored.summary().window, 1);
  assert.equal(restored.summary('s1').window, 1);
});
