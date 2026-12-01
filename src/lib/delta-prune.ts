import type { PruneMark } from "./domain/session-events";
export type { PruneMark } from "./domain/session-events";

/**
 * Which stream deltas are dead (AFK-503, ADR 0047).
 *
 * The SDK streams a message token by token (`stream_event`, from
 * `includePartialMessages`) and then sends the message whole (`assistant`).
 * The deltas exist so a viewer can watch a message being written; the
 * transcript fold turns them into streaming placeholders and, when an
 * `assistant` arrives, throws every placeholder away and pushes that
 * message's final blocks instead. From that moment the deltas before it
 * change nothing the fold produces, and they were 87% of `session_events`.
 *
 * The rule is the fold's, not a turn's. **A delta is dead once an `assistant`
 * follows it with no `result` in between.** A `result` is the other place
 * the fold touches placeholders, and it does the opposite: one still
 * streaming was cut off (an interrupt, an abort), and the fold *keeps* it,
 * marked finished. Those deltas are the only record of that partial
 * message, so they are never deleted. Only what precedes the cut-off
 * message's first `content_block_start` dies at a `result`: the trailing
 * `content_block_stop`, `message_delta` and `message_stop` of a message whose
 * `assistant` already landed, which no fold step reads once its placeholder
 * is gone.
 *
 * A `PruneMark` is what one event is, as far as this rule cares; anything
 * else (`user`, `system`, a status event) is null and passes through.
 */

/** What an `sdk` message is, to the pruner. Null for every other event. */
export function pruneMark(type: string, payload: unknown): PruneMark | null {
  if (type !== "sdk" || !payload || typeof payload !== "object") return null;
  const m = payload as { type?: unknown; event?: { type?: unknown } };
  if (m.type === "stream_event") {
    return m.event?.type === "content_block_start" ? "start" : "delta";
  }
  if (m.type === "assistant") return "assistant";
  if (m.type === "result") return "result";
  return null;
}

/**
 * Walks one session's events in seq order and says, at each, which deltas
 * just died. The live session feeds it as messages arrive; the historic
 * sweep feeds it the stored rows. Both delete what it returns.
 *
 * It holds only the deltas since the last `assistant` or `result`, which is
 * one message's worth. A walker that starts partway through a session (a
 * fresh process on a revived one) has nothing pending from before it, so it
 * can only ever keep too much, never delete too much.
 */
export class DeltaPruner {
  private pending: number[] = [];
  /** Index in `pending` of the first `content_block_start`, or -1. */
  private firstStart = -1;

  see(seq: number, mark: PruneMark | null): number[] {
    if (mark === null) return [];
    if (mark === "delta" || mark === "start") {
      if (mark === "start" && this.firstStart < 0) this.firstStart = this.pending.length;
      this.pending.push(seq);
      return [];
    }
    const dead =
      mark === "result" && this.firstStart >= 0
        ? this.pending.slice(0, this.firstStart)
        : this.pending;
    this.pending = [];
    this.firstStart = -1;
    return dead;
  }
}
