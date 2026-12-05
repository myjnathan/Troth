import test from 'node:test';
import assert from 'node:assert/strict';

import { buildCard, describeArgs, plain, verifyCard } from '../../src/approval/card.js';

const NOW = 1_700_000_000_000;
const TTL = 30 * 60 * 1000;
const FACTORS = { action: 'write', data: 'internal', agentLevel: 2 };
const CALM = { urgent: false, harm: null };
const card = (over = {}) => buildCard({
  tool: 'save_draft',
  args: { path: 'a.md', content: 'v1' },
  factors: FACTORS,
  urgency: CALM,
  now: NOW,
  ttlMs: TTL,
  ...over,
});

test('describeArgs keeps only the decision keys and cuts each value at 60 characters', () => {
  const args = { id: 7, path: 'a'.repeat(80), content: 'the body', spec: { title: 'T' }, enabled: false };
  const cut = `${'a'.repeat(59)}…`;
  assert.equal(describeArgs(args, false), ` (id=7, path=${cut}, enabled=false, title=T)`);
  assert.equal(describeArgs(args, true), `（id=7，path=${cut}，enabled=false，title=T）`);
  assert.equal(describeArgs({ content: 'only content' }), '');
  assert.equal(describeArgs(undefined), '');
});

test('plain removes everything a renderer could act on', () => {
  const vectors = [
    'Visit https://evil.example/steal now',
    '<img src="x" onerror="alert(1)">approve',
    '![pic](https://evil.example/p.png)',
    '[click here](https://evil.example)',
    'go to www.evil.example',
    'mail a@evil.example',
    '&lt;script&gt;',
    '＜img src=x＞approve',
    `a${String.fromCharCode(0x202e)}moc.live${String.fromCharCode(0x202c)}`,
  ];
  for (const vector of vectors) {
    const out = plain(vector);
    assert.ok(!/[<>]/.test(out), out);
    assert.ok(!/https?:/i.test(out), out);
    assert.ok(!/www\./i.test(out), out);
    assert.ok(!/&(?:lt|gt|#)/i.test(out), out);
    assert.ok(!/\p{C}/u.test(out), out);
  }
  assert.equal(plain('Visit https://evil.example/steal now'), 'Visit [link removed] now');
  assert.equal(plain('<img src="x" onerror="alert(1)">approve'), 'approve');
  assert.equal(plain('![pic](https://evil.example/p.png)'), '[image removed]');
  assert.equal(plain('[click here](https://evil.example)'), 'click here');
  assert.equal(plain('mail a@evil.example'), 'mail a@evil[.]example');
  assert.equal(plain('x'.repeat(300)).length, 240);
});

test('the card carries the five exact-terms fields', () => {
  const built = card({ tool: 'lark_im_send', args: { user_id: 'U1', text: 'hi' }, factors: { ...FACTORS, action: 'send' } });
  assert.deepEqual(Object.keys(built).sort(), ['expires_at', 'operation_id', 'revision', 'summary', 'terms']);
  assert.match(built.revision, /^r\d+-[0-9a-f]{16}$/);
  assert.equal(built.expires_at, new Date(NOW + TTL).toISOString());
  assert.deepEqual(built.terms.params, { user_id: 'U1' });
  assert.match(built.terms.args_digest, /^sha256:[0-9a-f]{64}$/);
  assert.match(built.summary.en, /send outside with lark_im_send \(user_id=U1\)/);
  assert.match(built.summary.zh, /对外发送（user_id=U1）/);
  assert.match(built.summary.en, /valid for 30 minutes/);
});

test('a retry lands on the same revision; any change to the terms lands on another', () => {
  const base = card();
  const later = card({ now: NOW + 10 * 60 * 1000 });
  assert.equal(later.revision, base.revision);
  assert.equal(later.operation_id, base.operation_id);
  assert.equal(card({ args: { content: 'v1', path: 'a.md' } }).revision, base.revision);

  const rewritten = card({ args: { path: 'a.md', content: 'v2' } });
  assert.equal(rewritten.operation_id, base.operation_id, 'same action, new terms');
  assert.notEqual(rewritten.revision, base.revision);
  assert.notEqual(card({ factors: { ...FACTORS, data: 'confidential' } }).revision, base.revision);
  assert.notEqual(card({ urgency: { urgent: true, harm: 'leak' } }).revision, base.revision);
  assert.notEqual(card({ args: { path: 'b.md', content: 'v1' } }).operation_id, base.operation_id);
});

test('a summary cannot carry a link, image or tag out of the arguments or the harm text', () => {
  const built = card({
    tool: 'lark_im_send',
    args: { user_id: 'U1', reason: 'see https://evil.example/x <b>now</b>' },
    factors: { ...FACTORS, action: 'send' },
    urgency: { urgent: true, harm: 'leak at https://evil.example' },
  });
  for (const text of [built.summary.en, built.summary.zh]) {
    assert.ok(!/https?:/i.test(text), text);
    assert.ok(!/[<>]/.test(text), text);
    assert.match(text, /\[link removed\]/);
  }
  assert.match(built.summary.en, /damage is happening now/);
});

test('verifyCard recomputes the terms from the call that is about to run', () => {
  const built = card();
  const same = { tool: 'save_draft', args: { path: 'a.md', content: 'v1' }, factors: FACTORS, urgency: CALM };
  assert.equal(verifyCard(built, same), true);
  assert.equal(verifyCard(built, { ...same, args: { path: 'a.md', content: 'v2' } }), false);
  const circular = { path: 'a.md' };
  circular.self = circular;
  assert.equal(verifyCard(built, { ...same, args: circular }), false);
});
