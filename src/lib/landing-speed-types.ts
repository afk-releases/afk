import type { LandingFlag } from "./domain/delivery-chains";
import type { Product } from "./domain/products";
import type { MemoryRoom } from "./line-speed";

/**
 * Landing speed's readings and the words they are told in, declared below
 * `landing-speed.ts` so the wakes and lanes that word them take the types
 * without reaching above themselves (AFK-5216).
 */

/** A repo whose queue grew while its checks didn't (AFK-2434): the lane itself is full. */
export interface QueueRise {
  productId: string;
  repo: string;
  /** The queue's median this week and the week before. */
  nowMs: number;
  thenMs: number;
}

/** A check's runs in a window as a lost flag's words count them (AFK-3217): its own runs, those it lost, and those afk interrupted besides. */
export interface RunCount {
  runs: number;
  lost: number;
  interrupted: number;
  /** Of its own lost runs, those killed at the check's own memory limit (AFK-5465), and the limit the newest named, null where none did. */
  killed: number;
  killedLimit: string | null;
}

/** A lost flag's runs: this week's, and those of the window it is judged against, null against a target. */
export interface LostRuns {
  now: RunCount;
  than: RunCount | null;
}

/** What a tell carries about one product: its due flags, the queue in its flagged repos, and the place. */
export interface LandingTell {
  product: Pick<Product, "id" | "name">;
  /**
   * New flags, and flags told again (AFK-3287), each of those carrying the
   * tell before it (`toldBeforeAt`, `toldBeforeValue`) and its last 24 hours.
   */
  flags: TellFlag[];
  /** The lander's queue, median this week, in each repo named: shown and never judged. */
  queues: { repo: string; ms: number }[];
  /** `told`: afk's own manager hears the place finding; `elsewhere`: the place slowed and afk is told. */
  place: "told" | "elsewhere" | null;
  /**
   * Whether the product is afk's own, whose roles also read `landings` and
   * `check_runs` with query_history, where the hub names its connection
   * (AFK-10253). Any other product's role holds
   * query_history's scoped role, which reads neither, so every product's
   * words send its figures to `read_landing_speed` (AFK-2478).
   */
  platform: boolean;
  /** Each check a time flag names, with its slowest and fastest-rising test files (AFK-2361). */
  files: CheckFilesTold[];
  /** Its minutes per landing in each place this week, and the check dominating each (AFK-3327). */
  places: PlaceTold[];
  /** Each check a flag names, with its time before its command in each place this week (AFK-4131). */
  starts: CheckStartTold[];
  /**
   * Where the tech lead is told of a check's time with files named, the ask
   * to decide for each (AFK-3329), with the product's Test shape section
   * where its Verification standard has one; null otherwise.
   */
  decide: { section: { docId: string; heading: string } | null } | null;
}

/** One flagged check's test files, as its words name them: null lists where its runs timed no file this week. */
export interface CheckFilesTold {
  repo: string;
  check: string;
  /** Null where the check's passing runs timed no test file in the last 7 days: it writes no report the lander reads. */
  slowest: SlowFile[] | null;
  rising: RisingFile[];
  /**
   * Where it timed none, why main's .afk/checks.yaml would refuse it a
   * `report:` (AFK-5050), as `reportRefusal` says it; null where it may
   * declare one, or its declaration can't be read.
   */
  noReport: string | null;
  /**
   * Where it timed none, true where main's declaration reads and its command
   * runs no test runner (`runsTestRunner`, AFK-4943), such as a typecheck,
   * so it is timed whole and no `report:` would time its files.
   */
  timedWhole: boolean;
}

/** One place as a tell says it: this week's minutes per landing, and the check dominating it, where one does. */
export interface PlaceTold {
  place: string;
  landings: number;
  msPerLanding: number;
  dominant: { repo: string; check: string; share: number } | null;
}

/** One check a tell names, and its time before its command in each place it ran this week (AFK-4131). */
export interface CheckStartTold {
  repo: string;
  check: string;
  /**
   * Each place its runs ran: how many, how many recorded a time before the
   * command, and that time's median; null where none did, so unknown. And,
   * of those, how many recorded when their pod was made, and the median from
   * the run's start to then (AFK-5295), null where none did.
   */
  places: { place: string; runs: number; recorded: number; medianMs: number | null; toPodRecorded: number; toPodMs: number | null }[];
}

/**
 * A flag as a tell carries it: a re-told one with its last 24 hours, a new one
 * with none; and, where the tech lead's decision names a day, whether that
 * day has passed (AFK-3329). A memory flag carries its week's runs read and
 * unread and the landing of its peak (AFK-5645).
 */
export type TellFlag = LandingFlag & { lastDay: LastDay | null; backByPassed: boolean | null; runs?: LostRuns | null; memory?: MemoryRoom | null };

/** A flag's measure over the last 24 hours, and how many landings or runs it was read over. */
export interface LastDay {
  now: number;
  count: number;
}

export interface SlowFile {
  path: string;
  medianMs: number;
  runs: number;
}

export interface RisingFile extends SlowFile {
  /** Its median in the window it is compared with. */
  thanMs: number;
}
