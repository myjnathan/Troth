/**
 * The approval ledger: every decision about one exact set of terms, and the rule that an
 * approval is spent the moment it lets a call through.
 *
 * Entries are keyed by operation + revision, never by operation alone. That is what makes
 * "changed terms invalidate old approvals" a lookup rather than a check someone can forget.
 */

const LIVE = new Set(['pending', 'asking', 'approved']);

/**
 * Who may approve, and on what evidence.
 *
 * Two separate questions are kept separate here. `approver` says who decided; `provenance` says
 * where the words behind that decision came from. Text that arrived from outside — a page, a
 * file, a message from someone else, a tool result — can quote the user perfectly and is still
 * not the user's approval, so only `origin: 'user'` is ever accepted. An agent may approve only
 * by pointing at an instruction the user gave beforehand.
 */
export function approverProblem(approver, provenance) {
  if (!approver || typeof approver !== 'object') return 'approver missing';
  if (approver.kind !== 'user' && approver.kind !== 'agent') return `unknown approver kind ${JSON.stringify(approver.kind)}`;
  if (provenance?.origin !== 'user') return 'text from outside is never the user approval';
  if (approver.kind === 'agent') {
    const cited = approver.instruction;
    if (typeof cited?.id !== 'string' || !cited.id.trim() || typeof cited?.quote !== 'string' || !cited.quote.trim()) {
      return 'an agent approver must cite a prior user instruction';
    }
  }
  return null;
}

export function createLedger({ now = () => Date.now(), verifyInstruction } = {}) {
  const entries = new Map();
  const revisions = new Map();

  const keyOf = (operationId, revision) => `${operationId}@${revision}`;
  const expired = (entry) => now() >= Date.parse(entry.card.expires_at);

  function sweep() {
    for (const entry of entries.values()) {
      if ((entry.status === 'pending' || entry.status === 'approved') && expired(entry)) {
        // An unanswered card is a refusal. Waiting longer would only make the agent wait longer.
        entry.status = 'expired';
        entry.decision = 'timeout';
        entry.decidedAt = now();
      }
    }
  }

  /**
   * Register the terms now on the table. Any other revision of the same operation that was still
   * live is invalidated here: the person was shown different terms, so their answer covered
   * different terms.
   */
  function open(card, route) {
    const key = keyOf(card.operation_id, card.revision);
    for (const other of revisions.get(card.operation_id) ?? []) {
      if (other === key) continue;
      const stale = entries.get(other);
      if (stale && LIVE.has(stale.status)) {
        stale.status = 'invalidated';
        stale.decidedAt = now();
      }
    }
    let entry = entries.get(key);
    if (entry && !LIVE.has(entry.status)) entry = undefined;
    if (entry?.status === 'pending' && expired(entry)) {
      // Nobody answered in time. A later retry starts a new request; it does not revive this one.
      entry.status = 'expired';
      entry.decision = 'timeout';
      entry.decidedAt = now();
      entry = undefined;
    }
    if (!entry) {
      entry = {
        key,
        card,
        route,
        status: 'pending',
        decision: null,
        approver: null,
        provenance: null,
        createdAt: now(),
        decidedAt: null,
        consumedAt: null,
      };
      entries.set(key, entry);
      if (!revisions.has(card.operation_id)) revisions.set(card.operation_id, new Set());
      revisions.get(card.operation_id).add(key);
    }
    // A live entry keeps the card it was created with: the deadline runs from the moment the
    // person was asked, so a retry loop cannot keep one request alive forever.
    return entry;
  }

  /**
   * Spend an approval, at most once. Synchronous by design: two parallel calls with the same
   * terms must not both see a grant, and there is no await between the check and the flip.
   */
  function consume(operationId, revision) {
    const entry = entries.get(keyOf(operationId, revision));
    if (!entry) return 'none';
    if (entry.status === 'consumed') return 'consumed';
    if (entry.status === 'asking') return 'in-flight';
    if (entry.status !== 'approved') return entry.status;
    if (expired(entry)) {
      entry.status = 'expired';
      entry.decision = 'timeout';
      entry.decidedAt = now();
      return 'expired';
    }
    entry.status = 'consumed';
    entry.consumedAt = now();
    return 'granted';
  }

  /** Claim the terms for a live ask, so a parallel duplicate cannot open a second one. */
  function beginAsk(key) {
    const entry = entries.get(key);
    if (!entry || entry.status !== 'pending') return false;
    entry.status = 'asking';
    return true;
  }

  function settle(key, status, { decision = null, approver = null, provenance = null } = {}) {
    const entry = entries.get(key);
    if (!entry || (entry.status !== 'asking' && entry.status !== 'pending')) return undefined;
    entry.status = status;
    entry.decision = decision;
    entry.approver = approver;
    entry.provenance = provenance;
    entry.decidedAt = now();
    return entry;
  }

  /**
   * Record an approval that arrived outside a live ask — from the queue surface, or from an
   * agent acting on the user's earlier instruction. The citation of an agent approver is checked
   * by a verifier the integrator supplies; without one the grant is refused, because an
   * unverifiable citation is just a string an agent can write for itself.
   */
  async function grant(key, { approver, provenance } = {}) {
    const entry = entries.get(key);
    if (!entry) return { ok: false, reason: 'no such request' };
    if (entry.status !== 'pending') return { ok: false, reason: `request is ${entry.status}` };
    if (expired(entry)) {
      entry.status = 'expired';
      entry.decision = 'timeout';
      entry.decidedAt = now();
      return { ok: false, reason: 'request expired' };
    }
    const problem = approverProblem(approver, provenance);
    if (problem) return { ok: false, reason: problem };
    if (approver.kind === 'agent') {
      if (typeof verifyInstruction !== 'function') {
        return { ok: false, reason: 'agent approvals need an instruction verifier; none is configured' };
      }
      let verified = false;
      try {
        verified = (await verifyInstruction(entry.card, approver)) === true;
      } catch {
        // A verifier that fails has not verified anything. Refuse rather than assume.
        verified = false;
      }
      if (!verified) return { ok: false, reason: 'the cited instruction is not a prior user instruction' };
    }
    entry.status = 'approved';
    entry.approver = approver;
    entry.provenance = provenance;
    entry.decidedAt = now();
    return { ok: true, entry };
  }

  function get(operationId, revision) {
    return entries.get(keyOf(operationId, revision));
  }

  function list() {
    sweep();
    return [...entries.values()];
  }

  return { open, consume, beginAsk, settle, grant, get, list };
}
