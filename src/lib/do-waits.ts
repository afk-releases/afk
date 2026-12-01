import type { DoEvent } from "./store/measures";

/**
 * A Do's waits on you, read from its events, and the spans they cover:
 * below `metrics-screen.ts` and `line-speed.ts`, which both read them, so
 * neither loads the other for them (AFK-5217).
 */

export type Span = [number, number];

export function union(spans: Span[]): Span[] {
  const sorted = spans.filter(([a, b]) => b > a).sort((x, y) => x[0] - y[0]);
  const out: Span[] = [];
  for (const [a, b] of sorted) {
    const last = out[out.length - 1];
    if (last && a <= last[1]) last[1] = Math.max(last[1], b);
    else out.push([a, b]);
  }
  return out;
}

/** `a` with every part `b` covers taken out; both already unions. */
export function subtract(a: Span[], b: Span[]): Span[] {
  const out: Span[] = [];
  for (const [start, end] of a) {
    let from = start;
    for (const [bs, be] of b) {
      if (be <= from || bs >= end) continue;
      if (bs > from) out.push([from, bs]);
      from = Math.max(from, be);
    }
    if (from < end) out.push([from, end]);
  }
  return out;
}

export const total = (spans: Span[]) => spans.reduce((n, [a, b]) => n + (b - a), 0);

/** One interval a Do spent waiting on you, and what kind of wait it was. */
export interface Wait {
  sessionId: string;
  todoId: string;
  productId: string;
  span: Span;
  asked: boolean;
  /** The rest's line or the card's question, for the longest-waits row. */
  line: string | null;
}

/** What a parked Do's wait needs to know of its todo now. */
export interface WaitTodo {
  closedAt: string | null;
  /** The todo holds a rest or a wait: something is set to wake its Do. */
  held: boolean;
}

/**
 * Every wait in `events`, which hold one or more sessions' events oldest
 * first. A wait still open at the end of what was read runs to `openUntil`.
 *
 * - **A card** waits from its `permission_request` until the
 *   `permission_resolved` with its `requestId`, the session's next
 *   `permission_request`, or the session's end. A session has one card
 *   slot, so a later card means this one was asked again after a restart
 *   (AFK-703) — `adopt` closes it as replaced, and logs from before it
 *   did are closed here.
 * - **A `needs_you` rest**, while the session is live, waits until its next
 *   `user_input` or `permission_resolved`, or a `status` of running: a later
 *   `running` means something woke it.
 * - **A parked Do waits on you too.** A Do parks by ending, and its rest is
 *   judged after the `ended` status lands, so a `needs_you` rest after the
 *   end, or one the session ended under, goes on waiting until you restart
 *   it (a revive whose turn opens with `user_input`) or its todo closes.
 *   Where the platform revived it instead (`rest_until`, `wait_for`, a peer's
 *   message, a routed question), something was set to wake it, and the
 *   parked part is no wait on you. Still parked, it counts to `openUntil`
 *   only while its todo holds no rest or wait (settled with AFK-495).
 *
 * A rest is *stuck* when the guard turned the session's own "waiting" into
 * `needs_you` because nothing was set to wake it (`rest-verdict.ts`), and
 * asked you otherwise.
 */
export async function waitsOf(
  events: DoEvent[],
  openUntil: number,
  todoOf: (todoId: string) => Promise<WaitTodo | null>,
): Promise<Wait[]> {
  const bySession = new Map<string, DoEvent[]>();
  for (const e of events) {
    const list = bySession.get(e.sessionId);
    if (list) list.push(e);
    else bySession.set(e.sessionId, [e]);
  }
  const isEnd = (x: DoEvent) => x.type === "status" && (x.status === "ended" || x.status === "error");
  const isRevive = (x: DoEvent) => x.type === "status" && (x.status === "starting" || x.status === "running");
  const waits: Wait[] = [];
  for (const list of bySession.values()) {
    let ended = false;
    events: for (const [i, e] of list.entries()) {
      if (isEnd(e)) ended = true;
      else if (isRevive(e)) ended = false;

      if (e.type === "permission_request" && !ended) {
        let close = openUntil;
        for (let k = i + 1; k < list.length; k++) {
          const x = list[k];
          if (
            (x.type === "permission_resolved" && x.requestId === e.requestId) ||
            x.type === "permission_request" ||
            isEnd(x)
          ) {
            close = Date.parse(x.at);
            break;
          }
        }
        waits.push({
          sessionId: e.sessionId,
          todoId: e.todoId,
          productId: e.productId,
          span: [Date.parse(e.at), close],
          asked: true,
          line: e.question ?? (e.toolName ? `Permission for ${e.toolName}` : null),
        });
        continue events;
      }
      if (e.type !== "rest" || e.state !== "needs_you") continue events;

      const start = Date.parse(e.at);
      // Where the live part ended, if the session ended under the rest.
      let liveEnd: number | null = ended ? start : null;
      let close: number | null = null;
      // Whether the parked part, if any, is a wait on you.
      let parkedCounts = true;
      for (let k = i + 1; k < list.length && close === null; k++) {
        const x = list[k];
        if (liveEnd === null) {
          if (x.type === "user_input" || x.type === "permission_resolved" || (x.type === "status" && x.status === "running")) {
            close = Date.parse(x.at);
          } else if (isEnd(x)) {
            liveEnd = Date.parse(x.at);
          }
        } else if (x.type === "user_input") {
          close = Date.parse(x.at);
        } else if (isRevive(x)) {
          // Revived: by you if its turn opens with your words, by the
          // platform otherwise.
          let byYou = false;
          for (let j = k + 1; j < list.length; j++) {
            const y = list[j];
            if (y.type === "user_input") {
              byYou = true;
              break;
            }
            if (y.type === "rest" || isEnd(y) || (y.type === "status" && y.status === "idle")) break;
          }
          close = Date.parse(x.at);
          parkedCounts = byYou;
        }
      }
      if (liveEnd !== null) {
        const todo = await todoOf(e.todoId);
        const closedAt = todo?.closedAt ? Date.parse(todo.closedAt) : null;
        if (close === null) {
          // Still parked when the read ends: it waits on you only while
          // nothing is set to wake it.
          close = openUntil;
          if (todo?.held && closedAt === null) parkedCounts = false;
        }
        if (closedAt !== null && closedAt < close) close = Math.max(closedAt, liveEnd);
        if (!parkedCounts) close = liveEnd;
      }
      if (close === null) close = openUntil;
      if (close <= start) continue events;
      waits.push({
        sessionId: e.sessionId,
        todoId: e.todoId,
        productId: e.productId,
        span: [start, close],
        // A `waiting` afk stopped believing is stuck, not asking: with no
        // task live (`guard`), or past its ceiling (AFK-569).
        asked: !(e.said === "waiting" && ((e.realTasks ?? 0) === 0 || !!e.ceiling)),
        line: e.line ?? null,
      });
    }
  }
  return waits;
}
