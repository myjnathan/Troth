/**
 * Memory policy: trust levels, classification lattice, ownership and visibility.
 *
 * Source: written for Troth. No third-party code adapted. Rules follow docs/ARCHITECTURE.md §2
 * and docs/REQUIREMENTS.md F3/F12.
 *
 * Why these rules live in one pure module: they are the whole reason the product can exist
 * ("if the org can read personal memory, nobody puts anything real in the agent"). They must be
 * unit-testable without a database, and they must be the single source the SQL builder and the
 * defence-in-depth re-check both read from — two copies of a visibility rule is one leak.
 */

/** Ownership is decided at write time and never inferred, edited or migrated. */
export const OWNERSHIP = Object.freeze({
  personal: 'personal',
  organizational: 'organizational',
});

/** Classification lattice, lowest first. Index in this array is the rank. */
export const CLASSIFICATIONS = Object.freeze(['public', 'internal', 'confidential', 'secret']);

/**
 * Trust of the harness performing a write. `unmanaged` is any harness that is not our own
 * plugin: per docs/ARCHITECTURE.md §1 every write from one needs human confirmation, so it can
 * never self-write.
 */
export const TRUST_LEVELS = Object.freeze(['unmanaged', 'managed']);

/**
 * Highest classification each trust level may write without approval. `unmanaged` gets -1 —
 * below `public` — so the comparison below rejects everything it tries.
 */
const SELF_WRITE_CEILING = Object.freeze({ unmanaged: -1, managed: CLASSIFICATIONS.indexOf('internal') });

/** A policy violation. `code` is stable; the message is for humans. */
export class MemoryPolicyError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'MemoryPolicyError';
    this.code = code;
  }
}

/** Rank of a classification; unknown values throw rather than defaulting to something readable. */
export function rankOf(classification) {
  const rank = CLASSIFICATIONS.indexOf(classification);
  if (rank === -1) {
    throw new MemoryPolicyError('unknown-classification', `unknown classification '${classification}'`);
  }
  return rank;
}

/** Every classification a reader with this clearance may see, lowest first. */
export function classificationsUpTo(clearance) {
  return CLASSIFICATIONS.slice(0, rankOf(clearance) + 1);
}

/**
 * Whether a write may become active memory or must wait for a human.
 *
 * The gate depends only on the writer's trust and the record's classification — never on the
 * content, the requester or the ownership. Content is the thing being gated, so it must not be
 * able to vote on its own gate.
 *
 * @param {{ trust: string, classification: string }} input
 * @returns {{ status: 'active' | 'pending', reason: string }}
 */
export function decideWrite({ trust, classification }) {
  if (!TRUST_LEVELS.includes(trust)) {
    throw new MemoryPolicyError('unknown-trust', `unknown trust level '${trust}'`);
  }
  const ceiling = SELF_WRITE_CEILING[trust];
  if (rankOf(classification) > ceiling) {
    return {
      status: 'pending',
      reason: trust === 'unmanaged'
        ? 'an unmanaged harness cannot self-write memory; a human must confirm every write'
        : `classification '${classification}' is above the self-write ceiling of trust '${trust}'`,
    };
  }
  return { status: 'active', reason: 'within the self-write ceiling of the writer trust level' };
}

/**
 * Validate a viewer and fill in the least-privileged defaults.
 *
 * Every default here is the *denying* one: no trust means `unmanaged`, no clearance means
 * `public`, no personal identity means no personal memory. A caller that forgets a field gets a
 * smaller view, never a larger one.
 *
 * `personalOwner` is deliberately separate from `id`: it states "this viewer reads as that
 * person". An administrator inspecting the org has an `id` but no `personalOwner`, which is what
 * keeps personal memory invisible to admins.
 *
 * @param {unknown} viewer
 * @returns {Readonly<{ id: string, role: string, trust: string, orgId: string | undefined,
 * clearance: string, personalOwner: string | undefined }>}
 */
export function requireViewer(viewer) {
  if (viewer === null || typeof viewer !== 'object') {
    throw new MemoryPolicyError('viewer-required', 'a viewer is required: memory is never read without one');
  }
  const { id, role = 'person', trust = 'unmanaged', orgId, clearance = 'public', personalOwner } = viewer;
  if (typeof id !== 'string' || id === '') {
    throw new MemoryPolicyError('viewer-id-required', 'viewer.id must be a non-empty string');
  }
  if (role !== 'person' && role !== 'admin') {
    throw new MemoryPolicyError('unknown-role', `unknown viewer role '${role}'`);
  }
  if (!TRUST_LEVELS.includes(trust)) {
    throw new MemoryPolicyError('unknown-trust', `unknown trust level '${trust}'`);
  }
  rankOf(clearance);
  for (const [field, value] of [['orgId', orgId], ['personalOwner', personalOwner]]) {
    if (value !== undefined && (typeof value !== 'string' || value === '')) {
      throw new MemoryPolicyError('viewer-field-invalid', `viewer.${field} must be a non-empty string when present`);
    }
  }
  return Object.freeze({ id, role, trust, orgId, clearance, personalOwner });
}

/**
 * The owner a write lands under, derived from the viewer rather than from the request.
 *
 * Deriving it is what makes "personal memory belongs to me" and "org memory belongs to my org"
 * true by construction: a caller cannot write into someone else's name by naming them.
 *
 * @param {string} ownership
 * @param {ReturnType<typeof requireViewer>} viewer
 * @returns {string} owner id
 */
export function resolveOwner(ownership, viewer) {
  if (ownership === OWNERSHIP.personal) {
    if (viewer.personalOwner === undefined) {
      throw new MemoryPolicyError(
        'personal-write-requires-person',
        'personal memory can only be written as the person who owns it',
      );
    }
    return viewer.personalOwner;
  }
  if (ownership === OWNERSHIP.organizational) {
    if (viewer.orgId === undefined) {
      throw new MemoryPolicyError(
        'organizational-write-requires-org',
        'organizational memory can only be written by a member of the owning organization',
      );
    }
    return viewer.orgId;
  }
  throw new MemoryPolicyError('unknown-ownership', `unknown ownership '${ownership}'`);
}

/**
 * Whether this viewer may read this record.
 *
 * This is the authority. It is compiled into SQL for every query (see search.js) and re-run on
 * hydrated rows only as a second line of defence — never as the filter itself.
 *
 * Personal records ignore clearance: they are the owner's own memory, and a label on your own
 * memory must not hide it from you. Organizational records ignore `personalOwner`: membership of
 * an org is not membership of a person.
 *
 * @param {object} record
 * @param {ReturnType<typeof requireViewer>} viewer
 * @returns {boolean}
 */
export function canRead(record, viewer) {
  if (record === null || typeof record !== 'object') return false;
  if (record.ownership === OWNERSHIP.personal) {
    return viewer.personalOwner !== undefined && record.owner === viewer.personalOwner;
  }
  if (record.ownership === OWNERSHIP.organizational) {
    if (viewer.orgId === undefined || record.owner !== viewer.orgId) return false;
    return rankOf(record.classification) <= rankOf(viewer.clearance);
  }
  // An ownership this build does not know is never readable: a record written by a newer
  // version must not become visible by being unrecognised.
  return false;
}

/**
 * Whether this viewer may decide a queued write.
 *
 * A person's own queued memory is decided by that person; organizational memory by an
 * administrator of the owning org. Nobody else — not another employee, not an admin of another
 * org — can approve it. Read access is required as well: an administrator whose clearance does
 * not cover the proposed classification cannot approve what they are not allowed to see.
 *
 * @param {object} pending - Queue entry carrying the proposed `record`.
 * @param {ReturnType<typeof requireViewer>} viewer
 * @returns {boolean}
 */
export function canApprove(pending, viewer) {
  const record = pending?.record;
  if (record === null || typeof record !== 'object') return false;
  if (!canRead(record, viewer)) return false;
  if (record.ownership === OWNERSHIP.personal) return true;
  if (record.ownership === OWNERSHIP.organizational) {
    return viewer.role === 'admin' && viewer.orgId !== undefined && record.owner === viewer.orgId;
  }
  return false;
}

/**
 * Whether this viewer may see that a queued write exists at all.
 *
 * Approvers see what they can decide. A requester also sees their own submission: they authored
 * the content, so hiding it from them protects nothing and only makes the queue look broken.
 */
export function canSeePending(pending, viewer) {
  if (pending?.status !== 'pending') return false;
  if (canApprove(pending, viewer)) return true;
  return pending.requested_by === viewer.id;
}
