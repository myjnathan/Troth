/**
 * Tokenization: the CJK gate the whole retrieval path depends on.
 *
 * Source: written for Troth's test suite. No third-party code adapted.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { MAX_QUERY_CHARS, buildQuery, isCjkCodePoint, tokenizeForIndex } from '../../src/memory/tokenize.js';

test('a CJK run becomes overlapping bigrams', () => {
  assert.equal(tokenizeForIndex('支付网关'), '支付 付网 网关');
  assert.equal(tokenizeForIndex('张三'), '张三');
  assert.equal(tokenizeForIndex('限流器'), '限流 流器');
});

test('a lone CJK character is emitted as itself', () => {
  assert.equal(tokenizeForIndex('张'), '张');
  assert.equal(tokenizeForIndex('张 三'), '张 三');
});

test('latin runs pass through so FTS5 can segment them itself', () => {
  assert.equal(tokenizeForIndex('api gateway'), 'api gateway');
  assert.equal(tokenizeForIndex('rate-limit'), 'rate-limit');
  assert.equal(tokenizeForIndex('p99'), 'p99');
});

test('punctuation and whitespace break CJK runs', () => {
  // A bigram must never span a separator: "张，三" is two characters, not the name 张三.
  assert.equal(tokenizeForIndex('张三，负责'), '张三 ， 负责');
  assert.equal(tokenizeForIndex('张，三'), '张 ， 三');
  assert.equal(tokenizeForIndex('张三 api 网关'), '张三 api 网关');
});

test('kana and hangul are segmented like Chinese', () => {
  assert.equal(tokenizeForIndex('こんにちは'), 'こん んに にち ちは');
  assert.equal(tokenizeForIndex('한국어'), '한국 국어');
});

test('isCjkCodePoint separates scripts that need segmentation from those that do not', () => {
  for (const char of ['张', 'ア', '한', '一']) assert.equal(isCjkCodePoint(char.codePointAt(0)), true, char);
  for (const char of ['a', 'Z', '1', ' ', '，', '-', 'é']) {
    assert.equal(isCjkCodePoint(char.codePointAt(0)), false, char);
  }
});

test('a two-character query is one bigram phrase', () => {
  assert.deepEqual(buildQuery('张三'), { match: '"张三"', scan: [] });
});

test('a longer CJK query is a phrase of its bigrams, so it matches the exact substring', () => {
  assert.deepEqual(buildQuery('支付网关'), { match: '"支付 付网 网关"', scan: [] });
});

test('separate segments are combined with AND, not as one phrase', () => {
  assert.deepEqual(buildQuery('张三 api 网关'), { match: '"张三" "api" "网关"', scan: [] });
  assert.deepEqual(buildQuery('api gateway'), { match: '"api" "gateway"', scan: [] });
});

test('a single CJK character cannot be a bigram and is routed to the scan path', () => {
  assert.deepEqual(buildQuery('张'), { match: null, scan: ['张'] });
  assert.deepEqual(buildQuery('张 api'), { match: '"api"', scan: ['张'] });
  assert.deepEqual(buildQuery('张 三'), { match: null, scan: ['张', '三'] });
});

test('a query with nothing searchable produces no statement at all', () => {
  for (const query of ['', '   ', '---', '***', null, undefined]) {
    assert.deepEqual(buildQuery(query), { match: null, scan: [] }, String(query));
  }
});

test('FTS5 operators cannot be smuggled in through a query string', () => {
  // Every user word is quoted and inner quotes are doubled, so the grammar is never reachable.
  assert.deepEqual(buildQuery('a" OR b'), { match: '"a""" "OR" "b"', scan: [] });
  assert.deepEqual(buildQuery('NEAR(a b)'), { match: '"NEAR(a" "b)"', scan: [] });
  assert.deepEqual(buildQuery('a*b'), { match: '"a*b"', scan: [] });
  assert.deepEqual(buildQuery('^a'), { match: '"^a"', scan: [] });
});

test('an over-long query is truncated instead of building a huge expression', () => {
  const long = '支'.repeat(MAX_QUERY_CHARS + 100);
  assert.equal(buildQuery(long).match, buildQuery('支'.repeat(MAX_QUERY_CHARS)).match);
});

test('every CJK substring of a text is expressible as a phrase its tokens contain', () => {
  const text = '张三负责支付网关的限流策略';
  const tokens = tokenizeForIndex(text).split(' ');
  const characters = [...text];
  for (let start = 0; start < characters.length; start += 1) {
    for (let length = 2; start + length <= characters.length; length += 1) {
      const substring = characters.slice(start, start + length).join('');
      const { match } = buildQuery(substring);
      assert.ok(match !== null, `${substring} should produce a phrase`);
      const phraseTokens = match.slice(1, -1).split(' ');
      // The phrase must appear as consecutive tokens — that is what FTS5 checks.
      const at = tokens.join(' ').indexOf(phraseTokens.join(' '));
      assert.ok(at !== -1, `${substring} -> ${match} not found in ${tokens.join(' ')}`);
    }
  }
});
