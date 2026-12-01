/**
 * Metrics' *Code health* section (AFK-11279, the code-health plan's C4): how
 * much of the code that landed kept to the Code health limits, by week, as
 * `metrics-code-health.ts` works it out and the page draws it.
 */

/** A week's landed functions, summed from its landed landings' `code-health` runs. */
export interface CodeHealthLandedWeek {
  /** Functions new or changed. */
  newOrChanged: number;
  /** Of those, the functions the reading found past a limit, explained or not. */
  missed: number;
  /** Of the missed, those a commit body explains: set aside with a reason. */
  explained: number;
  /** Landings whose reading didn't finish, which count as clean nowhere. */
  noReading: number;
  /** Changed files the reading doesn't read. */
  filesUnread: number;
  /** The share landed without a smell, as `cleanShare` decides it; null where no new or changed function landed. */
  share: number | null;
}

/** A week's figure at main: each repo's last reading in the week that read, summed. */
export interface CodeHealthMainWeek {
  /** Functions past a limit. */
  pastLimit: number;
  files: number;
  functions: number;
  /** When the latest reading summed started. */
  readOn: string;
  /** The products read, sorted, whose set the change line compares with last week's. */
  productIds: string[];
}

/** One of the six weeks. */
export interface CodeHealthWeek {
  monday: string;
  current: boolean;
  /** Null before the count of new or changed functions began. */
  landed: CodeHealthLandedWeek | null;
  /** Asks for a Verify, and those refused for code health; null before the record began, or where no product in scope has adopted Code health. */
  asks: { all: number; refused: number } | null;
  /** Null where no repo's reading of main read in the week. */
  main: CodeHealthMainWeek | null;
  /** The week's last reading that failed, where a repo's last reading in the week failed. */
  failed: { on: string; why: string } | null;
}

/** A file at main to split first, from the shown week's last readings. */
export interface CodeHealthHotspot {
  /** The repo, where the product has several. */
  repo: string | null;
  path: string;
  functions: number;
  /** The file's own figures past a limit, in the reading's words, or how many where the reading kept no words. */
  figures: string[] | number;
  landings: number;
}

/** Hotspots at main, at product scope. */
export interface CodeHealthHotspots {
  rows: CodeHealthHotspot[];
  /** Files with a finding that changed in the four weeks. */
  changed: number;
  /** Files with a finding at all; null where a reading summed didn't count them. */
  withFindings: number | null;
  /** Functions and files past a limit at main: none, and the list says no file is. */
  past: number;
}

/** One product's row at a client or at All, for the shown week. */
export interface CodeHealthProductRow {
  productId: string;
  name: string;
  client: string;
  adopted: boolean;
  target: number | null;
  newOrChanged: number;
  missed: number;
  explained: number;
  /** The share landed without a smell, as `cleanShare` decides it; null where nothing new or changed landed. */
  share: number | null;
  /** Null where the product hasn't adopted Code health. */
  refused: number | null;
  /** Null where its main wasn't read this week. */
  pastLimit: number | null;
}

/** The section. */
export interface CodeHealthMetrics {
  weeks: CodeHealthWeek[];
  /** When each record began in scope, the earliest product's; null where it hasn't. */
  began: { counts: string | null; asks: string | null; readings: string | null };
  /** The product's target, at product scope, where its accepted Quality register has a Code health row. */
  target: number | null;
  /** Products in scope that have adopted Code health. */
  adopted: number;
  /** Products in scope whose readings of main had begun by the shown week's end. */
  expected: number;
  /** Of those, the names of the ones not read in the shown week. */
  unread: string[];
  /** At product scope. */
  hotspots: CodeHealthHotspots | null;
  /** At a client or at All. */
  byProduct: CodeHealthProductRow[];
}
