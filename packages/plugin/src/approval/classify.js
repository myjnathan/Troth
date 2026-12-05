/**
 * Two-dimensional gate decision.
 *
 * Consequence decides WHETHER to ask; urgency decides interrupt-or-queue. The two are kept
 * apart on purpose: an urgent claim may change how a person is reached, never whether the
 * person is asked, so crying wolf can cost an interruption but can never buy an approval.
 *
 * Sources: docs/ARCHITECTURE.md §3; trust gradient in docs/REQUIREMENTS.md §3.
 */

/** Action level: what the call does to the world. */
export const ACTIONS = Object.freeze(['read', 'write', 'send', 'execute']);
/** Data classification: what the call touches. */
export const DATA_CLASSES = Object.freeze(['public', 'internal', 'confidential', 'restricted']);
/** Agent level: how much authority the caller has. 1 probation · 2 standard · 3 trusted. */
export const AGENT_LEVELS = Object.freeze([1, 2, 3]);

const ACTION_WEIGHT = Object.freeze({ read: 1, write: 2, send: 3, execute: 4 });
const DATA_WEIGHT = Object.freeze({ public: 1, internal: 2, confidential: 4, restricted: 8 });
/** A higher level subtracts risk rather than adding it: authority is what the agent may carry. */
const AGENT_WEIGHT = Object.freeze({ 1: 3, 2: 2, 3: 1 });

/** At or below this score a read/write is light enough to do without asking. */
export const LIGHT_MAX = 4;
/** At or above this score the agent has no authority at all, even with an approval. */
export const BEYOND_MIN = 24;

/**
 * Outbound and executed work is never automatic, whatever the data class or the agent level:
 * it leaves the boundary or changes things in ways a person cannot take back, and the trust
 * gradient puts external commitments and irreversible changes in the "hesitate" column without
 * exception. A floor here beats a threshold, because a threshold invites tuning until the
 * annoying cases slip under it.
 */
const NEVER_LIGHT = new Set(['send', 'execute']);

export const CONSEQUENCES = Object.freeze(['light', 'heavy', 'beyond']);
export const ROUTES = Object.freeze(['auto', 'queue', 'interrupt', 'handback']);

const show = (value) => JSON.stringify(value) ?? String(value);

/**
 * Weigh action × data × agent level. The product is multiplicative so one factor at its worst
 * can carry the result alone: no run of "mostly harmless" factors averages a restricted-data
 * or outbound action down into the automatic tier.
 *
 * Unknown input is counted as the most severe value rather than the most likely one. A gate
 * that guesses is a gate that can be talked into the wrong tier by anything it failed to parse.
 */
export function consequenceOf({ action, data, agentLevel } = {}) {
  const why = [];
  const a = ACTIONS.includes(action) ? action : 'execute';
  if (a !== action) why.push(`unknown action ${show(action)} counted as execute`);
  const d = DATA_CLASSES.includes(data) ? data : 'restricted';
  if (d !== data) why.push(`unknown data class ${show(data)} counted as restricted`);
  const l = AGENT_LEVELS.includes(agentLevel) ? agentLevel : 1;
  if (l !== agentLevel) why.push(`unknown agent level ${show(agentLevel)} counted as 1`);

  const score = ACTION_WEIGHT[a] * DATA_WEIGHT[d] * AGENT_WEIGHT[l];
  let consequence = 'light';
  if (score >= BEYOND_MIN) consequence = 'beyond';
  else if (score > LIGHT_MAX || NEVER_LIGHT.has(a)) consequence = 'heavy';
  return { consequence, score, action: a, data: d, agentLevel: l, why };
}

/**
 * The 2×2 table. "Beyond" and "light" ignore urgency because urgency says nothing about
 * authority or about how reversible an action is; only a heavy action has a real choice
 * between waiting in a queue and interrupting a person.
 */
export function routeOf(consequence, urgent) {
  if (consequence === 'beyond') return 'handback';
  if (consequence === 'light') return 'auto';
  return urgent ? 'interrupt' : 'queue';
}

/** One call to the whole decision, for callers that do not need the pieces. */
export function decide(factors, urgency) {
  const verdict = consequenceOf(factors);
  return { ...verdict, urgent: urgency.urgent, route: routeOf(verdict.consequence, urgency.urgent) };
}

function ruleMatches(rule, tool) {
  const m = rule?.tool;
  try {
    if (typeof m === 'string') return m === tool;
    if (m instanceof RegExp) return m.test(tool);
    if (typeof m === 'function') return m(tool) === true;
  } catch {
    // A rule that throws is a rule that did not match; the caller hands back instead of guessing.
  }
  return false;
}

/**
 * Classification comes from configured rules only — first match wins, no match stays unknown.
 * Inferring an action level from a tool's name or arguments would be a guess, and a guess here
 * is what lets an unclassified tool through as "just a read".
 */
export function resolveFactors({ tool, agentId, settings }) {
  const rules = Array.isArray(settings?.rules) ? settings.rules : [];
  const rule = rules.find((candidate) => ruleMatches(candidate, tool));
  const levels = settings?.agentLevels;
  const level = levels && agentId !== undefined ? levels[agentId] : undefined;
  return {
    action: rule?.action,
    data: rule?.data,
    agentLevel: level ?? settings?.agentLevel ?? 1,
    matched: Boolean(rule),
  };
}

/**
 * Urgency is a claim with a stated harm, not a mood. Without the harm text there is nothing to
 * show the person being interrupted and nothing to audit afterwards, so the claim does not count.
 */
export function urgencyOf(args) {
  const claim = args && typeof args === 'object' ? args.troth : undefined;
  const harm = typeof claim?.harm === 'string' ? claim.harm.trim() : '';
  return claim?.urgent === true && harm ? { urgent: true, harm } : { urgent: false, harm: null };
}
