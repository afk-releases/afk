import { addDays, boardTimeZone, dayKey } from "./board-calendar";
import type { ListedTodo, NeedAdder } from "./domain/todos";
import { isIced } from "./icebox";
import type { ClosureEdge } from "./store/needs";

/**
 * Where a milestone stands (AFK-2905): what's left and how that moved, from
 * its needs' edges as they stand
 * (`todo_needs.added_at`, AFK-2904) and when each closed. Never `created_at`
 * on an edge, which a Do's park re-dates; a removed need leaves no record,
 * so it is gone from the past too.
 *
 * - **What counts.** Every todo the walk down reaches, on any product,
 *   except Ops policy amendments and asks (`hold`), which are counted apart.
 *   One closed as won't-do stays left, since it holds the milestone until a
 *   person cuts its edge. One already done when it joined never joined.
 * - **When a need joined** the milestone, for what's left at a moment and
 *   the movement line: the earliest moment a whole path down to it stood,
 *   the earliest over its paths of the latest `added_at` on each.
 * - **Days are the board's** (`board-calendar.ts`): the sparkline's day
 *   ends and a week ago.
 *
 * Its date is the schedule's since AFK-3146 (`milestone-date.ts`), which
 * retired AFK-2905's replay.
 */

/** A todo as the standing reads it. */
export type StandingTodo = Pick<ListedTodo, "id" | "state" | "outcome" | "hold" | "createdAt" | "closedAt" | "onActivityAt" | "icedAt">;

/** One need on the page: when it joined and who added the edge that brought it. */
export interface Joined {
  id: string;
  at: string;
  adder: NeedAdder | null;
}

export interface Standing {
  /** Needs it counts that are not done. */
  left: number;
  /**
   * What was left at the end of each of the last seven board days, oldest
   * first, yesterday's last, each with the day that ended; null at a day end
   * before it became a milestone.
   */
  spark: { day: string; left: number | null }[];
  /**
   * Since a week ago, the first bar's day end, or since it became a
   * milestone (`became`) where that is later: what was left then, and what
   * closed and joined after. `was + joined - closed` is `left`. `became`
   * is the board day it became one, and how many days back that is.
   */
  movement: {
    became: { day: string; daysAgo: number } | null;
    was: number;
    closed: number;
    joined: number;
  };
  /** Needs it counts that are open and on Activity, and those a person iced. */
  inFlight: number;
  iced: number;
  /** What joined since `movement`'s moment, newest first. */
  joined: Joined[];
  /** The Ops policy amendments and asks under it, newest join first. */
  apart: Joined[];
}

export interface StandingInput {
  milestoneId: string;
  /** When it was marked a milestone (`milestoneAt`), which the movement line dates from ahead of any edge (AFK-13313). */
  markedAt?: string | null;
  edges: readonly ClosureEdge[];
  todos: ReadonlyMap<string, StandingTodo>;
  now: number;
  zone?: string;
}

const ms = (iso: string) => Date.parse(iso);

/** When a todo closed done, or null: a won't-do never closes for a milestone. */
const doneAt = (t: StandingTodo): number | null => (t.state === "closed" && t.outcome === "done" && t.closedAt ? ms(t.closedAt) : null);

/** Each need's join: the earliest over its paths of the latest `added_at` on each, with the edge into it that gave it. */
export function joinTimes(milestoneId: string, edges: readonly ClosureEdge[]): Map<string, { at: number; adder: NeedAdder | null }> {
  const best = new Map<string, { at: number; adder: NeedAdder | null }>();
  // Relax until nothing moves: each pass settles at least one more need, so
  // as many passes as edges, plus one, is enough even with a loop.
  for (let pass = 0, moved = true; moved && pass <= edges.length; pass++) {
    moved = false;
    for (const e of edges) {
      const above = e.parent === milestoneId ? -Infinity : best.get(e.parent)?.at;
      if (above === undefined) continue;
      const at = Math.max(above, ms(e.addedAt));
      const was = best.get(e.id);
      if (!was || at < was.at) {
        best.set(e.id, { at, adder: e.adder });
        moved = true;
      }
    }
  }
  return best;
}

/**
 * When it became a milestone (AFK-13313): its mark, else the first edge of
 * its own. With neither nobody knows, and it reads as long ago, so the
 * movement line reads from a week ago and names no moment.
 */
function becameAtOf(milestoneId: string, markedAt: string | null, edges: readonly ClosureEdge[]): number {
  if (markedAt) return ms(markedAt);
  const directs = edges.filter((e) => e.parent === milestoneId).map((e) => ms(e.addedAt));
  return directs.length > 0 ? Math.min(...directs) : Number.NEGATIVE_INFINITY;
}

/** Where one milestone stands at `now`. */
export function standingOf({ milestoneId, markedAt = null, edges, todos, now, zone = boardTimeZone() }: StandingInput): Standing {
  const at = new Date(now);
  const joins = joinTimes(milestoneId, edges);

  const counted: {
    todo: StandingTodo;
    join: number;
    done: number | null;
    adder: NeedAdder | null;
  }[] = [];
  const apart: Joined[] = [];
  for (const [id, join] of joins) {
    const todo = todos.get(id);
    if (!todo) continue;
    if (todo.hold !== null) {
      apart.push({
        id,
        at: new Date(join.at).toISOString(),
        adder: join.adder,
      });
      continue;
    }
    const done = doneAt(todo);
    // Already done when it joined: no join.
    if (done !== null && done <= join.at) continue;
    counted.push({ todo, join: join.at, done, adder: join.adder });
  }
  const leftAt = (moment: number) => counted.filter((c) => c.join <= moment && !(c.done !== null && c.done <= moment)).length;
  const left = counted.filter((c) => c.done === null).length;

  // The day ends: the first bar's is the end of the day a week back, and that is "a week ago".
  const ends = Array.from({ length: 7 }, (_, k) => addDays(at, k - 6, zone).getTime());
  const weekAgo = ends[0];
  const becameAt = becameAtOf(milestoneId, markedAt, edges);
  const from = becameAt > weekAgo ? becameAt : weekAgo;
  const spark = ends.map((end) => ({
    day: dayKey(new Date(end - 1), zone),
    left: end < becameAt ? null : leftAt(end),
  }));
  const after = (moment: number | null) => moment !== null && moment > from && moment <= now;
  const joinedSince = counted.filter((c) => after(c.join));
  const movement = {
    became:
      becameAt > weekAgo
        ? {
            day: dayKey(new Date(becameAt), zone),
            daysAgo: daysBack(at, becameAt, zone),
          }
        : null,
    was: leftAt(from),
    closed: counted.filter((c) => after(c.done)).length,
    joined: joinedSince.length,
  };

  return {
    left,
    spark,
    movement,
    inFlight: counted.filter((c) => c.todo.state === "open" && c.todo.onActivityAt !== null).length,
    iced: counted.filter((c) => isIced(c.todo)).length,
    joined: joinedSince
      .sort((a, b) => b.join - a.join)
      .map((c) => ({
        id: c.todo.id,
        at: new Date(c.join).toISOString(),
        adder: c.adder,
      })),
    apart: apart.sort((a, b) => ms(b.at) - ms(a.at)),
  };
}

/** How many board days before `at`'s the day holding `moment` is. */
function daysBack(at: Date, moment: number, zone: string): number {
  const key = dayKey(new Date(moment), zone);
  for (let k = 0; k < 8; k++) if (dayKey(addDays(at, -k, zone), zone) <= key) return k;
  return 8;
}
