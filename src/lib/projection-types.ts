import type { TodoSize } from "./domain/todos";

/**
 * What the schedule is projected from, the product's averages, declared
 * below `projection.ts` so the pace that reads them takes the type without
 * reaching above itself (AFK-5216).
 */

/** How long a todo of one class takes, and what it costs, on average. */
export interface ClassAverage {
  /** Elapsed hours from its first Do's start to its close: what the sweep's pace gate weighs a Do's burn by. */
  hours: number;
  /** Of those, hours spent waiting on a person in the Inbox. */
  youHours: number;
  /**
   * Its slot time (AFK-1445, AFK-2471), the mean (AFK-4521): hours its Dos
   * were live outside its landings in flight, plus its verifications'. What
   * holds one of the cell's slots, its wake after landing included. The mean,
   * since how many todos a day's slots finish is a sum: a replay of three
   * snapshots put the median at 1.83× the closes within 24 h and the mean at
   * 1.28×, with row ends a tie (AFK-1760 had picked the median for those).
   */
  runHours: number;
  /** Of those, the median hours its Do was live after its last landing that landed, to its close (AFK-2471). */
  wakeHours: number;
  /**
   * Its slot time, the mean (AFK-1946): what its live burn, its cost an hour
   * running, is read over. The same figure as `runHours` since AFK-4521;
   * read as `runHours` where not said.
   */
  burnHours?: number;
  /** The median count of question cards and stuck rows naming one todo, 0 while most name none. */
  waitsPerTodo: number;
  /**
   * Its rests (AFK-3145): hours its Dos rested before it closed, summed per
   * todo, the mean over its todos, the zeros of those that never rested
   * included: a replay of AFK-2473's snapshots picked it over the median
   * and the 75th percentile, nearest on closes. A rest that ended in a wake counts, not one
   * on you, a landing, a Verify or an error. The schedule gives this rest
   * after its run to each todo of a product that lands nothing. 0 where not said.
   */
  restsHours?: number;
  /**
   * Its rests after landing (AFK-11673): of its todos that landed, the hours
   * their Dos rested from their last landing to their close, the mean with
   * the zeros, read as `restsHours` is. The schedule gives each todo it
   * lands this rest between its landing and its wake. `restsHours` where
   * not said, as on averages kept before it or a class none of whose todos
   * landed.
   */
  restsAfterLandingHours?: number;
  /** Its Do sessions' spend. */
  doUsd: number;
  /** The managers' turns that served it (AFK-1945): its filer's answers, a role's, its readiness check. */
  filerUsd: number;
  /** `doUsd + filerUsd`: what the todo costs. */
  usd: number;
  /** How many done todos the hours were averaged over. */
  n: number;
}

/** What the schedule reads of the averages: the rate is the caller's to turn into a pace. */
export type ScheduleAverages = Omit<Averages, "at" | "lastWeekUsdPerDay">;

/** A product's rolling averages, over the 14 days to `at`. */
export interface Averages {
  at: string;
  /**
   * A todo in an epic, and one outside any. Since AFK-3407 a todo takes
   * only its filer's answer cost from these, which is much higher where an
   * exploration answers; the rest of its class is its size's. A todo is
   * weighed wholly by these only where the averages have no sizes, as a
   * fixture's may not.
   */
  inEpic: ClassAverage;
  outside: ClassAverage;
  /**
   * Each size afk reads a todo as (AFK-3407): the product's done todos of
   * that size, or its whole record where fewer than `MIN_CLASS` of them ran,
   * or `FIRST_GUESS`'s for the size where none of its todos did.
   */
  bySize?: Readonly<Record<TodoSize, ClassAverage>>;
  /** Every done todo together, sized or not: what a todo afk hasn't sized is weighed by (AFK-3407). */
  whole?: ClassAverage;
  /**
   * The median stay in the Inbox by kind (AFK-1445): a question card or a
   * stuck row naming one of the product's todos, and an ask across the
   * client's products, so no client reads another client's record.
   */
  inboxHours: { question: number; ask: number };
  /**
   * The median rest of its Dos that ended in a wake, leaving out one that
   * overlaps the Do's own landing (AFK-2471): how long a rest the record
   * names no reason for lasts.
   */
  restHours: number;
  /** Each repo it lands in, and its lander (AFK-2471); none where it has no landing record, and its work lands nothing. */
  landers: readonly LanderAverage[];
  /**
   * Each place's hours from a landing to the first arrival carrying it
   * (AFK-3145), sorted, keyed by `arrivalKey`: what a Do resting on a wait
   * for an install or a delivery it recorded is cleared by. None where not
   * said.
   */
  arrivals?: Readonly<Record<string, readonly number[]>>;
  /**
   * Each event a todo's proof can wait for (AFK-3166), as the record has it
   * over the 14 days: its last occurrence, the median gap between
   * occurrences (null with fewer than two), and the median slip of an
   * occurrence past when it was due (0 where none was due). None where not
   * said.
   */
  events?: Readonly<Record<string, RecordedEvent>>;
  /** What a todo done costs, both classes together, its Dos and its filer's answers: the lander's limit reads it. */
  usdPerTodo: number;
  /**
   * Last week's real rate, dollars a day (decision 34): what the todos
   * closed done in the 7 days to `at` cost, their Dos and their filers'
   * answers, as the classes' costs are measured. The pace until P7 makes
   * it settable (AFK-1184); 0 for a product that closed nothing.
   */
  lastWeekUsdPerDay: number;
}

/** One event's record (AFK-3166): see `Averages.events`. */
export interface RecordedEvent {
  lastAt: string;
  gapHours: number | null;
  slipHours: number;
}

/** One repo's lander as the schedule takes it (AFK-2471), from `landersOf` in `line-speed.ts`, in hours. */
export interface LanderAverage {
  repo: string;
  /** Landings a todo makes there, the mean. */
  perTodo: number;
  /** A landing's time, over the repo's last 100. */
  landingHours: number;
  /** The restart after one, the median. */
  restartHours: number;
}
