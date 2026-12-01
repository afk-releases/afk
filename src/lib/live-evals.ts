/**
 * The evals running now, by the cell whose eval pool runs each (AFK-9442):
 * what the `no-eval` chain gate reads beside the gateway's rows, since an
 * eval whose pod waits Pending for a node has sent nothing through the
 * gateway yet. `run_eval` (`tools/evals.ts`) says each start and end. Kept on
 * globalThis, so the delivery judge reads the one copy whichever bundle runs
 * it; a restart of the hub loses them, as it loses the runs themselves.
 */
interface LiveEval {
  cellId: string;
  startedAt: string;
}

const g = globalThis as unknown as { __afkLiveEvals?: Map<string, LiveEval> };
const live = () => (g.__afkLiveEvals ??= new Map());

/** A session's eval started in a cell's eval pool. */
export function liveEvalStarted(sessionId: string, cellId: string, startedAt: string): void {
  live().set(sessionId, { cellId, startedAt });
}

/** A session's eval ended, however it ended. */
export function liveEvalEnded(sessionId: string): void {
  live().delete(sessionId);
}

/** Every eval running now, with its session, cell and start. */
export function liveEvalRuns(): { sessionId: string; cellId: string; startedAt: string }[] {
  return [...live()].map(([sessionId, e]) => ({ sessionId, ...e }));
}
