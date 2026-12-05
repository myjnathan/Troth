/**
 * Prompt contributions: the behavioural half of F2 and the visible interruption count.
 *
 * WHY both a section and a context: a section is stable text the model reads once per
 * conversation, so it must not change every step (it would break the prompt cache for no
 * reason). The live facts — which task is open, how often the user has been interrupted —
 * change every step, so they belong in the runtime context the platform refreshes.
 */

import { PROMPT_RULES } from './texts.js';

/**
 * WHY order 450: the platform's own policy sections sit at 500 (`PLAN_POLICY`) and 600
 * (`TEAM_POLICY`). A task boundary is policy too, and it has to be read before them.
 */
export function lifecyclePromptSection() {
  return { name: 'troth:lifecycle', order: 450, text: PROMPT_RULES };
}

/** WHY order 118: next to the platform's own approval-policy context (115). */
export function lifecyclePromptContext({ stateOfAgent, counter }) {
  return {
    name: 'troth:lifecycle-state',
    order: 118,
    text: (context) => {
      const agent = context?.agent;
      // A bare assembly (diagnostics, tests) has no session to state.
      if (agent === undefined) return '';
      const state = stateOfAgent(agent);
      const weekly = counter.summary();
      const session = counter.summary(agent.id);
      const task = state.task === null
        ? 'no open task'
        : `open task "${state.task.title === '' ? '(untitled)' : state.task.title}" (authorized by ${state.task.openedBy})`;
      return `Troth lifecycle: ${task}. The user has been interrupted ${weekly.window} times in the `
        + `last 7 days (${session.window} in this session) — ask only when the consequence `
        + 'requires it; the budget is theirs, not yours.';
    },
  };
}
