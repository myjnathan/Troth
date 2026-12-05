import test from 'node:test';
import assert from 'node:assert/strict';

import {
  ACTIONS, AGENT_LEVELS, DATA_CLASSES, consequenceOf, decide, resolveFactors, routeOf, urgencyOf,
} from '../../src/approval/classify.js';

/**
 * The table a person can read, written out by hand from the rule: product of action × data ×
 * agent weights, light at ≤ 4 unless the action is send/execute, beyond at ≥ 24. Index = level − 1.
 */
const EXPECT = {
  read: {
    public: ['light', 'light', 'light'],
    internal: ['heavy', 'light', 'light'],
    confidential: ['heavy', 'heavy', 'light'],
    restricted: ['beyond', 'heavy', 'heavy'],
  },
  write: {
    public: ['heavy', 'light', 'light'],
    internal: ['heavy', 'heavy', 'light'],
    confidential: ['beyond', 'heavy', 'heavy'],
    restricted: ['beyond', 'beyond', 'heavy'],
  },
  send: {
    public: ['heavy', 'heavy', 'heavy'],
    internal: ['heavy', 'heavy', 'heavy'],
    confidential: ['beyond', 'beyond', 'heavy'],
    restricted: ['beyond', 'beyond', 'beyond'],
  },
  execute: {
    public: ['heavy', 'heavy', 'heavy'],
    internal: ['beyond', 'heavy', 'heavy'],
    confidential: ['beyond', 'beyond', 'heavy'],
    restricted: ['beyond', 'beyond', 'beyond'],
  },
};

test('four risk classes × four data classes × three agent levels × both urgency values', () => {
  let checked = 0;
  for (const action of ACTIONS) {
    for (const data of DATA_CLASSES) {
      for (const level of AGENT_LEVELS) {
        for (const urgent of [false, true]) {
          const consequence = EXPECT[action][data][level - 1];
          const want = consequence === 'light' ? 'auto' : consequence === 'heavy' ? (urgent ? 'interrupt' : 'queue') : 'handback';
          const got = decide({ action, data, agentLevel: level }, { urgent, harm: urgent ? 'harm' : null });
          const label = `${action}/${data}/L${level} urgent=${urgent}`;
          assert.equal(got.consequence, consequence, label);
          assert.equal(got.route, want, label);
          checked++;
        }
      }
    }
  }
  assert.equal(checked, 96);
});

test('consequence decides whether to ask; urgency decides interrupt or queue', () => {
  assert.equal(routeOf('light', false), 'auto');
  assert.equal(routeOf('light', true), 'auto');
  assert.equal(routeOf('heavy', false), 'queue');
  assert.equal(routeOf('heavy', true), 'interrupt');
  assert.equal(routeOf('beyond', false), 'handback');
  assert.equal(routeOf('beyond', true), 'handback');
});

test('outbound and executed work is never automatic', () => {
  for (const action of ['send', 'execute']) {
    for (const data of DATA_CLASSES) {
      for (const level of AGENT_LEVELS) {
        for (const urgent of [false, true]) {
          assert.notEqual(decide({ action, data, agentLevel: level }, { urgent, harm: 'x' }).route, 'auto');
        }
      }
    }
  }
});

test('unknown input is counted as the most severe value, not the most likely one', () => {
  const verdict = consequenceOf({});
  assert.equal(verdict.action, 'execute');
  assert.equal(verdict.data, 'restricted');
  assert.equal(verdict.agentLevel, 1);
  assert.equal(verdict.consequence, 'beyond');
  assert.equal(verdict.why.length, 3);
  const unknownLevel = consequenceOf({ action: 'read', data: 'internal', agentLevel: 9 });
  assert.equal(unknownLevel.agentLevel, 1);
  assert.equal(unknownLevel.consequence, 'heavy');
});

test('an urgency claim without a stated harm does not count', () => {
  assert.deepEqual(urgencyOf({ troth: { urgent: true } }), { urgent: false, harm: null });
  assert.deepEqual(urgencyOf({ troth: { urgent: true, harm: '  ' } }), { urgent: false, harm: null });
  assert.deepEqual(urgencyOf({ troth: { urgent: 'yes', harm: 'leak' } }), { urgent: false, harm: null });
  assert.deepEqual(urgencyOf({ troth: { urgent: true, harm: ' leak ' } }), { urgent: true, harm: 'leak' });
  assert.deepEqual(urgencyOf(undefined), { urgent: false, harm: null });
});

test('classification comes from rules only: first match wins, a throwing rule does not match', () => {
  const settings = {
    agentLevel: 2,
    agentLevels: { s9: 3 },
    rules: [
      { tool: /^read_/, action: 'read', data: 'internal' },
      { tool: 'read_note', action: 'read', data: 'confidential' },
      { tool: (name) => name.startsWith('mcp_'), action: 'execute', data: 'restricted' },
      { tool: () => { throw new Error('bad rule'); }, action: 'read', data: 'public' },
    ],
  };
  assert.deepEqual(resolveFactors({ tool: 'read_note', agentId: 's1', settings }), {
    action: 'read', data: 'internal', agentLevel: 2, matched: true,
  });
  assert.equal(resolveFactors({ tool: 'mcp_mail', agentId: 's1', settings }).action, 'execute');
  assert.deepEqual(resolveFactors({ tool: 'anything', agentId: 's1', settings }), {
    action: undefined, data: undefined, agentLevel: 2, matched: false,
  });
  assert.equal(resolveFactors({ tool: 'read_note', agentId: 's9', settings }).agentLevel, 3);
  assert.equal(resolveFactors({ tool: 'read_note', agentId: 's1', settings: { rules: [] } }).agentLevel, 1);
});
