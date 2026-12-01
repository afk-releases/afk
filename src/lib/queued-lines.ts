import { restsOver } from "./activity";
import { queuedSessionLine } from "./answers-queued";
import { todosOwedAnswers } from "./store/bound/deferred-questions";
import { remember } from "./read-memo";
import { liveTodoSessions } from "./ready";
import { queuedReasons } from "./ready-sweep";
import { liveSessions } from "./live-sessions";
import { answersQueued } from "./standing";

/**
 * What holds each parked Do whose wait is over, read once for every look
 * that shows it (AFK-2957): Activity's queued cards and a parked Do's
 * stored cards (`/api/sessions/[id]/stored-questions`) both draw from it, so
 * `queuedReasons` stays the line's one decider, worked out once for the
 * board rather than once per pane per nudge.
 */
export interface QueuedLines {
  /** `restsOver`'s: the todos whose wait is over and nothing holds. */
  due: Set<string>;
  /** `restsOver`'s: the todos an open need holds, with those needs' refs. */
  held: Map<string, string[]>;
  /** Each due row's hold, as `queuedReasons` words it, by todo id: every row nothing in `held` holds. */
  reasons: Map<string, string>;
  /** A stored card's line, by todo id, for each todo whose answers are queued (`answersQueued`). */
  lines: Map<string, string>;
}

/**
 * The queued lines as they stand now, read afresh: the shared read's
 * computation. `heard` is told `restsOver`'s held cards as soon as they are
 * known, before the lines' own reads.
 */
export async function readQueuedLines(now = Date.now(), heard?: (held: Map<string, string[]>) => void): Promise<QueuedLines> {
  const [{ due, held, rows }, live] = await Promise.all([restsOver(now).then((r) => (heard?.(r.held), r)), liveTodoSessions(liveSessions.listLive())]);
  const liveIds = new Set(live.map((s) => s.todoId));
  const reason = queuedReasons(undefined, now);
  const [owed, reasons] = await Promise.all([
    todosOwedAnswers(rows.filter((t) => t.waitMetAt).map((t) => t.id)),
    Promise.all(rows.filter((t) => !held.has(t.id)).map(async (t) => [t.id, await reason(t)] as const)).then((r) => new Map(r)),
  ]);
  const lines = new Map<string, string>();
  // Owed answers are never held by a need (AFK-8319), but `owed` is read
  // after `held`: an answer settled between the two leaves its row held and
  // without a reason, so it gets no line until the next read.
  for (const t of rows) {
    const why = reasons.get(t.id);
    if (why === undefined || !answersQueued(t, liveIds.has(t.id), owed.has(t.id))) continue;
    lines.set(t.id, queuedSessionLine(why));
  }
  return { due, held, reasons, lines };
}

/**
 * `readQueuedLines`, shared by the read memo (`remember`): the first look
 * works it out, the rest take the same object until a table it read is
 * written, the live map moves or a hand nudge comes, for at most
 * `MEMO_KEEP_MS` (30 s). What it hands back is shared, so no caller changes
 * it. A call the suite counts reads afresh.
 *
 * What the memo can't see stands those 30 s, as Activity's memoised card
 * always has: what is kept in memory rather than the store (the load
 * latch, adoption, and on a hub the cells' reports and queue that
 * `roomForDo` and `dosAheadOf` read), and the clock (a rest whose hour
 * passes, a start's backoff ending). No line names a time finer than a
 * minute, so it takes no bucket. The ready sweep, `needsHolding` and
 * everything else that acts read fresh (Verification standard 2.16).
 */
export async function sharedQueuedLines(): Promise<QueuedLines> {
  return await remember("queued-lines", () => readQueuedLines());
}

/**
 * `sharedQueuedLines`, with the held cards on a promise of their own, for a
 * read that needs only them (AFK-3341): Activity's wait chains start once
 * `restsOver` answers, not behind the lines' owed answers and holds, as they
 * did before AFK-2957 shared the lines. Where the memo holds the lines, or
 * a look joins one already being worked out, `held` answers with them.
 */
export function sharedQueuedLinesInStages(): { held: Promise<Map<string, string[]>>; lines: Promise<QueuedLines> } {
  let hear!: (held: Map<string, string[]>) => void;
  let fail!: (e: unknown) => void;
  const held = new Promise<Map<string, string[]>>((resolve, reject) => ((hear = resolve), (fail = reject)));
  // Never left unhandled where its reader has already failed on `lines`.
  held.catch(() => {});
  const lines = remember("queued-lines", () => readQueuedLines(Date.now(), hear));
  lines.then((l) => hear(l.held), fail);
  return { held, lines };
}
