/**
 * How long a session's page keeps a person waiting in their own browser
 * (AFK-14906), the reading the Quality register's Q1 and Q2 figures are read
 * against: the time from opening a session to its newest rows drawn, and each
 * key in the message box from input to next paint. Pure, so the browser's
 * recorder (`usePageWaits`), the route that takes a report in and the store
 * share the same rules.
 *
 * **A report carries the measures and nothing of the person.** The browser's
 * engine, the viewport class and, for each measure, the transcript's band of
 * rows: no user, no session, no words.
 */

/** What is timed: an opening of a session, or a key in its message box. */
export const PAGE_WAIT_MEASURES = ["open", "key"] as const;
export type PageWaitMeasure = (typeof PAGE_WAIT_MEASURES)[number];

/** The browser engines afk tells apart, as Q2 is read for Safari's apart from Chrome's. */
export const PAGE_WAIT_ENGINES = ["webkit", "blink", "gecko"] as const;
export type PageWaitEngine = (typeof PAGE_WAIT_ENGINES)[number];

/** The transcript's size, in rows drawn: Q3 holds the figures at the largest. */
export const PAGE_WAIT_BANDS = ["under-500", "500-2000", "over-2000"] as const;
export type PageWaitBand = (typeof PAGE_WAIT_BANDS)[number];

/** The viewport class, as `viewportClass` in `usage.ts` reads it. */
export type PageWaitViewport = "phone" | "desktop";

/** At most one report leaves a page this often while a person types (AFK-14906). */
export const PAGE_WAIT_PACE_MS = 10_000;

/**
 * The most values one report carries. A fast typist makes about 15 keys a
 * second, so 150 in a paced report; 500 leaves room for a held key's repeats
 * and an opening, and keeps a report's rows few for one write.
 */
export const PAGE_WAIT_VALUES_MAX = 500;

/**
 * The longest wait a value may be. Past a minute nothing is still being
 * drawn: the page was hidden or its machine asleep, which no figure should
 * read as a slow page, so the browser drops it and the route refuses it.
 */
export const PAGE_WAIT_MS_MAX = 60_000;

/**
 * The largest body the route reads; past it, 413 before parsing. A report at
 * its most values, each a number of up to 9 characters and a comma, is about
 * 5 KB with its groups' names; 16 KB is that with room, as `/api/browser-errors`
 * caps its own.
 */
export const PAGE_WAIT_BODY_MAX = 16 * 1024;

/** One group of values a report carries: one measure in one band. */
export interface PageWaitGroup {
  measure: PageWaitMeasure;
  band: PageWaitBand;
  /** Each wait, in milliseconds. */
  ms: number[];
}

/** What the browser sends. */
export interface PageWaitReport {
  engine: PageWaitEngine;
  viewport: PageWaitViewport;
  waits: PageWaitGroup[];
}

/** The band a transcript of `rows` rows falls in. */
export function bandOf(rows: number): PageWaitBand {
  if (rows < 500) return "under-500";
  if (rows <= 2000) return "500-2000";
  return "over-2000";
}

/**
 * The engine a user agent names, or null where it names none afk tells apart.
 * Every browser on iOS and iPadOS is WebKit, whatever brand it carries
 * (`CriOS`, `FxiOS`, `EdgiOS`); elsewhere Chrome and its kin are Blink, and
 * Firefox Gecko.
 */
export function engineOf(userAgent: string): PageWaitEngine | null {
  if (/\b(iPhone|iPad|iPod)\b/.test(userAgent)) return /AppleWebKit\//.test(userAgent) ? "webkit" : null;
  if (/\b(Chrome|Chromium|CriOS|Edg|OPR)\//.test(userAgent)) return "blink";
  if (/\bFirefox\//.test(userAgent) && /\bGecko\//.test(userAgent)) return "gecko";
  if (/AppleWebKit\//.test(userAgent)) return "webkit";
  return null;
}

/** Whether `v` is a wait a report may carry. */
export function isWait(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= PAGE_WAIT_MS_MAX;
}

const oneOf = <T extends string>(list: readonly T[], v: unknown): v is T => typeof v === "string" && (list as readonly string[]).includes(v);

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/** One group of a report, or what is wrong with it. */
function parseGroup(g: unknown): PageWaitGroup | { error: string } {
  if (!isRecord(g)) return { error: "each group is an object" };
  const { measure, band, ms } = g;
  if (!oneOf(PAGE_WAIT_MEASURES, measure)) return { error: `measure is one of ${PAGE_WAIT_MEASURES.join(", ")}` };
  if (!oneOf(PAGE_WAIT_BANDS, band)) return { error: `band is one of ${PAGE_WAIT_BANDS.join(", ")}` };
  const waits = parseWaits(ms);
  return "error" in waits ? waits : { measure, band, ms: waits };
}

/** A group's waits, or what is wrong with them. */
function parseWaits(ms: unknown): number[] | { error: string } {
  if (!Array.isArray(ms) || ms.length === 0) return { error: "ms is a list of waits" };
  if (!ms.every(isWait)) return { error: `each wait is a number of milliseconds from 0 to ${PAGE_WAIT_MS_MAX}` };
  return ms;
}

/** A report's groups, or what is wrong with one, held to {@link PAGE_WAIT_VALUES_MAX} waits across them. */
function parseGroups(waits: unknown): PageWaitGroup[] | { error: string } {
  if (!Array.isArray(waits) || waits.length === 0) return { error: "waits is a list of groups" };
  const groups: PageWaitGroup[] = [];
  for (const g of waits) {
    const group = parseGroup(g);
    if ("error" in group) return group;
    groups.push(group);
  }
  if (groups.reduce((n, g) => n + g.ms.length, 0) > PAGE_WAIT_VALUES_MAX) return { error: `a report carries at most ${PAGE_WAIT_VALUES_MAX} waits` };
  return groups;
}

/** A report read from a body, or what is wrong with it. */
export function parsePageWaitReport(body: unknown): { report: PageWaitReport } | { error: string } {
  if (!isRecord(body)) return { error: "a JSON body is required" };
  const { engine, viewport, waits } = body;
  if (!oneOf(PAGE_WAIT_ENGINES, engine)) return { error: `engine is one of ${PAGE_WAIT_ENGINES.join(", ")}` };
  if (viewport !== "phone" && viewport !== "desktop") return { error: "viewport is phone or desktop" };
  const groups = parseGroups(waits);
  if ("error" in groups) return groups;
  return { report: { engine, viewport, waits: groups } };
}
