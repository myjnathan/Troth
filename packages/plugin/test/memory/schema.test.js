/**
 * The minimal ZodType-compatible schema and the record shapes it guards.
 *
 * Source: written for Troth's test suite. No third-party code adapted.
 *
 * The contract these tests pin down is the one the platform relies on: it calls
 * `tableSpec.valueSchema.parse(raw)` on every stored record when a domain opens.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { SchemaError, memoryRecordSchema, pendingRecordSchema } from '../../src/memory/schema.js';
import { memoryDomainSpec } from '../../src/memory/store.js';

const record = {
  id: 'mem_1',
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
};

const pending = {
  id: 'pend_1',
  kind: 'create',
  target_id: null,
  record,
  requested_by: 'u_alice',
  trust: 'managed',
  requested_at: 1_700_000_000_000,
  status: 'pending',
  decided_by: null,
  decided_at: null,
};

test('parse returns the record itself, so nothing the platform stored is lost', () => {
  assert.equal(memoryRecordSchema.parse(record), record);
});

test('unknown fields survive a parse', () => {
  // zod would strip these, and the platform stores whatever parse returns — stripping would
  // silently delete fields written by a newer version on the next open.
  const future = { ...record, retention: '30d', labels: ['a'] };
  const parsed = memoryRecordSchema.parse(future);
  assert.equal(parsed.retention, '30d');
  assert.deepEqual(parsed.labels, ['a']);
});

test('a record with a wrong field type is rejected, naming the field', () => {
  assert.throws(() => memoryRecordSchema.parse({ ...record, valid_from: 'yesterday' }), SchemaError);
  let error;
  try {
    memoryRecordSchema.parse({ ...record, valid_from: 'yesterday' });
  } catch (thrown) {
    error = thrown;
  }
  assert.match(error.message, /valid_from/);
});

test('absent fields are rejected: null is the stored marker, undefined is corruption', () => {
  assert.throws(() => memoryRecordSchema.parse({ ...record, valid_to: undefined }), SchemaError);
  assert.throws(() => memoryRecordSchema.parse({ ...record, id: undefined }), SchemaError);
  assert.equal(memoryRecordSchema.parse({ ...record, valid_to: null }).valid_to, null);
});

test('closed vocabularies are enforced', () => {
  assert.throws(() => memoryRecordSchema.parse({ ...record, classification: 'top-secret' }), SchemaError);
  assert.throws(() => memoryRecordSchema.parse({ ...record, ownership: 'team' }), SchemaError);
  assert.throws(() => memoryRecordSchema.parse({ ...record, content: null }), SchemaError);
});

test('revision and provenance are part of the stored shape', () => {
  // The session log carries references and the lifecycle subsystem reconciles them against these
  // rows, so a record without `rev`/`origin` cannot be compared with a reference at all.
  assert.throws(() => memoryRecordSchema.parse({ ...record, rev: undefined }), SchemaError);
  assert.throws(() => memoryRecordSchema.parse({ ...record, rev: 'one' }), SchemaError);
  assert.throws(() => memoryRecordSchema.parse({ ...record, origin: undefined }), SchemaError);
  assert.throws(() => memoryRecordSchema.parse({ ...record, origin: { sessionId: 7 } }), SchemaError);
  assert.throws(() => memoryRecordSchema.parse({ ...record, origin: 'session:1' }), SchemaError);
  assert.deepEqual(
    memoryRecordSchema.parse({ ...record, origin: { sessionId: 'sess_1' } }).origin,
    { sessionId: 'sess_1' },
  );
});

test('a non-object is rejected rather than coerced', () => {
  for (const value of [null, 'text', 42, [], undefined]) {
    assert.throws(() => memoryRecordSchema.parse(value), SchemaError, String(value));
  }
});

test('safeParse reports instead of throwing, with the same verdict', () => {
  const good = memoryRecordSchema.safeParse(record);
  assert.equal(good.success, true);
  assert.equal(good.data, record);
  const bad = memoryRecordSchema.safeParse({ ...record, owner: 7 });
  assert.equal(bad.success, false);
  assert.ok(bad.error instanceof SchemaError);
});

test('the async pair and the Standard Schema hook answer the same way', async () => {
  assert.equal((await memoryRecordSchema.parseAsync(record)), record);
  assert.equal((await memoryRecordSchema.safeParseAsync(record)).success, true);
  assert.deepEqual(memoryRecordSchema['~standard'].validate(record), { value: record });
  const issues = memoryRecordSchema['~standard'].validate({ ...record, id: 1 }).issues;
  assert.equal(issues.length, 1);
  assert.match(issues[0].message, /id/);
});

test('a queued write must carry a valid memory record', () => {
  assert.equal(pendingRecordSchema.parse(pending), pending);
  assert.throws(() => pendingRecordSchema.parse({ ...pending, record: { ...record, classification: 'x' } }), SchemaError);
  assert.throws(() => pendingRecordSchema.parse({ ...pending, status: 'maybe' }), SchemaError);
  assert.throws(() => pendingRecordSchema.parse({ ...pending, kind: 'delete' }), SchemaError);
});

test('the domain spec hands the platform a schema with the methods it calls', () => {
  const spec = memoryDomainSpec();
  for (const table of Object.values(spec.tables)) {
    assert.equal(typeof table.valueSchema.parse, 'function');
    assert.equal(typeof table.valueSchema.safeParse, 'function');
  }
  // The platform parses every stored record through this exact call.
  assert.equal(spec.tables.memories.valueSchema.parse(record), record);
});
