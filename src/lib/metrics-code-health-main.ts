import type { MainHotspot, MainReading } from "./domain/code-health";
import type { CodeHealthHotspot, CodeHealthHotspots, CodeHealthMainWeek, CodeHealthWeek } from "./domain/metrics-code-health";

/**
 * Metrics' Code health figures at main (AFK-11279, the code-health plan's
 * C4), from the daily readings of each repo's main (AFK-11278): a week's
 * figure sums each repo's newest settled reading by the week's end, and its
 * hotspots are the five that reading ranks first. The sweep reads a main
 * again only once it has moved, so a reading from an earlier week stands
 * until a newer one settles (AFK-13691).
 */

type Read = Extract<MainReading, { state: "read" }>;

/** As many hotspots as a reading keeps (`HOTSPOTS`), and Metrics shows. */
const HOTSPOTS = 5;

const isRead = (r: MainReading): r is Read => r.state === "read";
const sum = <T>(rows: readonly T[], of: (r: T) => number) => rows.reduce((n, r) => n + of(r), 0);
const latest = (rows: readonly MainReading[]) => rows.reduce((a, r) => (r.startedAt > a.startedAt ? r : a));

/** Each repo's newest settled reading started before `to`, wherever it started, from `rows` oldest first. */
export function lastReadings(rows: readonly MainReading[], [, to]: readonly [number, number]): MainReading[] {
  const last = new Map<string, MainReading>();
  for (const r of rows) if (Date.parse(r.startedAt) < to) last.set(`${r.productId} ${r.repo}`, r);
  return [...last.values()];
}

/** A week's figure at main from its last readings: those that read, summed; null where none did. */
export function mainWeek(last: readonly MainReading[]): CodeHealthMainWeek | null {
  const read = last.filter(isRead);
  if (read.length === 0) return null;
  return {
    pastLimit: sum(read, (r) => r.counts.functionsPast),
    files: sum(read, (r) => r.counts.filesRead),
    functions: sum(read, (r) => r.counts.functionsRead),
    readOn: latest(read).startedAt,
    productIds: [...new Set(read.map((r) => r.productId))].sort(),
  };
}

/** The latest of a week's last readings that failed, with why. */
export function failedOf(last: readonly MainReading[]): CodeHealthWeek["failed"] {
  const failed = last.filter((r): r is Extract<MainReading, { state: "failed" }> => r.state === "failed");
  if (failed.length === 0) return null;
  const r = latest(failed) as Extract<MainReading, { state: "failed" }>;
  return { on: r.startedAt, why: r.why };
}

const score = (h: CodeHealthHotspot) => (h.functions + (typeof h.figures === "number" ? h.figures : h.figures.length)) * h.landings;

function hotspotOf(h: MainHotspot, repo: string | null): CodeHealthHotspot {
  return { repo, path: h.path, functions: h.functions, figures: h.figures ?? h.ownFigures, landings: h.landings };
}

/** Files with a finding across the readings, or null where one kept no count of them. */
function withFindingsOf(read: readonly Read[]): number | null {
  if (read.some((r) => r.counts.filesWithFindings === null)) return null;
  return sum(read, (r) => r.counts.filesWithFindings ?? 0);
}

/**
 * The shown week's hotspots at a product, from its repos' last readings
 * that read: each repo's ranked again together, as each reading ranks
 * its own, the repo leading each path where the product has several.
 */
export function mainHotspots(last: readonly MainReading[], severalRepos: boolean): CodeHealthHotspots {
  const read = last.filter(isRead);
  const rows = read.flatMap((r) => r.counts.hotspots.map((h) => hotspotOf(h, severalRepos ? r.repo : null)));
  rows.sort((a, b) => score(b) - score(a) || a.path.localeCompare(b.path));
  return {
    rows: rows.slice(0, HOTSPOTS),
    changed: sum(read, (r) => r.counts.changedWithFindings),
    withFindings: withFindingsOf(read),
    past: sum(read, (r) => r.counts.functionsPast + r.counts.filesPast),
  };
}
