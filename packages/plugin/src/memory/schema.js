/**
 * Minimal ZodType-compatible record schemas for the storage domain.
 *
 * Source: written for Troth. No third-party code adapted.
 *
 * Why a hand-written object instead of zod: `storageDomain.open(spec)` declares table schemas
 * as `ZodType`, but no schema library is reachable from this plugin. Verified before writing:
 * `cordis_inspect` lists no schema Service on the Host, and `import('zod')`,
 * `import('@deepseek-ai/schemastery')` and `import('@deepseek-ai/dsh-storage-domain')` all fail
 * with ERR_MODULE_NOT_FOUND from the plugin directory (the copies inside the DSH bundle are not
 * on this module's resolution path). The plugin is required to stay dependency-free, so the
 * schema is implemented here.
 *
 * What the platform actually calls, read from @deepseek-ai/dsh-storage-domain:
 *   - `tableSpec.valueSchema.parse(raw)` for every stored record at open;
 *   - `spec.global.schema.safeParse(null)` inside `defineDomain` (we declare no global and do
 *     not call `defineDomain`).
 * `parse` is therefore the contract. `safeParse`, the async pair and `~standard` are provided so
 * a future caller that expects more of a ZodType does not break on a missing method.
 *
 * Two deliberate differences from zod's defaults, both about data loss rather than validation:
 *   - unknown keys are accepted and returned. zod would strip them, and since the platform
 *     stores whatever `parse` returns, stripping would silently delete fields written by a newer
 *     version on the next open.
 *   - `parse` returns the input object itself, not a copy. Records are treated as immutable
 *     everywhere else in this subsystem, so a copy would only hide accidental mutation.
 */

/** Thrown by `parse`; carries the same shape zod surfaces in `safeParse`. */
export class SchemaError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SchemaError';
  }
}

function issue(message) {
  return { success: false, error: new SchemaError(message) };
}

function accept(value) {
  return { success: true, data: value };
}

/** Wrap one synchronous check into the ZodType-shaped surface the platform expects. */
function schema(check) {
  const self = {
    parse(value) {
      const result = check(value);
      if (!result.success) throw result.error;
      return result.data;
    },
    safeParse(value) {
      return check(value);
    },
    async parseAsync(value) {
      return self.parse(value);
    },
    async safeParseAsync(value) {
      return self.safeParse(value);
    },
    // Standard Schema v1: the shape other libraries probe for to interoperate with a validator.
    '~standard': {
      version: 1,
      vendor: 'troth',
      validate(value) {
        const result = check(value);
        return result.success ? { value: result.data } : { issues: [{ message: result.error.message }] };
      },
    },
  };
  return self;
}

export const string = (label = 'value') => schema(value => (
  typeof value === 'string' ? accept(value) : issue(`${label} must be a string`)
));

export const number = (label = 'value') => schema(value => (
  typeof value === 'number' && Number.isFinite(value) ? accept(value) : issue(`${label} must be a finite number`)
));

/** One of a closed set; an unknown member is a corrupt record, not a default. */
export const oneOf = (values, label = 'value') => schema(value => (
  values.includes(value) ? accept(value) : issue(`${label} must be one of ${values.join(', ')}`)
));

/** `null` is the stored "absent" marker; `undefined` is a missing field and stays invalid. */
export const nullable = (inner, label = 'value') => schema(value => {
  if (value === null) return accept(null);
  const result = inner.safeParse(value);
  return result.success ? accept(value) : issue(`${label} must be null or ${result.error.message}`);
});

export const object = (shape, label = 'record') => schema(value => {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return issue(`${label} must be an object`);
  }
  for (const [key, field] of Object.entries(shape)) {
    const result = field.safeParse(value[key]);
    if (!result.success) return issue(`${label}.${key}: ${result.error.message}`);
  }
  return accept(value);
});

/**
 * A memory record as stored. `id`, `ownership`, `content` and the audit fields are mandatory.
 *
 * `rev` is the revision number along one supersede chain, and `origin.sessionId` is where the
 * revision came from. Both exist because the session log carries only references and the
 * lifecycle subsystem reconciles them against this store (see ../lifecycle/memory-refs.js): a
 * store row without them cannot be compared with a log reference at all.
 */
export const memoryRecordSchema = object({
  id: string('id'),
  ownership: oneOf(['personal', 'organizational'], 'ownership'),
  owner: string('owner'),
  agent: nullable(string('agent'), 'agent'),
  scope: string('scope'),
  type: string('type'),
  classification: oneOf(['public', 'internal', 'confidential', 'secret'], 'classification'),
  content: string('content'),
  source_ref: nullable(string('source_ref'), 'source_ref'),
  rev: number('rev'),
  origin: object({ sessionId: nullable(string('sessionId'), 'sessionId') }, 'origin'),
  valid_from: number('valid_from'),
  valid_to: nullable(number('valid_to'), 'valid_to'),
  created_by: string('created_by'),
  approved_by: nullable(string('approved_by'), 'approved_by'),
  superseded_by: nullable(string('superseded_by'), 'superseded_by'),
}, 'memory');

/** A queued write awaiting a human decision. */
export const pendingRecordSchema = object({
  id: string('id'),
  kind: oneOf(['create', 'update'], 'kind'),
  target_id: nullable(string('target_id'), 'target_id'),
  record: memoryRecordSchema,
  requested_by: string('requested_by'),
  trust: oneOf(['unmanaged', 'managed'], 'trust'),
  requested_at: number('requested_at'),
  status: oneOf(['pending', 'approved', 'rejected'], 'status'),
  decided_by: nullable(string('decided_by'), 'decided_by'),
  decided_at: nullable(number('decided_at'), 'decided_at'),
}, 'pending');
