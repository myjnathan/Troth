/**
 * Message construction and text extraction.
 *
 * WHY hand-built messages: the platform's `createUserMessage` lives in a package this plugin
 * does not depend on, and adding that dependency is outside this subsystem's scope. The wire
 * shape is the documented one (`{ id, role, content, source }`), so a plain frozen object
 * is what the inbox splice and the session append already accept.
 */

import { randomUUID } from 'node:crypto';

import { LIFECYCLE_SOURCE_KIND } from './names.js';

/** The platform bounds a `notice` summary to this many characters. */
export const SUMMARY_MAX = 120;

function deepFreeze(value) {
  if (value === null || typeof value !== 'object' || Object.isFrozen(value)) return value;
  Object.freeze(value);
  for (const key of Object.keys(value)) deepFreeze(value[key]);
  return value;
}

/** The visible text of a content-block list; non-text blocks contribute nothing. */
export function textOf(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  let text = '';
  for (const block of content) {
    if (block?.type === 'text' && typeof block.text === 'string') text += block.text;
  }
  return text;
}

/** A one-line label for a task, taken from what the person actually wrote. */
export function titleOf(content, max = 80) {
  const text = textOf(content).replace(/\s+/g, ' ').trim();
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

/** Bound a notice summary the way the platform's `boundContextSummary` does. */
export function boundSummary(text) {
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim();
  return flat.length <= SUMMARY_MAX ? flat : `${flat.slice(0, SUMMARY_MAX - 1)}…`;
}

/**
 * One model-facing message from this subsystem.
 *
 * WHY `form: 'notice'`: the platform's context vocabulary has a shape for "a one-off account
 * of something that just happened", and a UI that knows the form can show the summary without
 * expanding the row. An unknown producer kind still renders; it just renders generically.
 */
export function lifecycleMessage(text, summary = text) {
  return deepFreeze({
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: LIFECYCLE_SOURCE_KIND, form: 'notice', summary: boundSummary(summary) },
  });
}
