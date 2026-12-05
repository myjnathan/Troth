/**
 * Names this subsystem owns in the platform's shared vocabularies.
 *
 * WHY prefixed: tool names live in one process-wide registry and message-source kinds are a
 * merge-extensible sum type, so an unprefixed name would silently collide with another
 * plugin's contribution instead of failing.
 */

export const START_TASK_TOOL = 'troth_start_task';
export const REPORT_TOOL = 'troth_report_done';
export const STATUS_TOOL = 'troth_status';

/** Every tool this subsystem registers; they never count as work done inside a task. */
export const LIFECYCLE_TOOLS = Object.freeze([START_TASK_TOOL, REPORT_TOOL, STATUS_TOOL]);

/**
 * Source kind of every message this subsystem puts in front of the model.
 *
 * WHY our own kind and never `user`: principle 1 — it speaks for itself, never as you. A
 * demand for a report that looked like the person's message would be a lie about who said it.
 */
export const LIFECYCLE_SOURCE_KIND = 'troth-lifecycle';
