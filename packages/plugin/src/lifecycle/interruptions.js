/**
 * Interruption counter.
 *
 * WHY this exists at all: the attention budget is an acceptance line, not a preference —
 * "an agent that interrupts you fifty times a week has failed, however capable it is". A
 * number nobody keeps is not a budget, so every ask that reaches the person is counted here
 * and the count is readable by the model, the report, and the log.
 *
 * WHY a rolling window: the budget is weekly. An all-time total cannot tell you whether this
 * week was acceptable.
 */

export const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

/** Cap on retained rows; far above any real week, and it bounds a runaway caller. */
const RETAIN_LIMIT = 20_000;

function isRow(value) {
  return value !== null && typeof value === 'object'
    && typeof value.at === 'number' && Number.isFinite(value.at)
    && typeof value.kind === 'string';
}

export function createInterruptionCounter({ now = () => Date.now(), windowMs = WEEK_MS } = {}) {
  let rows = [];
  let allTime = 0;

  function prune(at) {
    const floor = at - windowMs;
    if (rows.length === 0 || (rows[0].at >= floor && rows.length <= RETAIN_LIMIT)) return;
    rows = rows.filter((row) => row.at >= floor).slice(-RETAIN_LIMIT);
  }

  /**
   * Count one interruption. `kind` says which seam reached the person (`approval`,
   * `question`), so a budget can be read per cause and not only in aggregate.
   */
  function record(kind, detail = {}, sessionId) {
    const at = now();
    prune(at);
    const row = { at, kind, ...detail };
    if (sessionId !== undefined) row.sessionId = String(sessionId);
    rows.push(row);
    allTime++;
    return row;
  }

  /** Counts inside the window, optionally for one session only. */
  function summary(sessionId, at = now()) {
    prune(at);
    const scoped = sessionId === undefined ? rows : rows.filter((row) => row.sessionId === String(sessionId));
    const byKind = {};
    for (const row of scoped) byKind[row.kind] = (byKind[row.kind] ?? 0) + 1;
    return {
      window: scoped.length,
      windowMs,
      byKind,
      lastAt: scoped.length === 0 ? null : scoped[scoped.length - 1].at,
      allTime: sessionId === undefined ? allTime : scoped.length,
    };
  }

  return {
    record,
    summary,
    /** Rows for a durable owner to persist; this counter itself keeps them in memory only. */
    snapshot: () => rows.map((row) => ({ ...row })),
    restore(saved) {
      rows = Array.isArray(saved) ? saved.filter(isRow).slice(-RETAIN_LIMIT) : [];
      allTime = rows.length;
    },
  };
}
