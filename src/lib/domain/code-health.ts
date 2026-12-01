/**
 * A daily reading of a repo at main whole, as afk keeps it (AFK-11278, the
 * code-health plan's C3): what the reading counted, and the five files to
 * split first. Metrics' Code health section reads these (AFK-11279).
 */

/** A file at main to split first: its findings there, and its landings in the 28 days before the reading. */
export interface MainHotspot {
  path: string;
  /** Its functions past a limit. */
  functions: number;
  /** Its own figures past a limit, such as its average complexity. */
  ownFigures: number;
  /** Those figures in the reading's words (`figureWords`), on a reading kept since AFK-11279. */
  figures?: string[];
  /** Distinct `Afk-Todo` and `Afk-Session` pairs among main's commits that changed it, a commit with neither counting once. */
  landings: number;
}

/** What a reading that finished counted. */
export interface MainCounts {
  filesRead: number;
  filesUnread: number;
  functionsRead: number;
  functionsPast: number;
  /** Files past a limit of their own. */
  filesPast: number;
  /** Files with a finding that changed in the 28 days before the reading. */
  changedWithFindings: number;
  /** Files with a finding at all; null on a reading kept before it was counted (AFK-11279). */
  filesWithFindings: number | null;
  hotspots: MainHotspot[];
  /** The reading pod's memory peak, in bytes, where it said one. */
  peakBytes: number | null;
}

/** One reading of a repo at main: running, read with its counts, or failed with why. */
export type MainReading = {
  id: string;
  productId: string;
  repo: string;
  startedAt: string;
  endedAt: string | null;
  sha: string | null;
  /** Failed readings of the repo in a row, this one included; 0 on a reading that finished. */
  failures: number;
} & ({ state: "running" } | { state: "read"; counts: MainCounts } | { state: "failed"; why: string });

/**
 * When a product's three code-health records began (AFK-11279), each null
 * until it has: its first landed landing whose run counted new or changed
 * functions, its first recorded Verify ask, and its first settled reading
 * of main. Metrics reads a week before each as not recorded.
 */
export interface CodeHealthBegan {
  productId: string;
  counts: string | null;
  asks: string | null;
  readings: string | null;
}

/**
 * A landed landing's `code-health` run as Metrics counts it (AFK-11279):
 * its product, when the landing landed, and the run's counts by reading
 * name, or null where the reading didn't finish and kept none.
 */
export interface CodeHealthLanded {
  productId: string;
  at: string;
  counts: Record<string, number> | null;
}
