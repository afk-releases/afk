import type { RoleScope } from "./domain/jobs";
import type { ScheduleAge } from "./domain/route-contracts";

/**
 * The pace popover's view, declared below `pace-view.ts`, which reads it, so
 * `pace-words.ts` and the popover name it without reaching above themselves
 * (AFK-5216).
 */

/**
 * What the pace popover shows (AFK-1187, redrawn by AFK-3595 to the Plan
 * design's pace board): the product's pace, the last seven days it holds
 * against, the account's week, and the dates a tried pace moves. Nothing
 * here changes anything: the what-if is the same order projected at
 * another pace.
 */
export interface PaceHorizon {
  /** The pace it was projected at. */
  perDay: number;
  /** Todos starting before today's end, and within 7 days, in start order. */
  today: string[];
  week: string[];
  runOutAt: string | null;
  /** Each scheduled todo's start. */
  starts: Record<string, string>;
  /** Each row's done-by (AFK-3595): when the last of its scheduled todos ends, by row key. */
  rowEnds: Record<string, string>;
  /** What the todos starting before today's end, and within 7 days, cost at their class's average. */
  todayUsd: number;
  weekUsd: number;
  /**
   * Where the subscription pool holds its first new start at this pace
   * (AFK-3149, the projection's `poolHold` of kind meter or account): the
   * clause, naming only the product's own client, and until when. Null
   * where nothing does, or only the pace.
   */
  poolHold: { kind: "meter" | "account"; clause: string; untilAt: string | null } | null;
}

export interface PaceView {
  /** The kept schedule's age (AFK-5094): the popover says it once past `oldAt`. */
  age: ScheduleAge;
  productId: string;
  productName: string;
  clientName: string;
  /** The pace someone chose, or null where none holds the sweep. */
  chosen: number | null;
  /** Last week's real rate, dollars a day. */
  lastWeek: number;
  /** What it runs at now: the chosen pace, else last week's rate. 0 with neither. */
  perDay: number;
  /**
   * What the pace holds against (AFK-3595): the last seven days' paced
   * spend, on todos (Dos and their Verify, and the turns that served them)
   * and on no todo (explorations, roles and passes). Incidents spend past
   * the pace, so neither counts them.
   */
  sevenDays: { todosUsd: number; overheadUsd: number };
  /** The client's account this week: a subscription or a paid budget, how much is used, and how far through the week it is. */
  account: {
    name: string;
    kind: "subscription" | "budget" | "credits";
    usedPercent: number | null;
    throughPercent: number;
    /** A Kiro seat with no cap (AFK-7193): its credits used this month, null where none is read since its reset, in place of `usedPercent`. */
    uncapped?: { used: number | null };
  } | null;
  /** At its own pace, and at the tried one, where one was asked for. */
  now: PaceHorizon | null;
  tried: PaceHorizon | null;
  /** Its placed rows in order, by key and name: what a tried pace's moved dates are listed by. */
  /** Each placed row, its `owner` where what names it is on another scope (AFK-2033), which the route cuts by. */
  placed: { key: string; name: string; owner?: RoleScope }[];
  /**
   * The cell its Dos run in (AFK-1445): how many it runs at once, how many
   * its schedule runs (AFK-3122, what its Dos filled over the 14 days), and
   * what it spends a day with that many on this product's order. Above
   * that, a higher pace changes nothing. Null with no cell, or none with a count.
   */
  cell: { name: string; slots: number; used: number; fullUsdPerDay: number } | null;
  /**
   * The lander's limit (AFK-2471): the repo whose lander, one landing at a
   * time, keeps up with the least spend a day, a landing's minutes there,
   * and that spend. Above it, a higher pace only lengthens its queue. Null
   * where the product lands nothing.
   */
  lander: { repo: string; minutes: number; usdPerDay: number } | null;
  /**
   * What the subscriptions its pool draws on refill a day, every product on
   * them together (AFK-3149, `poolRefillPerDay`): the pool's aggregate,
   * naming nobody. Null with no subscription in its pool.
   */
  poolRefillPerDay: number | null;
  /**
   * How many accounts refill it, and how many of them are Kiro seats
   * (AFK-10678), which name the pool sentence's accounts; subscriptions
   * where absent.
   */
  poolAccounts?: { accounts: number; seats: number };
}
