/**
 * Filter order: permission and classification are applied in SQL, before anything is returned.
 *
 * Source: written for Troth's test suite. No third-party code adapted.
 *
 * The failure this guards against is not a wrong result set — it is a wrong result set that
 * looks right because the caller filtered afterwards. A caller that MATCHes and then filters in
 * JavaScript has already pulled rows it may not read into the process, and has already let
 * unreadable rows consume the result budget. These tests therefore check the statement itself,
 * not just the final answer.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { createSearchIndex, buildSearchSql, MissingVisibilityScopeError } from '../../src/memory/search.js';
import { createMemory } from '../../src/memory/memory.js';
import { memoryTable } from '../../src/memory/store.js';
import { memoryRecordSchema } from '../../src/memory/schema.js';
import { sequentialIds, steppingClock } from './helpers.js';

const alice = { id: 'u_alice', role: 'person', trust: 'managed', orgId: 'org_acme', clearance: 'internal', personalOwner: 'u_alice' };

function record(overrides) {
  return {
    id: 'mem_x',
    ownership: 'personal',
    owner: 'u_alice',
    agent: null,
    scope: 'default',
    type: 'note',
    classification: 'internal',
    content: '张三负责支付网关',
    source_ref: null,
    rev: 1,
    origin: { sessionId: null },
    valid_from: 1_700_000_000_000,
    valid_to: null,
    created_by: 'u_alice',
    approved_by: null,
    superseded_by: null,
    ...overrides,
  };
}

/** An index preloaded with one row per visibility case, all matching the same query. */
async function seededIndex() {
  const index = await createSearchIndex();
  index.rebuild([
    record({ id: 'p_alice', ownership: 'personal', owner: 'u_alice', content: '张三负责支付网关' }),
    record({ id: 'p_bob', ownership: 'personal', owner: 'u_bob', content: '张三负责支付网关' }),
    record({ id: 'o_internal', ownership: 'organizational', owner: 'org_acme', classification: 'internal' }),
    record({ id: 'o_secret', ownership: 'organizational', owner: 'org_acme', classification: 'secret' }),
    record({ id: 'o_other_org', ownership: 'organizational', owner: 'org_other', classification: 'public' }),
  ]);
  return index;
}

const ids = rows => rows.map(row => row.id).sort();

test('the builder refuses to emit a MATCH statement without a complete visibility scope', () => {
  const match = '"张三"';
  assert.throws(() => buildSearchSql('organizational', { match }), MissingVisibilityScopeError);
  assert.throws(() => buildSearchSql('personal', { match }), MissingVisibilityScopeError);
  assert.throws(() => buildSearchSql('organizational', { match, acl: {} }), MissingVisibilityScopeError);
  assert.throws(() => buildSearchSql('organizational', { match, acl: { owner: 'org_acme' } }), MissingVisibilityScopeError);
  assert.throws(() => buildSearchSql('organizational', { match, acl: { owner: 'org_acme', clearance: 'nope' } }), MissingVisibilityScopeError);
  assert.throws(() => buildSearchSql('personal', { match, acl: { owner: '' } }), MissingVisibilityScopeError);
  assert.throws(() => buildSearchSql('personal', { match, acl: 'u_alice' }), MissingVisibilityScopeError);
  assert.throws(() => buildSearchSql('team', { match, acl: { owner: 'u_alice' } }), MissingVisibilityScopeError);
});

test('permission and classification predicates are inside the same statement as MATCH', () => {
  const { sql, params } = buildSearchSql('organizational', {
    acl: { owner: 'org_acme', clearance: 'internal' },
    match: '"张三"',
    limit: 5,
  });
  assert.match(sql, /c\.owner = \?/);
  assert.match(sql, /c\.classification IN \(\?, \?\)/);
  assert.match(sql, /org_fts MATCH \?/);
  // The visibility terms come before the MATCH term in the statement, and the parameters are
  // bound in that order — there is no place for a row to slip through between them.
  assert.ok(sql.indexOf('c.owner = ?') < sql.indexOf('MATCH ?'));
  assert.ok(sql.indexOf('c.classification IN') < sql.indexOf('MATCH ?'));
  assert.deepEqual(params.slice(0, 3), ['org_acme', 'public', 'internal']);
  assert.equal(params.at(-3), '"张三"');
});

test('the personal statement carries the owner predicate and no clearance', () => {
  const { sql, params } = buildSearchSql('personal', { acl: { owner: 'u_alice' }, match: '"张三"' });
  assert.match(sql, /c\.owner = \?/);
  assert.doesNotMatch(sql, /classification IN/);
  assert.deepEqual(params.slice(0, 1), ['u_alice']);
});

test('a single-character query keeps the same visibility predicate', () => {
  const { sql } = buildSearchSql('organizational', {
    acl: { owner: 'org_acme', clearance: 'internal' },
    match: null,
    scan: ['张'],
    limit: 5,
  });
  assert.match(sql, /c\.owner = \?/);
  assert.match(sql, /c\.classification IN \(\?, \?\)/);
  assert.match(sql, /c\.tokens LIKE \? ESCAPE/);
  assert.doesNotMatch(sql, /MATCH/);
});

test('each partition statement touches only its own tables', () => {
  const personal = buildSearchSql('personal', { acl: { owner: 'u_alice' }, match: '"张三"' }).sql;
  const organizational = buildSearchSql('organizational', { acl: { owner: 'org_acme', clearance: 'secret' }, match: '"张三"' }).sql;
  assert.match(personal, /personal_memories/);
  assert.doesNotMatch(personal, /org_memories|org_fts/);
  assert.match(organizational, /org_memories/);
  assert.doesNotMatch(organizational, /personal_memories|personal_fts/);
});

test('the statement itself never returns a row the scope excludes', async () => {
  const index = await seededIndex();
  const match = '"张三"';

  const personal = index.search('personal', { acl: { owner: 'u_alice' }, match, limit: 50 });
  assert.deepEqual(ids(personal), ['p_alice']);

  const internal = index.search('organizational', { acl: { owner: 'org_acme', clearance: 'internal' }, match, limit: 50 });
  assert.deepEqual(ids(internal), ['o_internal']);

  const cleared = index.search('organizational', { acl: { owner: 'org_acme', clearance: 'secret' }, match, limit: 50 });
  assert.deepEqual(ids(cleared), ['o_internal', 'o_secret']);

  const outsider = index.search('organizational', { acl: { owner: 'org_other', clearance: 'secret' }, match, limit: 50 });
  assert.deepEqual(ids(outsider), ['o_other_org']);

  index.close();
});

test('an unreadable row cannot crowd a readable one out of the result budget', async () => {
  const index = await createSearchIndex();
  // The unreadable row is the most recent match, so a "top-N then filter" implementation would
  // return nothing at all with limit 1.
  index.rebuild([
    record({ id: 'visible', ownership: 'personal', owner: 'u_alice', content: '张三负责支付网关', valid_from: 1 }),
    record({ id: 'hidden', ownership: 'personal', owner: 'u_bob', content: '张三负责支付网关', valid_from: 2 }),
  ]);
  const rows = index.search('personal', { acl: { owner: 'u_alice' }, match: '"张三"', limit: 1 });
  assert.deepEqual(ids(rows), ['visible']);
  index.close();
});

test('the query plan probes the content table by rowid, so the ACL costs one lookup per candidate', async () => {
  const index = await seededIndex();
  const plan = index.explain('organizational', {
    acl: { owner: 'org_acme', clearance: 'internal' },
    match: '"张三"',
    limit: 20,
  }).map(row => row.detail);
  assert.ok(plan.some(detail => /SEARCH c USING INTEGER PRIMARY KEY/.test(detail)), plan.join(' | '));
  // The index must drive the query: driving from the content table would scan every row.
  assert.ok(plan.some(detail => /SCAN org_fts VIRTUAL TABLE/.test(detail)), plan.join(' | '));
  index.close();
});

test('the facility filters in SQL: the re-check never has to drop anything', async () => {
  const index = await seededIndex();
  const store = {
    kind: 'memory',
    memories: memoryTable(),
    pending: memoryTable(),
    async close() {},
  };
  const rows = [
    record({ id: 'p_alice', ownership: 'personal', owner: 'u_alice' }),
    record({ id: 'p_bob', ownership: 'personal', owner: 'u_bob' }),
    record({ id: 'o_internal', ownership: 'organizational', owner: 'org_acme', classification: 'internal' }),
    record({ id: 'o_secret', ownership: 'organizational', owner: 'org_acme', classification: 'secret' }),
    record({ id: 'o_other_org', ownership: 'organizational', owner: 'org_other', classification: 'public' }),
  ];
  for (const row of rows) await store.memories.put(row.id, memoryRecordSchema.parse(row));

  const memory = createMemory({ store, index, now: steppingClock(), newId: sequentialIds() });
  const { hits } = memory.search('张三', alice, { limit: 50 });
  // Exactly what the two statements returned — nothing added, nothing removed in JavaScript.
  assert.deepEqual(hits.map(hit => hit.record.id).sort(), ['o_internal', 'p_alice']);
  assert.equal(memory.status().diagnostics.droppedAfterRecheck, 0);
  memory.dispose();
});

test('a viewer without an org never queries the organizational partition at all', async () => {
  const index = await createSearchIndex();
  const store = { kind: 'memory', memories: memoryTable(), pending: memoryTable(), async close() {} };
  const asked = [];
  const spy = {
    ...index,
    search(partition, options) {
      asked.push(partition);
      return index.search(partition, options);
    },
  };
  const memory = createMemory({ store, index: spy, now: steppingClock(), newId: sequentialIds() });

  memory.search('张三', { id: 'u_alice', personalOwner: 'u_alice', trust: 'managed' });
  assert.deepEqual(asked, ['personal']);

  asked.length = 0;
  memory.search('张三', { id: 'svc', orgId: 'org_acme', clearance: 'internal', trust: 'managed' });
  assert.deepEqual(asked, ['organizational']);

  asked.length = 0;
  memory.search('张三', { id: 'nobody', trust: 'managed' });
  assert.deepEqual(asked, []);

  memory.dispose();
});

test('invalidated rows are excluded by the statement, not by the caller', async () => {
  const index = await createSearchIndex();
  index.rebuild([
    record({ id: 'active', valid_to: null }),
    record({ id: 'invalid', valid_to: 1_700_000_000_001 }),
  ]);
  const acl = { owner: 'u_alice' };
  assert.deepEqual(ids(index.search('personal', { acl, match: '"张三"', limit: 50 })), ['active']);
  assert.deepEqual(
    ids(index.search('personal', { acl, match: '"张三"', limit: 50, includeInvalid: true })),
    ['active', 'invalid'],
  );
  index.close();
});
