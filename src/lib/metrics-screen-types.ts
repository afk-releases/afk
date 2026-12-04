import type { LineSpeedReads, PartsReads } from "./line-speed";
import type { CodeHealthDeps } from "./metrics-code-health";
import type { Store } from "./store";

/**
 * What the Metrics screen reads from the store, declared below
 * `metrics-screen.ts` so the kept reading that serves it names it without
 * reaching above itself (AFK-5216).
 */

/**
 * What the Metrics screen reads (AFK-499's plan, AFK-500): one calendar week
 * and the five before it, across every product or one.
 *
 * Every figure comes from a few thousand low-volume `session_events` rows,
 * read by type and time window through `idx_events_type_at` (AFK-505) and
 * worked out here. Nothing reads a session's whole log, and nothing keeps a
 * running total: the store's reads are the record (see the plan's *How it is
 * built*).
 *
 * Takes the store's reads rather than importing the process-wide one, so a
 * test hands it a board of its own.
 */
export type MetricsScreenDeps = Pick<
  Store,
  | "doEndsSince"
  | "doEndsBetween"
  | "liveDoSessionIds"
  | "doEventsBetween"
  | "firstDoAt"
  | "doneTodosBetween"
  | "filedTodosBetween"
  | "wontDoTodosBetween"
  | "firstDoAtFor"
  | "openTodoCount"
  | "asksBetween"
  | "todoClosers"
  | "handEventsBetween"
  | "rollupSpend"
  | "verdictRoundsFor"
  | "sessionsByIds"
  | "todosByIds"
  | "productsByIds"
> &
  // The store's finished days, which a kept part reads in place of the event log where given (AFK-8736).
  Partial<Pick<Store, "doEndsOfDay" | "doEventsOfDay">> &
  SpeedReads &
  CodeHealthDeps & {
  /** Where a todo opens, spelled where the app spells it (`session-where.ts`). */
  hrefs: { todo(productId: string, ref: string): string };
};

/**
 * Metrics' *Speed* (AFK-2373): six weeks and the week shown's seven days of
 * `line-speed.ts`'s figures, the week's Start to close split into its parts,
 * and its checks day by day. Nothing here works a figure out: the module is
 * the one decider (Verification standard 2.8), and this only lays its
 * figures out by week and day.
 *
 * **Kept by window.** The module works its medians out in SQL, and a median
 * can't be merged, so what is kept is figures, never rows (settled with
 * AFK-2357). A window that has ended is finished, since a landing, a check
 * run and a todo's close each count where they ended: every finished window
 * a visit shows is read in one batch and kept (`kept`), and only the
 * windows still running, the running week and today, are read on each
 * visit. A day still to come is read not at all. *Where the time went* for
 * the running week keeps each todo's parts for the days already finished
 * and reads only today's todos, then takes its medians over both.
 */
export type SpeedReads = LineSpeedReads & PartsReads & Pick<Store, "installWindows" | "productsByIds" | "landingRunsFrom">;
