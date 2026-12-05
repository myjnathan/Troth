/**
 * Retrieval: Chinese word-level search, including two-character names.
 *
 * Source: written for Troth's test suite. No third-party code adapted.
 *
 * The headline case is the one the platform's own tokenizers cannot serve: a two-character name.
 * Everything else here exists because a search that works on the happy path and silently returns
 * nothing on a nearby query is worse than no search at all — a wrong answer is indistinguishable
 * from "you never told me that".
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { mountMemory, person } from './helpers.js';

const alice = person('u_alice', { orgId: 'org_acme', clearance: 'secret' });

async function seeded(entries) {
  const mounted = await mountMemory();
  const written = [];
  for (const entry of entries) {
    const result = await mounted.memory.write(
      { ownership: 'personal', ...entry },
      alice,
    );
    assert.equal(result.status, 'active', `seed write failed: ${entry.content}`);
    written.push(result.record);
  }
  return { ...mounted, written };
}

const idsOf = result => result.hits.map(hit => hit.record.id);

test('a two-character name is findable', async () => {
  const { memory, dispose, written } = await seeded([
    { content: '张三负责支付网关的限流策略' },
    { content: '李四接手了张三的排期' },
    { content: '王五与张三确认了预算' },
  ]);
  assert.deepEqual(idsOf(memory.search('张三', alice)).sort(), [written[0].id, written[1].id, written[2].id].sort());
  assert.deepEqual(idsOf(memory.search('李四', alice)), [written[1].id]);
  assert.deepEqual(idsOf(memory.search('王五', alice)), [written[2].id]);
  await dispose();
});

test('a name that does not occur returns nothing rather than everything', async () => {
  const { memory, dispose } = await seeded([{ content: '张三负责支付网关' }]);
  assert.deepEqual(memory.search('赵六', alice).hits, []);
  assert.deepEqual(memory.search('张四', alice).hits, []);
  await dispose();
});

test('a multi-character word matches as an exact substring', async () => {
  const { memory, dispose, written } = await seeded([
    { content: '张三负责支付网关的限流策略' },
    { content: '支付网关下周扩容' },
    { content: '网关的证书该续期了' },
  ]);
  assert.deepEqual(idsOf(memory.search('支付网关', alice)).sort(), [written[0].id, written[1].id].sort());
  // A word that is only part of a longer one still matches, because bigrams overlap.
  assert.deepEqual(idsOf(memory.search('网关', alice)).sort(), [written[0].id, written[1].id, written[2].id].sort());
  assert.deepEqual(idsOf(memory.search('付网关', alice)).sort(), [written[0].id, written[1].id].sort());
  await dispose();
});

test('characters separated by punctuation are not a name', async () => {
  const { memory, dispose, written } = await seeded([
    { content: '张三负责支付网关' },
    { content: '张，三两个人' },
  ]);
  assert.deepEqual(idsOf(memory.search('张三', alice)), [written[0].id]);
  await dispose();
});

test('latin words are searchable and combine with Chinese terms', async () => {
  const { memory, dispose, written } = await seeded([
    { content: '张三负责 api gateway 的限流' },
    { content: '网关迁移到 k8s，api 不变' },
    { content: '李四负责前端' },
  ]);
  assert.deepEqual(idsOf(memory.search('api', alice)).sort(), [written[0].id, written[1].id].sort());
  assert.deepEqual(idsOf(memory.search('gateway', alice)), [written[0].id]);
  assert.deepEqual(idsOf(memory.search('张三 api', alice)), [written[0].id]);
  assert.deepEqual(idsOf(memory.search('api k8s', alice)), [written[1].id]);
  // Word order across segments must not decide recall.
  assert.deepEqual(idsOf(memory.search('api 张三', alice)), [written[0].id]);
  await dispose();
});

test('several Chinese terms are combined with AND', async () => {
  const { memory, dispose, written } = await seeded([
    { content: '张三负责支付网关的限流策略' },
    { content: '张三负责前端排期' },
    { content: '李四负责支付网关' },
  ]);
  assert.deepEqual(idsOf(memory.search('张三 支付网关', alice)), [written[0].id]);
  assert.deepEqual(idsOf(memory.search('张三 限流', alice)), [written[0].id]);
  assert.deepEqual(idsOf(memory.search('张三 李四', alice)), []);
  await dispose();
});

test('a single character is answered by the scan path and says so', async () => {
  const { memory, dispose, written } = await seeded([
    { content: '张三负责支付网关' },
    { content: '李四负责前端' },
  ]);
  const result = memory.search('张', alice);
  assert.deepEqual(idsOf(result), [written[0].id]);
  assert.equal(result.degraded.scan, true, 'a scan is slower and must be reported, not hidden');
  assert.deepEqual(idsOf(memory.search('李', alice)), [written[1].id]);
  await dispose();
});

test('a query of only punctuation or whitespace is not a search', async () => {
  const { memory, dispose } = await seeded([{ content: '张三负责支付网关' }]);
  for (const query of ['', '   ', '***', '---']) {
    const result = memory.search(query, alice);
    assert.deepEqual(result.hits, [], query);
    assert.equal(result.degraded.scan, false, query);
  }
  await dispose();
});

test('an FTS5 operator in the query cannot change what is matched', async () => {
  const { memory, dispose, written } = await seeded([
    { content: '张三负责支付网关' },
    { content: '李四负责前端' },
  ]);
  // `OR` and `NEAR(...)` are quoted into literal tokens, so they can only match text that
  // actually contains those words — they cannot widen the result set.
  assert.deepEqual(memory.search('张三 OR 李四', alice).hits, []);
  assert.deepEqual(memory.search('NEAR(张三 李四)', alice).hits, []);
  // A trailing star is not a wildcard: it carries no letter or digit, so it is dropped and the
  // query means exactly what it means without it.
  assert.deepEqual(
    idsOf(memory.search('张三*', alice)),
    idsOf(memory.search('张三', alice)),
  );
  // Quotes around a name are punctuation, not syntax; the name is still found.
  assert.deepEqual(idsOf(memory.search('"张三"', alice)), [written[0].id]);
  await dispose();
});

test('the result budget is respected', async () => {
  const entries = Array.from({ length: 12 }, (_, index) => ({ content: `张三的第${index}条记录` }));
  const { memory, dispose } = await seeded(entries);
  assert.equal(memory.search('张三', alice, { limit: 5 }).hits.length, 5);
  assert.equal(memory.search('张三', alice, { limit: 50 }).hits.length, 12);
  await dispose();
});

test('a tighter document outranks a padded one for the same term', async () => {
  const { memory, dispose, written } = await seeded([
    { content: '张三' },
    { content: `张三${'负责支付网关的限流策略与排期评审'.repeat(12)}` },
  ]);
  const [first] = memory.search('张三', alice).hits;
  assert.equal(first.record.id, written[0].id);
  await dispose();
});

test('search merges both partitions the viewer may read', async () => {
  const { memory, dispose } = await mountMemory();
  const personal = await memory.write({ ownership: 'personal', content: '张三负责支付网关' }, alice);
  const organizational = await memory.write(
    { ownership: 'organizational', content: '张三负责支付网关', classification: 'internal' },
    alice,
  );
  const { hits } = memory.search('张三', alice, { limit: 10 });
  assert.deepEqual(
    hits.map(hit => [hit.record.id, hit.partition]).sort(),
    [[organizational.record.id, 'organizational'], [personal.record.id, 'personal']].sort(),
  );
  await dispose();
});

test('namespace filters narrow the search without becoming the security boundary', async () => {
  const { memory, dispose, written } = await seeded([
    { content: '张三负责支付网关', scope: 'project:apollo', type: 'decision' },
    { content: '张三负责支付网关', scope: 'project:gemini', type: 'lesson' },
  ]);
  assert.deepEqual(idsOf(memory.search('张三', alice, { scope: 'project:apollo' })), [written[0].id]);
  assert.deepEqual(idsOf(memory.search('张三', alice, { type: 'lesson' })), [written[1].id]);
  assert.deepEqual(memory.search('张三', alice, { scope: 'project:none' }).hits, []);
  // A namespace filter can only narrow: it never widens what a viewer may read.
  const bob = person('u_bob', { orgId: 'org_acme' });
  assert.deepEqual(memory.search('张三', bob, { scope: 'project:apollo' }).hits, []);
  await dispose();
});
