/**
 * The exact-terms card: what a person is asked to approve, and what a machine checks afterwards.
 *
 * A card names one action (`operation_id`), one version of its terms (`revision`), a plain
 * summary a person can decide from alone, structured terms for machine verification, and an
 * expiry. The revision is derived from the terms, so changed terms cannot inherit an old yes.
 *
 * adapted from dsh-ee (Apache-2.0), dsh-plugin/src/approval.ts — describeArgs().
 */

import { createHash } from 'node:crypto';

/** Bump when the weights, floors or card shape change: it invalidates every approval in flight. */
export const POLICY_VERSION = 1;

/** The parameters a decision can hinge on. Anything else stays out of the card. */
const DECISION_KEYS = Object.freeze([
  'id', 'slug', 'kind', 'name', 'path', 'username', 'user_id', 'department', 'decision', 'enabled', 'reason',
]);
/** The subset that says WHO or WHAT the action is aimed at; it survives a rewrite of the content. */
const IDENTITY_KEYS = Object.freeze(['id', 'slug', 'name', 'path', 'username', 'user_id', 'department']);
const ID_KEYS = Object.freeze(['operation_id', 'idempotency_key', 'request_id']);

const VALUE_MAX = 60;
const SUMMARY_MAX = 240;

// Control, format, private-use and unassigned code points, including zero-width marks and
// bidirectional overrides: a line that shows one thing and means another cannot be decided from.
const INVISIBLE = /\p{C}/gu;
const HTML_COMMENT = /<!--[\s\S]*?-->/g;
const HTML_TAG = /<\/?[a-zA-Z][^>]*>/g;
const MD_IMAGE = /!\[([^\]]*)\]\(\s*[^)]*\)/g;
const MD_LINK = /\[([^\]]*)\]\(\s*[^)]*\)/g;
const MD_REF_IMAGE = /!\[([^\]]*)\]\[[^\]]*\]/g;
const MD_REF_LINK = /\[([^\]]*)\]\[[^\]]*\]/g;
const SCHEME_URL = /\b(?:https?|ftps?|file|data|mailto|tel|sms|javascript|vbscript|blob|wss?):[^\s]*/gi;
const PROTOCOL_RELATIVE = /(?<![\w:])\/\/[^\s]*/g;
const WWW = /\bwww\.[^\s]*/gi;
const DOMAIN = /\b([a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+)(\/[^\s]*)?/gi;
const ENTITY = /&(?:#\d{1,7}|#x[0-9a-f]{1,6}|[a-z][a-z0-9]{1,31});/gi;

const ACTION_TEXT = Object.freeze({
  read: ['read', '读取'],
  write: ['write', '写入'],
  send: ['send outside', '对外发送'],
  execute: ['run a command', '执行命令'],
});
const DATA_TEXT = Object.freeze({
  public: ['public', '公开'],
  internal: ['internal', '内部'],
  confidential: ['confidential', '机密'],
  restricted: ['restricted', '受限'],
});

/** Stable JSON: the same value must hash the same on every retry, whatever the key order. */
function canonical(value, seen = new Set()) {
  if (value === null) return 'null';
  switch (typeof value) {
    case 'string':
    case 'boolean':
      return JSON.stringify(value);
    case 'number':
      return Number.isFinite(value) ? JSON.stringify(value) : 'null';
    case 'bigint':
      return JSON.stringify(value.toString());
    case 'undefined':
    case 'function':
    case 'symbol':
      return 'null';
    default:
      break;
  }
  if (value instanceof Date) return JSON.stringify(value.toJSON());
  if (seen.has(value)) throw new TypeError('circular value');
  seen.add(value);
  try {
    if (Array.isArray(value)) return `[${value.map((item) => canonical(item, seen)).join(',')}]`;
    const keys = Object.keys(value)
      .filter((key) => {
        const t = typeof value[key];
        return t !== 'undefined' && t !== 'function' && t !== 'symbol';
      })
      .sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonical(value[key], seen)}`).join(',')}}`;
  } finally {
    seen.delete(value);
  }
}

export function digest(value) {
  return createHash('sha256').update(canonical(value)).digest('hex');
}

/**
 * Reduce text to what a person can safely read while deciding.
 *
 * Card text is assembled from tool arguments, which can carry anything the agent has read —
 * a web page, an email, a file. A link, image or tag in that text turns the decision moment
 * into a trip somewhere else, and bidirectional control characters can make a line say
 * something other than what it shows. So everything a renderer could act on is removed and
 * anything a renderer might auto-link is defanged rather than hidden, because the person still
 * needs to see which host was named.
 */
export function plain(input, max = SUMMARY_MAX) {
  let s = typeof input === 'string' ? input : String(input ?? '');
  s = s.replace(INVISIBLE, ' ');
  // Fullwidth angle brackets are not markup, but a renderer that folds them would make it so.
  s = s.replace(/[＜＞]/g, ' ');
  s = s.replace(HTML_COMMENT, ' ');
  s = s.replace(HTML_TAG, ' ');
  s = s.replace(MD_IMAGE, '[image removed]');
  s = s.replace(MD_LINK, '$1');
  s = s.replace(MD_REF_IMAGE, '[image removed]');
  s = s.replace(MD_REF_LINK, '$1');
  s = s.replace(SCHEME_URL, '[link removed]');
  s = s.replace(PROTOCOL_RELATIVE, '[link removed]');
  s = s.replace(WWW, '[link removed]');
  s = s.replace(DOMAIN, (_match, host, path) => `${host.replace(/\./g, '[.]')}${path ?? ''}`);
  s = s.replace(ENTITY, ' ');
  s = s.replace(/[<>]/g, ' ');
  s = s.replace(/\s+/g, ' ').trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

const scalar = (value) => {
  const t = typeof value;
  // Booleans are included, unlike the original: `enabled=false` is often the whole decision.
  return t === 'string' || t === 'number' || t === 'boolean';
};

function pick(args, keys) {
  const out = {};
  if (!args || typeof args !== 'object') return out;
  for (const key of keys) if (scalar(args[key])) out[key] = args[key];
  if (scalar(args.spec?.title)) out['spec.title'] = args.spec.title;
  return out;
}

/**
 * The few arguments that say "to whom, what" as one short fragment for the approval card.
 *
 * adapted from dsh-ee (Apache-2.0), dsh-plugin/src/approval.ts — same key list, same 60-character
 * cut; values are additionally passed through plain(), because here the arguments are not
 * assumed to be the agent's own words.
 */
export function describeArgs(args, zh = true) {
  if (!args || typeof args !== 'object') return '';
  const picked = pick(args, DECISION_KEYS);
  const parts = Object.entries(picked).map(([key, value]) => {
    const label = key === 'spec.title' ? 'title' : key;
    return `${label}=${plain(String(value), VALUE_MAX)}`;
  });
  if (!parts.length) return '';
  return zh ? `（${parts.join('，')}）` : ` (${parts.join(', ')})`;
}

function summarize(locale, { tool, args, factors, urgency, minutes }) {
  const zh = locale === 'zh';
  const action = ACTION_TEXT[factors.action][zh ? 1 : 0];
  const data = DATA_TEXT[factors.data][zh ? 1 : 0];
  const harm = urgency.urgent ? plain(urgency.harm, 120) : '';
  const text = zh
    ? `Troth：Agent 将用 ${tool} ${action}${describeArgs(args, true)}。密级：${data}。`
      + (urgency.urgent ? `紧迫，正在造成损害：${harm}。` : '不紧迫。')
      + `批准前不会执行；批准 ${minutes} 分钟内有效。`
    : `Troth: the agent will ${action} with ${tool}${describeArgs(args, false)}. Data: ${data}. `
      + (urgency.urgent ? `Urgent, damage is happening now: ${harm}. ` : 'Not urgent. ')
      + `Nothing runs until you approve; the approval is valid for ${minutes} minutes.`;
  return plain(text, SUMMARY_MAX);
}

/**
 * Build the card for one call.
 *
 * `operation_id` names the action and survives a rewrite of its content; `revision` is a hash of
 * everything the person was shown, so any change — an argument, a classification, the urgency
 * claim — produces different terms and an old approval no longer matches. Time is left out of
 * the hash on purpose: a retry of the same call must land on the same revision.
 */
export function buildCard({ tool, args, factors, urgency, now, ttlMs }) {
  const argsDigest = digest(args ?? null);
  const identity = pick(args, IDENTITY_KEYS);
  const explicit = ID_KEYS.map((key) => args?.[key]).find((value) => typeof value === 'string' && value.trim());
  const operationId = explicit ?? `op_${digest({ tool, identity: Object.keys(identity).length ? identity : argsDigest }).slice(0, 16)}`;
  const terms = {
    tool,
    action: factors.action,
    data: factors.data,
    agent_level: factors.agentLevel,
    urgent: urgency.urgent,
    harm: urgency.harm,
    // `params` are the values as shown, cut like the card; `args_digest` is what a machine checks,
    // because a cut value cannot prove that the long argument behind it did not change.
    params: Object.fromEntries(Object.entries(pick(args, DECISION_KEYS)).map(([key, value]) => [
      key,
      typeof value === 'string' && value.length > VALUE_MAX ? `${value.slice(0, VALUE_MAX)}…` : value,
    ])),
    args_digest: `sha256:${argsDigest}`,
  };
  const revision = `r${POLICY_VERSION}-${digest({ policy: POLICY_VERSION, terms }).slice(0, 16)}`;
  const expiresAt = new Date(now + ttlMs).toISOString();
  // The expiry is stated as a duration, not a timestamp: a timestamp carries dots that the
  // link-defanging pass would rewrite, and "valid for 30 minutes" is what a decision needs.
  const minutes = Math.max(1, Math.round(ttlMs / 60000));
  return {
    operation_id: operationId,
    revision,
    summary: {
      en: summarize('en', { tool, args, factors, urgency, minutes }),
      zh: summarize('zh', { tool, args, factors, urgency, minutes }),
    },
    terms,
    expires_at: expiresAt,
  };
}

/**
 * Recompute the terms from the call that is about to run and compare. The gate calls this before
 * it lets anything through, so an approval can only ever cover the call it was shown for.
 */
export function verifyCard(card, { tool, args, factors, urgency }) {
  try {
    const again = buildCard({ tool, args, factors, urgency, now: 0, ttlMs: 0 });
    return again.operation_id === card.operation_id
      && again.revision === card.revision
      && again.terms.args_digest === card.terms.args_digest;
  } catch {
    // Terms that cannot be recomputed cannot be shown to match; the caller hands back.
    return false;
  }
}
