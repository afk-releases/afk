import { historySetUp } from "./history/pools";
import type { ClockSpec } from "./clock";
import type { LandingDecision, LandingFlag } from "./domain/delivery-chains";
import type { Product } from "./domain/products";
import {
  apartKindsIn,
  changedFilesIn,
  checksIn,
  landingFilesIn,
  landingsByRepoIn,
  slowestTenthShare,
  placesIn,
  testFilesIn,
  type ApartRunReads,
  type ChangedFileFigure,
  type ChangedFileReads,
  type CheckCell,
  type CheckFigure,
  type CheckFigures,
  type CheckFileFigure,
  type LandingFileReads,
  type LineSpeedReads,
  type MemoryRoom,
  type PlaceFigure,
  type PlaceReads,
  type RepoFileFigure,
  type RepoLandingFigure,
  type RepoLandingReads,
  type RunKinds,
  type ScheduledMemoryReads,
  type TestCount,
  type TestFileReads,
  type Window,
} from "./line-speed";
import { parseLandingTargets, type LandingTargets } from "./quality-targets";
import { afkOf } from "./route-timings";
import { findingTell, READINGS, registerOwner, tellOnce, type FindingTell } from "./findings";
import type { LandingFinding, LandingFlagKey } from "./store/landing-flags";
import { landingSpeedTask } from "./wakes";
import { CHECKS_PATH, parseChecks, reportRefusal, runsTestRunner, type Check } from "./checks";
import type { CheckFilesTold, CheckStartTold, LandingTell, LastDay, LostRuns, PlaceTold, QueueRise, RisingFile, RunCount, SlowFile, TellFlag } from "./landing-speed-types";
export type { LastDay, RisingFile, SlowFile } from "./landing-speed-types";
export type { CheckFilesTold, CheckStartTold, PlaceTold, TellFlag } from "./landing-speed-types";
export type { LandingTell, LostRuns, QueueRise, RunCount } from "./landing-speed-types";

/**
 * The landing-speed reading (AFK-2359, P1 of AFK-2285's plan): for every
 * product with a lander, hourly on the leader, each repo's land to landed,
 * each check's median passing run and each check's share of runs lost to the
 * line, as `line-speed` works them out, judged against the product's own past
 * and the targets its accepted Quality register signs. What it finds stands
 * in `landing_flags` for Overview's *Worth a look*, clears once its measure is
 * back within or no longer judged, and tells the product's tech lead (or its
 * ops manager, where the tech lead is off) as every finding is told
 * (`findings.ts`, AFK-2562): once, and again at most once a day while the
 * flag's last 24 hours are still past what it is judged against (AFK-3287).
 *
 * Where every product judged for check time slowed against the week before,
 * the lander's place slowed rather than any product: that is one finding, on
 * afk, told to afk's own manager, and every other product's words and row say
 * only that it slowed. A product slowed with the place only where more than
 * half of its checks judged against the week before rose a fifth (AFK-8647),
 * so one check's own growth among several that held is that check's flag
 * alone. The rule misses a place slowdown that raises half or fewer of a
 * product's checks, and each such check's own flag still tells it. The
 * place's finding carries afk's own count, its checks risen of those judged.
 * The words never carry another product's name, figures or count (Security
 * standard, *Classes of data*).
 *
 * Hourly, since the figures are a week's medians, which move over days.
 */
export const CHECK_MS = 60 * 60_000;

const DAY_MS = 24 * 3_600_000;

/** A median more than this share above its basis is slower. */
export const RISE = 0.2;
/** A lost share must also rise by this much (2 percentage points). */
export const LOST_POINTS = 0.02;
/** A window with fewer landings, or runs of a check, judges nothing. */
export const FLOOR = 10;
/**
 * A check's or a landing's median this week under this isn't judged against
 * its past: a rise in seconds is noise (AFK-3381), as a landing's median moves
 * a fifth with its mix of checks. A signed target still judges any median.
 */
export const MINUTE_MS = 60_000;

/**
 * The room a check's `memory:` leaves over its highest peak, as a share of
 * that peak (AFK-5645): a limit below 1.2 times the peak flags, as the
 * Verification standard's rule 1.2.8 sizes a limit.
 */
export const ROOM = 0.2;

/** Whether a check's or setup's highest peak leaves less than `ROOM` of itself under its limit: never where no run was read, or it ran under no limit. */
export const pastRoom = (m: MemoryRoom) => m.limitGiB !== null && m.peakGiB !== null && m.limitGiB < m.peakGiB * (1 + ROOM);

/** The memory room a memory flag names, from one window's figures: setup's under check `setup`. Null where the window has none. */
export function memoryOf(f: Pick<LandingFlag, "productId" | "repo" | "check">, checks: CheckFigures | null): MemoryRoom | null {
  if (!checks) return null;
  if (f.check === SETUP) return checks.setups.find((x) => x.productId === f.productId && x.repo === f.repo)?.memory ?? null;
  return checks.checks.find((x) => x.productId === f.productId && x.repo === f.repo && x.name === f.check)?.memory ?? null;
}

/** The check name a flag on setup's memory carries (AFK-5645). */
export const SETUP = "setup";

/** The windows it reads, in this order: the trailing 7 days, 8–14 days ago, and 22–28 days ago. */
export function windowsAt(now: Date): [Window, Window, Window] {
  const at = (days: number) => new Date(now.getTime() - days * DAY_MS);
  return [
    { from: at(7), to: now },
    { from: at(14), to: at(7) },
    { from: at(28), to: at(21) },
  ];
}

/** The last 24 hours, read beside the windows for whether a told flag is told again (AFK-3287). */
export function dayWindowAt(now: Date): Window {
  return { from: new Date(now.getTime() - DAY_MS), to: now };
}

const PAST = [
  { basis: "week_before" as const, i: 1 },
  { basis: "four_weeks" as const, i: 2 },
];

/** Whether `now` is more than a fifth above `than`. */
const risen = (now: number, than: number) => now > than * (1 + RISE);

/** The cells a check's or a repo's runs ran in (AFK-11427), by id: a run in no cell, or recorded before runs kept one, names none. */
const knownCells = (cells: readonly CheckCell[]) => new Set(cells.flatMap((c) => (c.id === null ? [] : [c.id])));

/**
 * Whether two windows' runs ran in the same cells (AFK-11427), so one is
 * judged against the other: a move between cells changes the machine under
 * a check, never its code. A window whose runs name no cell, as a Mac's or
 * one recorded before runs kept their cell, is judged as before.
 */
export function sameCells(a: readonly CheckCell[], b: readonly CheckCell[]): boolean {
  const x = knownCells(a);
  const y = knownCells(b);
  return x.size === 0 || y.size === 0 || (x.size === y.size && [...x].every((id) => y.has(id)));
}

/** A check's figures in an earlier window, where its runs there ran in the cells this week's did (AFK-11427): the move, not the check, would have slowed. */
function checkBefore(then: CheckFigures | null | undefined, c: CheckFigure): CheckFigure | undefined {
  const t = then?.checks.find((x) => x.productId === c.productId && x.repo === c.repo && x.name === c.name);
  return t && sameCells(c.cells, t.cells) ? t : undefined;
}

/** A repo's landings in window `i`, where its checks there ran in the cells this week's did (AFK-11427). */
function landingBefore(figures: Figures, i: number, l: RepoLandingFigure): RepoLandingFigure | undefined {
  const then = figures.landings[i]?.find((x) => x.productId === l.productId && x.repo === l.repo);
  const cells = (w: number) => repoCells(figures.checks[w], l.productId, l.repo);
  return then && sameCells(cells(0), cells(i)) ? then : undefined;
}

/** A repo's checks' cells in a window (AFK-11427), every check's runs together: what its landings and its queue are judged by. */
export function repoCells(checks: CheckFigures | null | undefined, productId: string, repo: string): CheckCell[] {
  return (checks?.checks ?? []).filter((c) => c.productId === productId && c.repo === repo).flatMap((c) => c.cells);
}

/**
 * A check's runs and lost runs as the product's own (AFK-3217): without the
 * runs afk lost itself (by restarting under them, as a cell's agent
 * restarted, or in the lander's own secrets scan: AFK-5386), which are afk's and no
 * product's to fix. A run killed at the check's own memory limit stays in
 * both (AFK-5465): the limit is the product's.
 */
export function ownRuns(c: { runs: number; lost: number; interrupted: number }): { runs: number; lost: number } {
  return { runs: c.runs - c.interrupted, lost: c.lost - c.interrupted };
}

/** A check's share of its own runs lost to the line: afk's interruptions are in neither count. */
const lostShare = (c: { runs: number; lost: number; interrupted: number }) => {
  const own = ownRuns(c);
  return own.runs === 0 ? 0 : own.lost / own.runs;
};

export interface Figures {
  /** Each window's landings by product and repo, null where unrecorded, in `windowsAt`'s order. */
  landings: (RepoLandingFigure[] | null)[];
  /** Each window's checks by product, repo and name. */
  checks: (CheckFigures | null)[];
}

export interface Judged {
  /** Every product's findings, the place's among them where it slowed. */
  findings: LandingFinding[];
  /** Whether every product judged for check time against the week before slowed, two or more of them, each with more than half its judged checks risen. */
  placeSlowed: boolean;
}

/**
 * What the figures raise, product by product: against the week before and
 * four weeks earlier, a median more than a fifth above (land to landed with
 * 10 landings in both windows, a check with 10 passing runs in both, and
 * either a median of a minute or more this week), and a lost share a fifth
 * above and 2 points up (10 runs in both), each over the product's own runs, none afk
 * interrupted (AFK-3217); against a signed target, this week's figure
 * over it, on the same floors. A check against its past, and a repo's land
 * to landed, only where both windows' runs ran in the same cells
 * (`sameCells`, AFK-11427): a client's move to another cell is no slowdown
 * of its products. `afkId` is where the place's finding is kept.
 */
export function judge(products: { id: string; targets: LandingTargets | null }[], figures: Figures, afkId: string | null): Judged {
  const findings: LandingFinding[] = [];
  const ids = new Set(products.map((p) => p.id));
  const targetsOf = new Map(products.map((p) => [p.id, p.targets]));
  const [landNow] = figures.landings;
  const [checkNow] = figures.checks;

  for (const l of landNow ?? []) {
    if (!ids.has(l.productId) || l.landed < FLOOR || l.landToLandedMs === null) continue;
    const key = { productId: l.productId, repo: l.repo, measure: "landing" as const, check: "" };
    for (const { basis, i } of PAST) {
      const then = landingBefore(figures, i, l);
      if (!then || then.landed < FLOOR || then.landToLandedMs === null) continue;
      if (l.landToLandedMs >= MINUTE_MS && risen(l.landToLandedMs, then.landToLandedMs)) findings.push({ ...key, basis, now: l.landToLandedMs, than: then.landToLandedMs });
    }
    const target = targetsOf.get(l.productId)?.landingMs;
    if (target != null && l.landToLandedMs > target) findings.push({ ...key, basis: "target", now: l.landToLandedMs, than: target });
  }

  // Each product's checks judged for time against the week before, and those of them that rose (AFK-8647).
  const judgedForTime = new Map<string, number>();
  const risenForTime = new Map<string, number>();
  const count = (m: Map<string, number>, id: string) => m.set(id, (m.get(id) ?? 0) + 1);
  for (const c of checkNow?.checks ?? []) {
    if (!ids.has(c.productId)) continue;
    const base = { productId: c.productId, repo: c.repo, check: c.name };
    const targets = targetsOf.get(c.productId);
    const timed = c.passed >= FLOOR && c.medianMs !== null;
    for (const { basis, i } of PAST) {
      const then = checkBefore(figures.checks[i], c);
      if (!then) continue;
      if (timed && c.medianMs! >= MINUTE_MS && then.passed >= FLOOR && then.medianMs !== null) {
        if (basis === "week_before") count(judgedForTime, c.productId);
        if (risen(c.medianMs!, then.medianMs)) {
          findings.push({ ...base, measure: "check", basis, now: c.medianMs!, than: then.medianMs });
          if (basis === "week_before") count(risenForTime, c.productId);
        }
      }
      if (ownRuns(c).runs >= FLOOR && ownRuns(then).runs >= FLOOR) {
        const now = lostShare(c);
        const than = lostShare(then);
        if (risen(now, than) && now - than >= LOST_POINTS) findings.push({ ...base, measure: "lost", basis, now, than });
      }
    }
    const timeTarget = targets?.checkMs[c.name];
    if (timed && timeTarget !== undefined && c.medianMs! > timeTarget) {
      findings.push({ ...base, measure: "check", basis: "target", now: c.medianMs!, than: timeTarget });
    }
    const lostTarget = targets?.lost[c.name];
    if (ownRuns(c).runs >= FLOOR && lostTarget !== undefined && lostShare(c) > lostTarget) {
      findings.push({ ...base, measure: "lost", basis: "target", now: lostShare(c), than: lostTarget });
    }
  }

  // Memory room (AFK-5645): each check's and setup's highest peak this week under the limit its newest run ran under, on no floor.
  const roomFor = (productId: string, repo: string, check: string, m: MemoryRoom | null) => {
    if (ids.has(productId) && m && pastRoom(m)) findings.push({ productId, repo, check, measure: "memory", basis: "limit", now: m.peakGiB!, than: m.limitGiB! });
  };
  for (const c of checkNow?.checks ?? []) roomFor(c.productId, c.repo, c.name, c.memory);
  for (const x of checkNow?.setups ?? []) roomFor(x.productId, x.repo, SETUP, x.memory);

  // A product slowed with the place only where most of its judged checks rose together: one check's own growth is that check's flag (AFK-8647).
  const placeSlowed = judgedForTime.size >= 2 && [...judgedForTime].every(([id, judged]) => (risenForTime.get(id) ?? 0) * 2 > judged);
  // The place's finding carries afk's own count, risen of judged, and never another product's.
  if (placeSlowed && afkId) findings.push({ productId: afkId, repo: "", measure: "place", check: "", basis: "week_before", now: risenForTime.get(afkId) ?? 0, than: judgedForTime.get(afkId) ?? 0 });
  return { findings, placeSlowed };
}

/**
 * The repos whose lander queue grew while their check times didn't, the
 * trigger for the architect's lane check (AFK-2434, P9 of AFK-2399's plan):
 * this week's median wait more than `RISE` above the week before's, with
 * `FLOOR` landings that landed in both, and no check of that repo slower
 * against the week before among `findings`. A slower check explains a
 * longer queue, so it is the tech lead's, not the lane's. Nor one whose
 * checks ran in other cells the week before (AFK-11427): a move changes the
 * train as well as the checks.
 */
export function queueRose(figures: Figures, findings: readonly LandingFinding[]): QueueRise[] {
  const [now] = figures.landings;
  const repoKey = (f: { productId: string; repo: string }) => `${f.productId}/${f.repo}`;
  const slower = new Set(findings.filter((f) => f.measure === "check" && f.basis === "week_before").map(repoKey));
  const out: QueueRise[] = [];
  for (const l of now ?? []) {
    if (l.landed < FLOOR || l.queueMs === null || slower.has(repoKey(l))) continue;
    // A move between cells changes the train as well as the checks (AFK-11427).
    const then = landingBefore(figures, 1, l);
    if (!then || then.landed < FLOOR || then.queueMs === null) continue;
    if (risen(l.queueMs, then.queueMs)) out.push({ productId: l.productId, repo: l.repo, nowMs: l.queueMs, thenMs: then.queueMs });
  }
  return out;
}

/**
 * A told flag's measure over the last 24 hours, where it still fails the
 * flag's own test against the same basis (AFK-3287): over its target, or
 * more than `RISE` above its basis figure, a lost share also 2 points up and
 * a landing's or a check's time against its past also a minute or more.
 * Null where it is back within, the day has fewer than `FLOOR` landings or
 * runs, or the flag is the place's, which has no figure of its own. A memory
 * flag's day is its highest peak under the flag's own limit, past the fifth
 * on any one run (AFK-5645).
 */
export function stillPast(f: Pick<LandingFlag, "productId" | "repo" | "measure" | "check" | "basis" | "than">, day: { landings: RepoLandingFigure[] | null; checks: CheckFigures | null }): LastDay | null {
  const past = f.basis !== "target";
  if (f.measure === "landing") {
    const l = day.landings?.find((x) => x.productId === f.productId && x.repo === f.repo);
    if (!l || l.landed < FLOOR || l.landToLandedMs === null) return null;
    const fails = past ? l.landToLandedMs >= MINUTE_MS && risen(l.landToLandedMs, f.than) : l.landToLandedMs > f.than;
    return fails ? { now: l.landToLandedMs, count: l.landed } : null;
  }
  if (f.measure === "place") return null;
  if (f.measure === "memory") {
    const m = memoryOf(f, day.checks);
    return m && m.limitGiB === f.than && pastRoom(m) ? { now: m.peakGiB!, count: m.runs } : null;
  }
  const c = day.checks?.checks.find((x) => x.productId === f.productId && x.repo === f.repo && x.name === f.check);
  if (!c) return null;
  if (f.measure === "check") {
    if (c.passed < FLOOR || c.medianMs === null) return null;
    const fails = past ? c.medianMs >= MINUTE_MS && risen(c.medianMs, f.than) : c.medianMs > f.than;
    return fails ? { now: c.medianMs, count: c.passed } : null;
  }
  const own = ownRuns(c);
  if (own.runs < FLOOR) return null;
  const now = lostShare(c);
  const fails = past ? risen(now, f.than) && now - f.than >= LOST_POINTS : now > f.than;
  return fails ? { now, count: own.runs } : null;
}

/** What names a flag, as one string. */
export const flagKey = (f: LandingFlagKey) => [f.productId, f.repo, f.measure, f.check, f.basis].join("\u0000");

/** How far over its basis a flag is, to rank a product's flags: the place ranks last, and a memory flag by the room it lacks (AFK-5645). */
export function overBy(f: Pick<LandingFlag, "measure" | "now" | "than">): number {
  if (f.measure === "place") return 0;
  if (f.measure === "lost") return f.now - f.than;
  if (f.measure === "memory") return f.than > 0 ? (f.now * (1 + ROOM)) / f.than - 1 : 0;
  return f.than > 0 ? f.now / f.than - 1 : 0;
}

/* ---- each test file's time (AFK-2361, P3 of AFK-2285's plan) ---- */

/** How many files each list names. */
export const TOP_TEST_FILES = 10;
/** A file under this at the median this week isn't named as rising: a rise in milliseconds is noise. */
export const FILE_FLOOR_MS = 1_000;
/** Test file times older than this are deleted: past every window the reading compares. */
export const FILE_TIMES_KEEP_MS = 35 * DAY_MS;

/** A check's slowest test files in a window, by median, the slowest first: a gone file left out (AFK-3897). */
export function slowestFiles(f: CheckFileFigure): SlowFile[] {
  return f.files
    .filter((x) => !x.gone)
    .sort((a, b) => b.medianMs - a.medianMs || a.path.localeCompare(b.path))
    .slice(0, TOP_TEST_FILES)
    .map((x) => ({ path: x.path, medianMs: x.medianMs, runs: x.runs }));
}

/**
 * A check's test files whose median rose most against an earlier window: a
 * file with 10 passing runs in both, a second or more at the median now, and
 * more than a fifth above its median then, the largest rise in milliseconds
 * first. None where the windows time files differently (AFK-3897): whole
 * files against spans would read every heavy `beforeAll` as a rise. A gone
 * file is never one.
 */
export function risingFiles(now: CheckFileFigure, before: CheckFileFigure): RisingFile[] {
  if (now.whole !== before.whole) return [];
  const then = new Map(before.files.map((x) => [x.path, x]));
  const out: RisingFile[] = [];
  for (const x of now.files) {
    const t = then.get(x.path);
    if (!t || x.gone || x.runs < FLOOR || t.runs < FLOOR || x.medianMs < FILE_FLOOR_MS || !risen(x.medianMs, t.medianMs)) continue;
    out.push({ path: x.path, medianMs: x.medianMs, runs: x.runs, thanMs: t.medianMs });
  }
  return out.sort((a, b) => b.medianMs - b.thanMs - (a.medianMs - a.thanMs) || a.path.localeCompare(b.path)).slice(0, TOP_TEST_FILES);
}

const fileKey = (f: { productId: string; repo: string; check: string }) => [f.productId, f.repo, f.check].join("\u0000");

/** The test files of each check a time flag names, from this week's and the week before's figures. */
export function filesOfFlags(productId: string, flags: readonly LandingFlag[], now: CheckFileFigure[] | null, before: CheckFileFigure[] | null): CheckFilesTold[] {
  const nowOf = new Map((now ?? []).map((f) => [fileKey(f), f]));
  const beforeOf = new Map((before ?? []).map((f) => [fileKey(f), f]));
  const out: CheckFilesTold[] = [];
  const seen = new Set<string>();
  for (const f of flags) {
    if (f.measure !== "check" || f.productId !== productId) continue;
    const key = fileKey(f);
    if (seen.has(key)) continue;
    seen.add(key);
    const n = nowOf.get(key);
    const b = beforeOf.get(key);
    out.push({ repo: f.repo, check: f.check, slowest: n ? slowestFiles(n) : null, rising: n && b ? risingFiles(n, b) : [], noReport: null, timedWhole: false });
  }
  return out;
}

/* ---- each place's minutes (AFK-3327, P3 of AFK-3284's plan) ---- */

/** A check holding more than this share of its place's minutes dominates it. */
export const DOMINATES = 0.5;

/**
 * The check that dominates a place in a window, where one does: more than
 * half of the place's minutes, over at least `FLOOR` landings. A check alone
 * in its place, as a Mac check often is, dominates it.
 */
export function dominantOf(p: PlaceFigure): PlaceFigure["checks"][number] | null {
  const top = p.checks[0];
  return p.landings >= FLOOR && top && top.share > DOMINATES ? top : null;
}

/** A product's places this week as its tell says them, the most minutes first: none under the floor. */
export function placesTold(productId: string, now: PlaceFigure[] | null): PlaceTold[] {
  return (now ?? [])
    .filter((p) => p.productId === productId && p.landings >= FLOOR)
    .map((p) => {
      const d = dominantOf(p);
      return { place: p.place, landings: p.landings, msPerLanding: p.msPerLanding, dominant: d ? { repo: d.repo, check: d.check, share: d.share } : null };
    });
}

/**
 * The time before the command of each check a flag names (AFK-4131), a
 * check's time or its lost runs, and its time from its run's start to its
 * pod's creation (AFK-5295), from this week's places: every product with a
 * lander, from whatever its places recorded.
 */
export function startsOfFlags(productId: string, flags: readonly LandingFlag[], now: PlaceFigure[] | null): CheckStartTold[] {
  const out: CheckStartTold[] = [];
  const seen = new Set<string>();
  for (const f of flags) {
    if ((f.measure !== "check" && f.measure !== "lost") || f.productId !== productId) continue;
    const key = fileKey(f);
    if (seen.has(key)) continue;
    seen.add(key);
    const places = (now ?? [])
      .filter((p) => p.productId === productId)
      .flatMap((p) =>
        p.checks
          .filter((c) => c.repo === f.repo && c.check === f.check)
          .map((c) => ({ place: p.place, runs: c.runs, recorded: c.beforeCommand?.runs ?? 0, medianMs: c.beforeCommand?.medianMs ?? null, toPodRecorded: c.toPod?.runs ?? 0, toPodMs: c.toPod?.medianMs ?? null })),
      );
    out.push({ repo: f.repo, check: f.check, places });
  }
  return out;
}

/** The runs behind a lost flag, from the windows' figures in `windowsAt`'s order; null for any other flag, or a check with no figure this week. */
export function lostRunsOf(f: Pick<LandingFlag, "productId" | "repo" | "measure" | "check" | "basis">, checks: readonly (CheckFigures | null)[]): LostRuns | null {
  if (f.measure !== "lost") return null;
  const count = (i: number): RunCount | null => {
    const c = checks[i]?.checks.find((x) => x.productId === f.productId && x.repo === f.repo && x.name === f.check);
    return c ? { ...ownRuns(c), interrupted: c.interrupted, killed: c.killed, killedLimit: c.killedLimit } : null;
  };
  const now = count(0);
  if (!now) return null;
  const i = PAST.find((p) => p.basis === f.basis)?.i;
  return { now, than: i === undefined ? null : count(i) };
}

/** Whether a decision's day has passed at `now`: the day is over, in UTC. */
export const backByPassed = (backBy: string | null | undefined, now: Date): boolean | null =>
  backBy ? backBy < now.toISOString().slice(0, 10) : null;

export interface LandingSpeedWorld {
  /** The active products with a repo that lands through the lander. */
  products: () => Promise<Product[]>;
  /** `scheduledMemoryWindows` reads scheduled runs' memory (AFK-9587): this hourly check is its only caller. */
  reads: RepoLandingReads & Pick<LineSpeedReads, "checkRunWindows"> & ScheduledMemoryReads & TestFileReads & PlaceReads;
  /** Each product's accepted Quality register's `targets:` line. */
  targetsLines: (productIds: readonly string[]) => Promise<Map<string, string>>;
  openLandingFlags: () => Promise<LandingFlag[]>;
  noteLandingFlags: (found: readonly LandingFinding[], at: string) => Promise<void>;
  clearLandingFlags: (keys: readonly LandingFlagKey[], at: string) => Promise<void>;
  /** Stamp these flags told to `role` at `at`, where standing and never told, or told at or before `again`: those claimed. */
  claimLandingFlags: (keys: readonly LandingFlagKey[], role: string, at: string, again?: string) => Promise<LandingFlag[]>;
  /** Put back the tell before that claim, or none: the words never arrived. */
  unclaimLandingFlags: (keys: readonly LandingFlagKey[], role: string, at: string) => Promise<void>;
  pruneLandingFlags: (beforeIso: string) => Promise<void>;
  /** Delete the test file times recorded before this (AFK-2361). */
  pruneTestFileTimes: (beforeIso: string) => Promise<void>;
  /** Words to a product's role through the one door, as every told-once reading's (`FindingTell`). */
  tell: FindingTell;
  /** The product's Test shape section, where its Verification standard has one (AFK-3329). */
  testShapeSection: (productId: string) => Promise<{ docId: string; heading: string } | null>;
  /** The check as main's .afk/checks.yaml in the product's repo declares it, or null where it declares none or doesn't parse (AFK-5050). */
  declaredCheck: (product: Product, repo: string, check: string) => Promise<Pick<Check, "on" | "where" | "mac" | "run" | "report"> | null>;
  /** Hands each repo whose queue grew while its checks didn't to the architect's lane check (AFK-2434). */
  laneFull: (rises: readonly QueueRise[], now: Date) => Promise<void>;
}

/** Flags cleared this long ago are gone: past their hold, so one back is new either way. */
export const KEEP_MS = 30 * DAY_MS;

export async function checkLandingSpeed(world: LandingSpeedWorld, now: Date): Promise<{ flags: number; told: number; placeSlowed: boolean; laneFull: number }> {
  const at = now.toISOString();
  const products = (await world.products()).filter((p) => p.status === "active" && p.repos.some((r) => r.lander));
  const ids = products.map((p) => p.id);
  const windows = windowsAt(now);
  // The last day rides in the same two statements as the weeks.
  const read = [...windows, dayWindowAt(now)];
  const [landings, checks, lines] = ids.length
    ? await Promise.all([
        landingsByRepoIn(world.reads, read, { productIds: ids }),
        // Memory room is read in the trailing week and the last day alone (AFK-5645), scheduled runs' beside landings' (AFK-9587).
        checksIn(world.reads, read, { productIds: ids }, { memory: [0, 3] }),
        world.targetsLines(ids),
      ])
    : [[], [], new Map<string, string>()];
  const afk = afkOf(products);
  const { findings, placeSlowed } = judge(
    products.map((p) => ({ id: p.id, targets: lines.has(p.id) ? parseLandingTargets(lines.get(p.id)!) : null })),
    { landings, checks },
    afk?.id ?? null,
  );

  const found = new Set(findings.map(flagKey));
  await world.clearLandingFlags((await world.openLandingFlags()).filter((f) => !found.has(flagKey(f))), at);
  await world.noteLandingFlags(findings, at);

  // The lane itself full: the architect reads it, apart from the flags (AFK-2434).
  const rises = queueRose({ landings, checks }, findings);
  if (rises.length) await world.laneFull(rises, now);

  await world.pruneLandingFlags(new Date(now.getTime() - KEEP_MS).toISOString());
  await world.pruneTestFileTimes(new Date(now.getTime() - FILE_TIMES_KEEP_MS).toISOString());

  // Told once per flag, a flag back within its hold keeping its stamp, and
  // again a day or more after its latest tell while its last day is still
  // past (AFK-3287): one tell carries a product's new and re-told together.
  const open = await world.openLandingFlags();
  const placeOpen = open.some((f) => f.measure === "place");
  const thisWeek = landings[0] ?? [];
  const day = { landings: landings[3] ?? null, checks: checks[3] ?? null };
  const again = new Date(now.getTime() - DAY_MS).toISOString();
  const lastDayOf = (f: LandingFlag) => (f.wokenAt !== null && Date.parse(f.wokenAt) <= Date.parse(again) ? stillPast(f, day) : null);
  let told = 0;
  for (const product of products) {
    const dueOf = (flags: LandingFlag[]) => flags.filter((f) => f.productId === product.id && (f.wokenAt === null || lastDayOf(f) !== null));
    if (dueOf(open).length === 0) continue;
    const role = registerOwner(READINGS.landing.owner, product.rolesOn);
    if (!role) continue;
    told += await tellOnce(world.tell, product.id, role, {
      reading: "landing",
      due: async () => dueOf(await world.openLandingFlags()),
      claim: (due, role, at) => world.claimLandingFlags(due, role, at, again),
      unclaim: world.unclaimLandingFlags,
      words: async (flags) => {
        // Only the tech lead decides, so only its words carry the decision (AFK-3329): a stand-in hears none.
        const decided = (f: LandingFlag) => (role === "tech_lead" ? f.decision : null);
        const due: TellFlag[] = flags.map((f) => ({ ...f, decision: decided(f), lastDay: f.toldBeforeAt !== null ? stillPast(f, day) : null, backByPassed: backByPassed(decided(f)?.backBy, now), runs: lostRunsOf(f, checks), memory: f.measure === "memory" ? memoryOf(f, checks[0] ?? null) : null }));
        const repos = new Set(flags.filter((f) => f.measure !== "place").map((f) => f.repo));
        const queues = thisWeek
          .filter((l) => l.productId === product.id && repos.has(l.repo) && l.queueMs !== null)
          .map((l) => ({ repo: l.repo, ms: l.queueMs! }));
        const place = flags.some((f) => f.measure === "place") ? "told" : placeOpen && product.id !== afk?.id ? "elsewhere" : null;
        // Read only for a tell that names a check's time, and only this product's: the read expands every run's files.
        const timed = flags.some((f) => f.measure === "check");
        const [filesNow, filesBefore] = timed ? await testFilesIn(world.reads, windows.slice(0, 2), { productIds: [product.id] }) : [null, null];
        // A check that timed no file is asked for a report only where main's declaration may take one (AFK-5050) and runs a test runner (AFK-4943).
        const files = await Promise.all(
          filesOfFlags(product.id, flags, filesNow, filesBefore).map(async (c) => {
            if (c.slowest !== null) return c;
            const declared = await world.declaredCheck(product, c.repo, c.check).catch(() => null);
            return { ...c, noReport: declared ? reportRefusal(declared) : null, timedWhole: declared ? !runsTestRunner(declared) : false };
          }),
        );
        // This week's places, this product's alone: read only for a tell.
        const [placesNow] = await placesIn(world.reads, windows.slice(0, 1), { productIds: [product.id] });
        // Only the tech lead holds decide_landing_flag, and only named files can be decided (AFK-3329).
        const decide = role === "tech_lead" && files.some((c) => c.slowest !== null) ? { section: await world.testShapeSection(product.id) } : null;
        const what: LandingTell = { product: { id: product.id, name: product.name }, flags: due, queues, place, platform: product.id === afk?.id && historySetUp("platform"), files, places: placesTold(product.id, placesNow), starts: startsOfFlags(product.id, flags, placesNow), decide };
        return {
          message: landingSpeedTask(what),
          event: { type: "landing_slower", payload: { flags: what.flags, place: what.place, label: READINGS.landing.label } },
        };
      },
    });
  }
  return { flags: open.length, told, placeSlowed, laneFull: rises.length };
}

async function platformWorld(): Promise<LandingSpeedWorld> {
  const db = { ...(await import("./store/bound/landing-flags")), ...(await import("./store/bound/landings")), ...(await import("./store/bound/line-speed")), ...(await import("./store/bound/products")) };
  const { roleWakes } = await import("./role-wakes");
  return {
    products: async () => await db.listProducts("active"),
    reads: { landingRepoWindows: db.landingRepoWindows, checkRunWindows: db.checkRunWindows, scheduledMemoryWindows: db.scheduledMemoryWindows, testFileWindows: db.testFileWindows, placeWindows: db.placeWindows },
    targetsLines: db.acceptedTargetsLines,
    openLandingFlags: db.openLandingFlags,
    noteLandingFlags: db.noteLandingFlags,
    clearLandingFlags: db.clearLandingFlags,
    claimLandingFlags: db.claimLandingFlags,
    unclaimLandingFlags: db.unclaimLandingFlags,
    pruneLandingFlags: db.pruneLandingFlags,
    pruneTestFileTimes: db.pruneTestFileTimes,
    testShapeSection: db.testShapeSection,
    tell: findingTell(roleWakes, "landing"),
    declaredCheck: async (product, repo, check) => await declaredCheckIn((await import("./git-remote")).bareRepoPath(product.slug, repo), check),
    laneFull: async (rises, now) => {
      const { checkLanes } = await import("./architect-lane");
      await checkLanes(rises, now);
    },
  };
}

/** The check as main's .afk/checks.yaml in this bare repo declares it, or null where it declares none, has no such file or doesn't parse (AFK-5050). */
export async function declaredCheckIn(bare: string, check: string): Promise<Check | null> {
  const [{ execFile }, { promisify }, { mainRefOf }] = await Promise.all([import("node:child_process"), import("node:util"), import("./main-ref")]);
  const main = await mainRefOf(bare);
  if (!main) return null;
  const text = await promisify(execFile)("git", ["show", `${main}:${CHECKS_PATH}`], { cwd: bare, timeout: 30_000 }).then(
    (r) => r.stdout,
    () => null,
  );
  try {
    return text === null ? null : (parseChecks(text).checks.find((c) => c.name === check) ?? null);
  } catch {
    return null;
  }
}

export const landingSpeedClock: ClockSpec = {
  name: "landing-speed reading",
  everyMs: CHECK_MS,
  tick: async (now) => await checkLandingSpeed(await platformWorld(), now),
};

/* ---- read_landing_speed (AFK-2478) ---- */

/** What `read_landing_speed` reads: five `line-speed` reads and one product's open flags. */
export type LandingSpeedReads = RepoLandingReads &
  ApartRunReads &
  LandingFileReads &
  TestFileReads &
  ChangedFileReads &
  PlaceReads &
  Pick<LineSpeedReads, "checkRunWindows"> & {
    openLandingFlagsOf: (productId: string) => Promise<{ flags: LandingFlag[]; placeSlowed: boolean }>;
  };

/** One window of one product's figures, as the tool hands them back. */
export interface LandingSpeedWindow {
  from: string;
  to: string;
  /** False for a window that ended before landings were recorded: it has no figures. */
  recorded: boolean;
  repos: {
    repo: string;
    landed: number;
    landToLanded: { medianMs: number; p90Ms: number | null } | null;
    queue: { medianMs: number; p90Ms: number | null } | null;
    /** The test files and other files its landings that landed changed (AFK-3328); null where none of its checks' reports was read, so nothing says which files are tests. */
    changed: Omit<ChangedFileFigure, "productId" | "repo"> | null;
  }[];
  checks: {
    repo: string;
    check: string;
    runs: number;
    passed: number;
    /** Every run lost, `interrupted` among them. */
    lost: number;
    /** Of those lost, the runs afk lost itself (AFK-3217, AFK-5386): afk's, never judged against the product. */
    interrupted: number;
    /** Of those lost, the product's own runs killed at the check's own memory limit (AFK-5465), and the limit the newest named, null where none did. */
    killed: number;
    killedLimit: string | null;
    medianMs: number | null;
    testFiles: number | null;
    /** Its tests against its time (AFK-3328), from its passing whole runs' reports; null where no report counted them. */
    tests: TestCount | null;
    /** Its runs by kind (AFK-11880): selected and whole landing runs, and runs with no landing, a release gate's and those handed a list, as `RunKinds` says. */
    kinds: RunKinds;
    /** How its files are timed (AFK-3897): `whole` files, hooks included, where its newest timed run's report marks them so, else `span`, as vitest's own json report spans a file's first test to its last; null where no run was timed. */
    fileTimes: "whole" | "span" | null;
    /** How many files the window timed that its newest passing run didn't (AFK-3897), left out of `slowestFiles`, `risingFiles`, `slowestTenth` and `allFiles`; null where no run was timed. */
    goneFiles: number | null;
    /** How much of its tests' time no file accounts for (AFK-3897), where its runner printed the sum; null otherwise. */
    untimed: CheckFigure["untimed"];
    /** The share of its files' time its slowest tenth of files take (AFK-3328), from their medians; null where no file was timed. */
    slowestTenth: { files: number; slowest: number; share: number } | null;
    /** Its ten slowest test files by median over the window's passing runs (AFK-2361); null where those runs timed no file, as a check whose report isn't declared or read. */
    slowestFiles: SlowFile[] | null;
    /** Its files whose median rose most against the next window in the list; null where either window timed none, or none follows. */
    risingFiles: RisingFile[] | null;
    /** The share of its workers' time spent loading modules (AFK-3337), where its runner printed it; null otherwise. */
    loading: CheckFigure["loading"];
    /** The cells its runs ran in (AFK-11427), by name, each with how many, the most first; `cell` null for runs in no cell or recorded before runs kept one. A check is judged only against a window whose runs ran in the same cells. */
    cells: { cell: string | null; runs: number }[];
    /** Its passing runs' pods' steps (AFK-11427), each a median in ms with how many runs carried it; null where none recorded them. */
    steps: CheckFigure["steps"];
    /** The pressure over its passing runs' commands (AFK-11427), as `CheckPressureFigures` says; null where none recorded steps. */
    pressure: CheckFigure["pressure"];
    /**
     * Every file it timed (AFK-3337), slowest first, up to `ALL_FILES_MAX`,
     * with how many were left out: in the first window alone, and only for a
     * check the call named in `files`. What a codebase pass weighs its suite
     * reach by.
     */
    allFiles?: { files: { path: string; medianMs: number }[]; leftOut: number } | null;
  }[];
  /** Per repo, the files most often in conflicts and shared by overlapping branches (AFK-2580), as `line-speed` counts them. */
  files: (Omit<RepoFileFigure, "productId">)[];
  /**
   * Its minutes per landing in each place (AFK-3327), `colima`, `cell` or
   * `mac`, the most first, each place's checks ranked within it, and the
   * check dominating it, where one holds more than half over the floor.
   */
  places: { place: string; landings: number; msPerLanding: number; checks: PlaceFigure["checks"]; dominant: { repo: string; check: string; share: number } | null }[];
}

export interface LandingSpeedRead {
  windows: LandingSpeedWindow[];
  /** The product's open landing-speed flags; afk's own carry the place's. */
  flags: {
    repo: string;
    measure: LandingFlag["measure"];
    check: string;
    basis: LandingFlag["basis"];
    now: number;
    than: number;
    since: string;
    toldRole: string | null;
    toldAt: string | null;
    /** The tech lead's decision on a check-time flag (AFK-3329): each file's action, its todo or reason, the day it will be back within, and when it was decided. */
    decision: (Pick<LandingDecision, "files" | "backBy" | "decidedAt"> & { backByPassed: boolean | null }) | null;
  }[];
  /** Whether the lander's place slowed: the conclusion only, which every product's row shows. */
  placeSlowed: boolean;
}

/** The most files `allFiles` lists for one check (AFK-3337): afk's suite times about 1,100. */
export const ALL_FILES_MAX = 3000;

/** A check's files for `allFiles`, a gone file left out (AFK-3897). */
function filesThere(f: CheckFileFigure): { files: { path: string; medianMs: number }[]; leftOut: number } {
  const there = f.files.filter((x) => !x.gone);
  return { files: there.slice(0, ALL_FILES_MAX).map((x) => ({ path: x.path, medianMs: x.medianMs })), leftOut: Math.max(0, there.length - ALL_FILES_MAX) };
}

const spreadOf = (median: number | null, p90: number | null) => (median === null ? null : { medianMs: median, p90Ms: p90 });

/**
 * One product's landing speed over the windows given (AFK-2478): each repo's
 * landings and each check's runs as `line-speed` works them out, and its open
 * flags, the files most often in its conflicts and overlaps (AFK-2580), and
 * each check's slowest and fastest-rising test files (AFK-2361), the
 * test-shape figures (AFK-3328): each check's tests against its time and its
 * slowest tenth's share, and each repo's test files changed against its
 * others, and its minutes per landing in each place (AFK-3327), and each
 * check's runs with no landing by kind (AFK-11880), in eight statements
 * whatever the windows, repos or checks. Every read is
 * scoped to the product, so no other product's figure or name is in it, and
 * no check run's output: lost runs and test files are matched in SQL. An
 * overlap names the other branch, which is the product's own: overlaps are
 * found among the repo's branches on afk's remote.
 */
export async function readLandingSpeed(reads: LandingSpeedReads, productId: string, windows: readonly Window[], at: Date = new Date(), allFilesOf: readonly string[] = []): Promise<LandingSpeedRead> {
  const scope = { productIds: [productId] };
  const [landings, checks, apart, files, testFiles, changed, places, open] = await Promise.all([
    landingsByRepoIn(reads, windows, scope),
    checksIn(reads, windows, scope, { loading: true, steps: true }),
    apartKindsIn(reads, windows, scope),
    landingFilesIn(reads, windows, scope),
    testFilesIn(reads, windows, scope),
    changedFilesIn(reads, windows, scope),
    placesIn(reads, windows, scope),
    reads.openLandingFlagsOf(productId),
  ]);
  const changedOf = (i: number, repo: string) => {
    const c = (changed[i] ?? []).find((x) => x.productId === productId && x.repo === repo);
    if (!c) return null;
    const { productId: _, repo: __, ...rest } = c;
    return rest;
  };
  const testFilesOf = (i: number) => new Map((testFiles[i] ?? []).filter((f) => f.productId === productId).map((f) => [fileKey(f), f]));
  const timedBy = windows.map((_, i) => testFilesOf(i));
  const iso = (d: Date | string) => new Date(d).toISOString();
  return {
    windows: windows.map((w, i) => ({
      from: iso(w.from),
      to: iso(w.to),
      recorded: landings[i] !== null,
      repos: (landings[i] ?? [])
        .filter((l) => l.productId === productId)
        .map((l) => ({
          repo: l.repo,
          landed: l.landed,
          landToLanded: spreadOf(l.landToLandedMs, l.landToLandedP90Ms),
          queue: spreadOf(l.queueMs, l.queueP90Ms),
          changed: changedOf(i, l.repo),
        })),
      checks: (checks[i]?.checks ?? [])
        .filter((c) => c.productId === productId)
        .map((c) => {
          const key = fileKey({ productId, repo: c.repo, check: c.name });
          const now = timedBy[i].get(key);
          const next = timedBy[i + 1]?.get(key);
          return {
            repo: c.repo,
            check: c.name,
            runs: c.runs,
            passed: c.passed,
            lost: c.lost,
            interrupted: c.interrupted,
            killed: c.killed,
            killedLimit: c.killedLimit,
            medianMs: c.medianMs,
            testFiles: c.testFiles,
            tests: c.tests,
            kinds: { ...c.kinds, release: null, listed: null, ...apart[i].get(key) },
            fileTimes: now ? (now.whole ? ("whole" as const) : ("span" as const)) : null,
            goneFiles: now ? now.files.filter((f) => f.gone).length : null,
            untimed: c.untimed,
            slowestTenth: now ? slowestTenthShare(now) : null,
            slowestFiles: now ? slowestFiles(now) : null,
            risingFiles: now && next ? risingFiles(now, next) : null,
            loading: c.loading,
            cells: c.cells.map((x) => ({ cell: x.name, runs: x.runs })),
            steps: c.steps,
            pressure: c.pressure,
            ...(i === 0 && allFilesOf.includes(c.name)
              ? { allFiles: now ? filesThere(now) : null }
              : {}),
          };
        }),
      files: (files[i] ?? []).filter((f) => f.productId === productId).map(({ productId: _, ...f }) => f),
      places: (places[i] ?? [])
        .filter((p) => p.productId === productId)
        .map((p) => {
          const d = dominantOf(p);
          return { place: p.place, landings: p.landings, msPerLanding: p.msPerLanding, checks: p.checks, dominant: d ? { repo: d.repo, check: d.check, share: d.share } : null };
        }),
    })),
    flags: open.flags
      .filter((f) => f.productId === productId)
      .map((f) => ({
        repo: f.repo,
        measure: f.measure,
        check: f.check,
        basis: f.basis,
        now: f.now,
        than: f.than,
        since: f.since,
        toldRole: f.wokenRole,
        toldAt: f.wokenAt,
        decision: f.decision ? { files: f.decision.files, backBy: f.decision.backBy, decidedAt: f.decision.decidedAt, backByPassed: backByPassed(f.decision.backBy, at) } : null,
      })),
    placeSlowed: open.placeSlowed,
  };
}
