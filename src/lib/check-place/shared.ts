import type { TrainSeat } from "../train-room";
import type { ImagePull } from "../landing-checks";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync } from "node:fs";
import { lstat } from "node:fs/promises";
import path from "node:path";
import { adoptCheckRun, checkRunOutput, finishCheckRun, markCheckSelection, recordCheckReadings, startCheckRun } from "../store/bound/landings";
import { selectionOf } from "../domain/check-selection";
import { readingsKept, type ReadingsBack } from "../check-readings";
import type { CheckRun, CheckRunPlace } from "../domain/chrome-status";
import type { Product, ProductRepo } from "../domain/products";
import type { CheckRunKind, CheckRunState } from "../domain/check-runs";
import { checkLabel, envName, shardsOf, type Check, type CheckShard, type ChecksFile, type LaneStop, type NeedsReading } from "../checks";
import { bareRepoPath, prepareBare } from "../git-remote";
import { LANDER_ROOT, repoDirName } from "../repo-path";
import { run } from "../run-command";
import { shellEnv } from "../shell-env";
import { failedOrLost } from "../check-column";
import { COMPOSED_CLIP, COMPOSED_RESULT, COMPOSED_STILL, readPlainFile, recordingResultOf, RESULT_MAX_BYTES, stillResultOf, type RecordingResult, type StillResult, type SurfaceLabels } from "../journey-blob";
import { COMPOSED_RUN, READ_RUN_MAX_BYTES, readRunOf, type ReadRun } from "../record-read";
import { imageKind, STILL_MAX } from "../still-blob";
import { log } from "../log";

/**
 * What every place a check runs shares (AFK-1101): what a check is run
 * with, what it comes back as, how a run is recorded, the network retry and
 * how much output is kept. Written once, so a cell's pods and the Mac
 * service's jobs can't drift on any of it.
 */

/** How much of a check's output is kept: as much as any run's (`output-tail.ts`, AFK-8998). */
import { OUTPUT_TAIL, tail } from "../output-tail";
export { OUTPUT_TAIL, tail };

/** A checkout of one repo at one commit, and why its checks run. */
export interface CheckContext {
  product: Product;
  repo: ProductRepo;
  clone: string;
  /** The branch of `clone` the candidate is checked out on: `afk-landing` where absent (AFK-2437). */
  branch?: string;
  bare: string;
  sha: string;
  /** Main's head as the checks file was read from it: a check's own image is built from its tree (AFK-910). */
  mainSha: string;
  landingId: string | null;
  sessionId: string | null;
  /** Why it runs: a landing, the repo's schedule, or a chain's `check` gate at a release's commit (AFK-11878). */
  trigger: "land" | "schedule" | "release";
  shell: Record<string, string>;
  /**
   * A tree to check other than the candidate's, such as a landing's
   * additions (AFK-1146): its object in `clone`, which a cell is offered, and
   * its files at `dir`. Its runs are recorded at `sha`.
   */
  tree?: { sha: string; dir: string };
  /**
   * The paths its landing changes (AFK-3257): `pathsOf(change)` for the
   * change `checksToRun` read, both sides of a rename, against the base its
   * candidate was rebased onto, so in a train its own paths alone. Absent
   * where no landing is behind the run (a scheduled check, a scan, a record
   * run), which hands its checks an empty list.
   */
  changed?: string[];
  /** Told why the checks wait for room, while they do, and null once they're admitted (AFK-955). */
  onWait?: (line: string | null) => unknown;
  /** A landing's place on its repo's train (AFK-4435), which its checks in a cell make their pods by and say their room to. */
  train?: TrainSeat;
  /**
   * How its train moved across afk's restart (AFK-8733), in `checkedAgainLine`'s
   * words, where the base its rerun is checked on carries other landings
   * than its last life's did: what a run its cell won't join, for another
   * tree, names as the cause.
   */
  trainMoved?: string;
  /**
   * The stop a landing's two runs of checks share (AFK-9937), its floor's and
   * its branch's: the first to fail on its code stops the other's checks too.
   */
  stops?: AbortController;
  /**
   * A Verify ask's own run, before its round (AFK-14079): its pods wait for
   * room beside the Do that asked, never evicting it (`CheckArgs.evictsNoDo`),
   * and `stops` ends them where the ask stops waiting.
   */
  evictsNoDo?: true;
  /**
   * A run of the base's floor (AFK-9937): checks the branch dropped, run as
   * the base declares them. Nothing they keep is staged for the landing, so
   * nothing is published once it lands.
   */
  floor?: true;
  /**
   * Each image pull a held landing's branch declares that its base's file
   * makes nowhere (AFK-10003, `landingGroups`): a pull of one that fails is
   * the change's, never the line's. Absent where the lander runs the base's file.
   */
  branchImages?: ImagePull[];
  /**
   * The name a run with no landing stages what its setup made under
   * (AFK-14021): a staging hub's run of afk's own setup, which publishes it
   * itself so a later pod links from its image. Absent on every other run.
   */
  keepAs?: string;
}

export interface CheckOutcome {
  name: string;
  /** Which of its check's shards it is (AFK-4129), where the place ran the check as shards. */
  shard?: CheckShard | null;
  state: Exclude<CheckRunState, "running">;
  output: string;
  /** Its command's own exit code, where the place read one (AFK-2586): what tells gitleaks' finding from its stopping. */
  exitCode?: number;
  /**
   * Where it was killed at its memory limit (AFK-2586), or the line ended
   * its pod so twice (AFK-4200): the words of that kill, naming the limit.
   * A run again meets the same limit.
   */
  killed?: string;
  /** The network error it failed on, where it failed on the network rather than on the code (AFK-911). */
  network?: string;
  /** Where it never ran, for want of room in its cell's checks namespace within its bound (AFK-4041). */
  room?: true;
  /**
   * A run a server that restarted left in its cell, which its cell couldn't
   * join (AFK-4042): its row ends `interrupted`, saying why, and the check
   * runs again on a new row, so no landing ever reads this outcome.
   */
  adoptLost?: true;
  /**
   * Where the line ended its pod rather than its check ending it (AFK-4200):
   * evicted, preempted, lost with its node, deleted, killed at its memory
   * limit, or lost with its cell's agent. Its row ends `interrupted`, saying
   * why, and the landing runs the check again once on a new row; `oom` says
   * the end was a kill at its limit, which a second time fails as `failed`;
   * `network`, the line of a tree fetch that failed on the network (AFK-5846),
   * which a second time ends the landing as the network's; `last`, an end
   * that isn't run again, as a pod the cell's own webhook left unanswered
   * past its bound (AFK-8597).
   */
  lineLost?: { why: string; oom: boolean; network?: string; last?: boolean };
  /**
   * Where it passed and handed files back (AFK-2564): the directory on this
   * machine they are in, `hand-back.ts`'s layout, which the lander reads and
   * then removes. Only a place that takes files back sets it.
   */
  handedBack?: string;
  /**
   * What became of its declared test report (AFK-3086), where it declares
   * one and the place reads it: the report's text, or why there is none.
   * Never set on a check that was stopped.
   */
  report?: { text: string } | { missing: string };
  /**
   * What became of its declared readings file (AFK-10240), where it declares
   * one and its pod's carry came back: the file's text, or why there is none.
   * Its row keeps them once it ends (`recorded`), and nothing else reads them.
   */
  readings?: ReadingsBack;
  /**
   * A finished code-health reading's findings that no commit message on its
   * branch explains (AFK-10366): each kind's count and the findings' lines,
   * which a Verify ask refuses on where the product adopted Code health.
   */
  unexplained?: { functions: number; files: number; duplicates: number; lines: string[] };
  /** Its row in `check_runs`, where it was recorded there: what its test file times are kept against (AFK-2361). */
  runId?: string;
  /** Where it wasn't run, since a landed run published its key (AFK-4128): that run's commit. */
  reusedFrom?: string;
}

/** What a takeover's rerun asked for of the runs its last life ended (AFK-5485). */
export interface KeptEnds {
  /** Whether a run asked for ended failing, as its row says: the rerun waits for the answers before the landings behind take its candidate. */
  failures: boolean;
  /** The runs kept, each as its check ended, once every answer has come or passed its bound. */
  settled: Promise<CheckOutcome[]>;
}

/** A scanner run the way a check is: one command in one image, with a cache volume of its own. */
export interface ScanSpec {
  name: string;
  image: string;
  command: string;
  timeoutMs: number;
  memoryBytes: number;
  /** The volume mounted at `/cache`: one for every scan, so a scanner's database is held once. A repo's own where none is named. */
  cache?: string;
  /** What its pod's environment holds besides, such as a scan of the cell's Zot's mark that it reads there itself (AFK-6259). */
  env?: Record<string, string>;
}

/** What a scan read, and the commit of main it read. */
export interface ScanOutcome {
  sha: string | null;
  state: CheckOutcome["state"];
  output: string;
  /** Its command's exit code and its kill at its limit, as a check's outcome carries them (AFK-2586). */
  exitCode?: number;
  killed?: string;
}

/**
 * A cell, and a client it serves, to run a scan in other than the product's
 * own client's (AFK-1453): the scan's pod runs in that client's checks
 * namespace, which holds no secret.
 */
export interface CellPlace {
  cellId: string;
  clientId: string;
}

/**
 * What a scan reads: a repo's checkout, a directory of afk's own, or
 * nothing at all (an image in a cell's Zot, say), recorded under the
 * product's first repo. `where` puts a cell's scan in another cell, under a
 * client that cell serves (AFK-1453).
 */
export type ScanTarget =
  | { checkout: CheckContext; where?: CellPlace }
  | { dir: string }
  | { nothing: Product; where?: CellPlace };

/** An image on afk's Zot, by digest. */
export interface ZotImage {
  repository: string;
  digest: string;
}

/** An image as a cell holds it to scan: a ref in the cell's Zot. */
export type HeldImage = { ref: string };

/**
 * Where a product's checks run (AFK-1101): the client's cell on a hub, and
 * nowhere on the dev server. A Mac check is a job on the Mac service. A check that couldn't run comes back as its error: only the
 * place itself failing throws.
 */
export interface CheckPlace {
  where: "cell" | "none";
  /** Run a file's setup and the given checks, a lane's in turn (AFK-954), recording each in `check_runs`. */
  run(ctx: CheckContext, file: ChecksFile, checks: Check[]): Promise<CheckOutcome[]>;
  /**
   * A takeover's rerun asks, once and at once, for these checks' runs that
   * ended before afk restarted (AFK-5485), and `run` takes each answer in
   * its check's lane: a run kept stays the check's end, and any other runs
   * again. Null where its last life left none to ask for.
   */
  keptEnds?(ctx: CheckContext, file: ChecksFile, checks: Check[]): Promise<KeptEnds | null>;
  /** Run a scanner over what `on` names, as one check of its own. */
  scan(on: ScanTarget, spec: ScanSpec): Promise<Omit<ScanOutcome, "sha">>;
  /** Scan an image on afk's Zot, held as this place holds images; `spec` says how to read it as held. */
  scanImage(product: Product, image: ZotImage, spec: (held: HeldImage) => ScanSpec): Promise<Omit<ScanOutcome, "sha">>;
  /**
   * A journey's slow run (AFK-1861): one check of the file run once more,
   * its command already swapped for the journey's `slow`, on a tree of its
   * own so it never waits on or holds the repo's landings, and kept out of
   * `check_runs`. `kit` is mounted read-only at {@link KIT_DIR} and `out`
   * writable at {@link RECORD_DIR}, where the run leaves its recordings and
   * its blob report. A still's run (AFK-1866) passes no kit, so nothing of
   * afk's is preloaded and no cursor shows in its screenshot, and names the
   * attachment it takes. `test` is the test the run is read for, by a place
   * that reads it where it ran (AFK-3519). `surfaces` says what else it
   * records (AFK-1865): a terminal's run goes under a pseudo-terminal with
   * its output stamped as `chunks`, and an http one starts afk's recording
   * proxy first (`journey-surfaces.ts`).
   */
  record(ctx: CheckContext, file: ChecksFile, check: Check, mounts: RecordMounts, surfaces?: RecordSurfaces): Promise<RecordOutcome>;
  /**
   * A read run (AFK-4511): one check of the file as a pod of its own, as a
   * record run is, outside `check_runs` and every landing's queue, that
   * records nothing and hands back the check's declared `report:`, passed or
   * failed, as a landing's check does. The accessibility check's read of an
   * install is one.
   */
  readReport(ctx: CheckContext, file: ChecksFile, check: Check, mounts: ReadMounts): Promise<ReadOutcome>;
  /**
   * The cell whose room a repo's train of landings grows by (AFK-4435), or
   * null where it doesn't: only a cell whose agent last said it places check
   * pods on a checks pool of their own (AFK-5387), which bounds the train.
   * A new Do there waits behind the landings that wait for it (AFK-7973).
   */
  byRoom(product: Product): Promise<string | null>;
  /**
   * Where a record run (a journey's recording, a still) would be handed now
   * (AFK-8989): the cell that serves the product's client, where nothing
   * waits there for room, a landing's check, a session or another record
   * run, so a record pod, at the landings' priority, never pushes ahead of
   * them; "" where the product has no cell; null where its cell has no room
   * for one now. A place without it takes every one.
   */
  recordRoom?(product: Product): Promise<string | null>;
  /** At boot: remove what a previous lifetime of this instance left running. */
  sweepLeftovers(): Promise<void>;
  /** Where a check's connects out go, for a landing that failed on the network. */
  network: string;
}

/**
 * What a slow run is given: afk's kit (none for a still), where what it
 * came to goes, the test it is read for, a still's attachment, and the
 * journey's surfaces as its clip labels them, which a Mac job composes
 * with (AFK-3651).
 */
export interface RecordMounts {
  kit: string | null;
  out: string;
  test: { file: string; name: string };
  attachment?: string;
  labels?: SurfaceLabels;
  /** How long a cell's pod waits for room, where not the check's own bound (AFK-4041): a replay's own. */
  roomMs?: number;
  /** Stops the run, its pod asked to stop (AFK-4477): a replay no delivery waits on any more. */
  signal?: AbortSignal;
  /** A replay on a staging place (AFK-6584): its pod leaves the cell as a replay, whose variant signs it in to that place. A check's otherwise. */
  replay?: boolean;
  /** A journey's recording (AFK-14722), which waits again once on a loss (AFK-12806): a tree or pull its pod lost in a cell is lost to the line, not its error. */
  lostAgain?: true;
}

/** What a read run is given (AFK-4511): how long its pod waits for room, where not the check's own bound, and what stops it. */
export interface ReadMounts {
  roomMs?: number;
  signal?: AbortSignal;
  /**
   * The run's row, where a read run is recorded (AFK-10365): its pod's notes
   * go to `progress`, and its wait for room and the ask its cell admitted to
   * the row by `id`, as a landing's check's do. A read run records nothing
   * without one.
   */
  row?: { id: string; progress: CheckProgress; admitted: (at: string) => Promise<unknown> };
}

/** How a read run ended: its state as a check's, its output's tail, and its report's text, or why there is none. */
export interface ReadOutcome extends Pick<CheckOutcome, "exitCode" | "killed" | "network" | "room"> {
  state: CheckOutcome["state"];
  output: string;
  report: { text: string } | { missing: string } | null;
}

/** Where a journey's slow run finds afk's kit, and where it leaves what it recorded (AFK-1861). */
export const KIT_DIR = "/afk-kit";
export const RECORD_DIR = "/afk-record";
/** Where a record pod's `compose` container leaves what goes back to the hub (AFK-3519). */
export const COMPOSED_DIR = "/afk-composed";

/** What a journey's slow run records beside a browser's pages (AFK-1865). */
export interface RecordSurfaces {
  terminal?: boolean;
  http?: boolean;
  /** Whether a browser's pages are recorded beside http, which a cell composes as a clip (AFK-3699). */
  browser?: boolean;
}

/**
 * How a journey's slow run ended: its state as a check's, and its output's
 * tail. A place that reads and composes the run where it ran, as a cell
 * does (AFK-3519), says what it came to in `result`, with the clip at
 * {@link CLIP_FILE} in `out`, or null where nothing came back; one that
 * leaves `out` as the run wrote it gives none.
 */
export interface RecordOutcome {
  state: CheckOutcome["state"];
  output: string;
  result?: RecordingResult | null;
  /** A still's run read where it ran, as `result` is a journey's: the image at {@link STILL_FILE} in `out`, or null where nothing came back. */
  still?: StillResult | null;
  /** A terminal's output as it arrived, each chunk stamped on afk's clock (AFK-1865). */
  chunks?: { at: number; data: string }[];
  /** A terminal or http run read where it ran (AFK-3699): its terminal, test and exchanges, from run.json, read as untrusted. */
  read?: ReadRun | null;
  /** Where its pod never ran, for want of room in its cell within its bound (AFK-8989): it waits again in its place, never failed. */
  room?: true;
  /** Where the line ended its pod rather than its run ending (AFK-4200), as a check's outcome says it: a cell's record run, which runs no pod again (AFK-12657), so a journey's recording waits again in its place once in a row unless `last` or `oom`, as does one no node took before its deadline (AFK-12806), or a Mac recording's held pod, which it runs again once (AFK-12777), its second loss `last`. */
  lineLost?: CheckOutcome["lineLost"];
}

/** The clip a place that composes where it ran leaves in `out` (AFK-3519). */
export const CLIP_FILE = COMPOSED_CLIP;
/** The image a place that takes a still where it ran leaves in `out` (AFK-3519). */
export const STILL_FILE = COMPOSED_STILL;

/** Told a running check's output so far, whole or as its tail: kept on its row as it comes (AFK-2288). */
export type CheckProgress = (output: string) => void;

/** How often a running check's output is written onto its row, at most (AFK-2288). */
const progressMs = () => Number(process.env.AFK_CHECK_PROGRESS_MS ?? 5_000);

/**
 * A running check's output, written onto its row at most every few seconds
 * (AFK-2288): the first at once, then the newest each interval, its tail
 * only. One write at a time, in order; `end` drops what is still waiting and
 * waits out the write in flight, so nothing lands after the run's own end.
 *
 * Its selection line (AFK-11880) is kept the first time any output told it,
 * as it comes or, given to `end`, as the run ended: it comes before a run's
 * work, so the tail a long run keeps has lost it by its end.
 */
export function progressOf(id: string): { progress: CheckProgress; end: (output?: string | null) => Promise<void> } {
  let latest: string | null = null;
  let last = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let ended = false;
  let writing: Promise<void> = Promise.resolve();
  let marked = false;
  const mark = (output: string | null | undefined) => {
    const selection = marked ? null : selectionOf(output);
    if (!selection) return;
    marked = true;
    writing = writing
      .then(() => markCheckSelection(id, selection))
      .catch((e) => log.warn("lander", `a running check's selection was not kept: ${(e as Error).message}`));
  };
  const flush = () => {
    timer = null;
    if (ended || latest === null) return;
    const output = tail(latest);
    latest = null;
    last = Date.now();
    writing = writing
      .then(() => checkRunOutput(id, output))
      .catch((e) => log.warn("lander", `a running check's output was not kept: ${(e as Error).message}`));
  };
  return {
    progress: (output) => {
      if (ended) return;
      mark(output);
      latest = output;
      if (timer) return;
      timer = setTimeout(flush, Math.max(0, last + progressMs() - Date.now()));
      timer.unref?.();
    },
    end: async (output) => {
      ended = true;
      if (timer) clearTimeout(timer);
      mark(output);
      await writing;
    },
  };
}

/**
 * Record one check's run in `check_runs`, around `body`: an error it throws
 * is the check's error, and the output kept is the tail. What `body` tells
 * `progress` is kept on the row while it runs (AFK-2288); the end replaces it.
 * `place` is where it runs (AFK-3327), `runPlace`'s; a finding the lander
 * works out itself names none.
 */
export async function recorded(
  ctx: CheckContext,
  check: string | Pick<Check, "name" | "needs" | "readings">,
  body: (rec: CheckRun, progress: CheckProgress) => Promise<CheckOutcome>,
  place?: CheckRunPlace,
  shard?: CheckShard | null,
  adopted?: { id: string; startedAt: string },
): Promise<CheckOutcome> {
  // A check's row records the names of the checks it needs as it is made (AFK-4951); the lander's own findings need none.
  const name = typeof check === "string" ? check : check.name;
  const needs = typeof check === "string" ? [] : check.needs;
  // A run a server that restarted left running (AFK-4042) keeps its row, which names this candidate, the same tree, only once its cell joins it (AFK-8733).
  const kept = adopted && (await adoptCheckRun(adopted.id))
    ? { id: adopted.id, productId: ctx.product.id, repoName: ctx.repo.name, landingId: ctx.landingId, name, trigger: runKind(ctx), sha: ctx.sha, state: "running" as const, output: null, startedAt: adopted.startedAt, endedAt: null, shard: shard ?? null }
    : null;
  const rec =
    kept ??
    (await startCheckRun({
      productId: ctx.product.id,
      repoName: ctx.repo.name,
      landingId: ctx.landingId,
      name,
      trigger: runKind(ctx),
      sha: ctx.sha,
      place: place ?? null,
      shard: shard ?? null,
      needs,
    }));
  const running = progressOf(rec.id);
  let outcome: CheckOutcome;
  try {
    outcome = await body(rec, running.progress);
  } catch (e) {
    outcome = { name, state: "error", output: (e as Error).message };
  }
  await running.end(outcome.output);
  // A run its cell lost keeps the commit its pod checked.
  if (kept && !outcome.adoptLost) await adoptCheckRun(rec.id, ctx.sha);
  outcome = { ...outcome, output: tail(outcome.output), runId: rec.id, ...(shard ? { shard } : {}) };
  await finishCheckRun(rec.id, outcome.state, outcome.output, outcome.reusedFrom ?? null);
  await keepReadings(rec.id, typeof check === "string" ? null : (check.readings ?? null), outcome);
  return outcome;
}

/**
 * A run's readings kept on its row (AFK-10240), where its check declares
 * them: what its carry brought back, read whole, or why there is none. A
 * run reused rather than run keeps none, since it wrote none. Never throws:
 * a readings file changes nothing of how its check ended.
 */
export async function keepReadings(runId: string, declared: string | null | undefined, outcome: Pick<CheckOutcome, "state" | "readings" | "reusedFrom">): Promise<void> {
  if (!declared || outcome.reusedFrom) return;
  const back: ReadingsBack = outcome.readings ?? { missing: `the check ended ${outcome.state.replace("_", " ")} before its readings came back` };
  await recordCheckReadings(runId, readingsKept(back)).catch((e) => log.warn("lander", `a check run's readings weren't kept (${runId})`, e));
}

/**
 * The kind its row records (AFK-11878): a run with no landing that was
 * handed a changed-paths list is `listed`, whatever asked for it, so no
 * gate reads it as a whole run; any other its trigger.
 */
export function runKind(ctx: Pick<CheckContext, "trigger" | "landingId" | "changed">): CheckRunKind {
  return ctx.landingId === null && (ctx.changed?.length ?? 0) > 0 ? "listed" : ctx.trigger;
}

/**
 * Whether a run hands its declared report back: a landing's (AFK-3178), and
 * a release run (AFK-11878), whose report names the test files a red one
 * failed in, and times a whole run.
 */
export function reportsBack(ctx: Pick<CheckContext, "trigger" | "landingId">): boolean {
  if (ctx.trigger === "release") return true;
  return ctx.trigger === "land" && ctx.landingId !== null;
}

/** Where a check runs in a place (AFK-3327): a Mac check on the Mac, whichever place ran its landing. */
export function runPlace(check: Pick<Check, "where">, place: "cell"): CheckRunPlace {
  return check.where === "mac" ? "mac" : place;
}

/**
 * Record a check the lander didn't run, since the landing touched none of
 * the paths it declares (AFK-2435): a run that starts and ends `skipped` at
 * once, its output why, so it shows wherever a landing's runs do.
 */
export async function recordSkipped(ctx: CheckContext, check: Pick<Check, "name" | "needs">, why: string): Promise<void> {
  const rec = await startCheckRun({ productId: ctx.product.id, repoName: ctx.repo.name, landingId: ctx.landingId, name: check.name, trigger: runKind(ctx), sha: ctx.sha, needs: check.needs });
  await finishCheckRun(rec.id, "skipped", why);
}

/**
 * Record a check the lander kept rather than ran again (AFK-7991): it passed
 * on `from`, the landing's candidate before the one ahead gained the commit
 * of what its checks handed back, which it doesn't read. A run that starts
 * and ends `passed` at once, reused from that commit, as a run reused by
 * key reads.
 */
export async function recordKept(ctx: CheckContext, check: Pick<Check, "name" | "needs">, from: string, shard?: CheckShard | null): Promise<string> {
  const rec = await startCheckRun({ productId: ctx.product.id, repoName: ctx.repo.name, landingId: ctx.landingId, name: check.name, trigger: runKind(ctx), sha: ctx.sha, needs: check.needs, shard: shard ?? null });
  await finishCheckRun(rec.id, "passed", `[afk] kept from ${from}: it passed there, and what the checks ahead handed back changes nothing it reads`, from);
  return rec.id;
}

/* ---------- a landing's first failure (AFK-2483) ---------- */

/**
 * Whether a check's end fails the landing on its code: any end but a pass,
 * a skip or a stop, save one that failed on the network, which `land` tells
 * the Do to call again. The lander's verdict and the stop of a landing's other checks both
 * read this, so they can't part.
 */
export function failsOnCode(o: Pick<CheckOutcome, "state" | "network">): boolean {
  return failedOrLost(o.state) && !o.network;
}

/** What a check stopped by another's failure says, after whatever it printed. */
export function stoppedNote(why: string): string {
  return `[afk] stopped: ${why}, so the landing fails whatever this check would have said`;
}

/**
 * How a landing's checks end early (AFK-2483): the first that fails on its
 * code stops the rest, a check yet to begin is recorded `stopped` at once,
 * its output why. A scheduled run stops nothing, since no landing waits on it,
 * but where it is handed `stops`, as a Verify ask's own run is (AFK-14079),
 * that ends its checks.
 */
export function landingStop(ctx: CheckContext, place: "cell"): LaneStop<CheckOutcome> | undefined {
  if (ctx.trigger !== "land") {
    if (!ctx.stops) return undefined;
    return { stops: () => null, stopped: (check, why) => recorded(ctx, check, async () => ({ name: check.name, state: "stopped", output: `[afk] stopped: ${why}` }), runPlace(check, place), check.shard), shared: ctx.stops };
  }
  return {
    stops: (o) => (failsOnCode(o) ? `${checkLabel(o)} ${o.state.replace("_", " ")} first` : null),
    stopped: (check, why) => recorded(ctx, check, async () => ({ name: check.name, state: "stopped", output: stoppedNote(why) }), runPlace(check, place), check.shard),
    ...(ctx.stops ? { shared: ctx.stops } : {}),
  };
}

/**
 * The checks a takeover's rerun runs none of, where a run its last life
 * ended failing stood (AFK-5485): each of their shards not kept is recorded
 * `stopped` at once, as the landing's first failure stops the rest.
 */
export async function stoppedByKept(ctx: CheckContext, checks: Check[], kept: CheckOutcome[]): Promise<CheckOutcome[]> {
  const stop = landingStop(ctx, "cell");
  const first = kept.find(failsOnCode);
  const of = first && checks.find((c) => c.name === first.name);
  const why = stop && first && of ? stop.stops(first, of) : null;
  if (!stop || !why) return [];
  const out: CheckOutcome[] = [];
  for (const check of shardsOf(checks)) {
    if (kept.some((o) => o.name === check.name && (o.shard?.index ?? null) === (check.shard?.index ?? null))) continue;
    out.push(await stop.stopped(check, why));
  }
  return out;
}

/** How a need ended where it didn't pass, as a check it held says why it was skipped: "build failed" (AFK-4127). */
const NEED_ENDED: Record<CheckOutcome["state"], string> = {
  passed: "passed",
  failed: "failed",
  timed_out: "timed out",
  error: "could not run",
  interrupted: "was interrupted",
  skipped: "was skipped",
  stopped: "was stopped",
};

/** How a place's outcomes read as needs (AFK-4127): only a pass lets a check that needs it start. */
export const needsReading: NeedsReading<CheckOutcome> = {
  passed: (o) => o.state === "passed",
  ended: (o) => NEED_ENDED[o.state],
};

/** The stop a running check was told of, as its outcome: its output so far, then why (AFK-2483). */
export function stoppedOutcome(name: string, output: string, signal: AbortSignal): CheckOutcome {
  return { name, state: "stopped", output: `${output ? `${output}\n` : ""}${stoppedNote(String(signal.reason))}` };
}

/* ---------- the network (AFK-911) ---------- */

/**
 * The exit code a setup uses to say it hit the network: BSD's EX_TEMPFAIL,
 * "try again later" (AFK-911).
 */
export const NETWORK_EXIT = 75;

/** How long the lander waits before a setup that hit the network is run again. */
const networkRetryMs = () => Number(process.env.AFK_LANDER_NETWORK_RETRY_MS ?? 30_000);

/**
 * DNS and connect errors as the tools a setup runs print them: npm and
 * corepack (Node and undici), curl, busybox wget, apk, Go's dialer (helm,
 * docker), Go's HTTP client (Terraform's registry) and pip. A refused or
 * reset connection is left out, since a suite meets those from its own
 * services when the code is wrong, and so is a Go timeout with no request to
 * an https URL beside it, a suite's own `context deadline exceeded`. Beside
 * them, a 5xx, 408 or 429 answer from a named host in the words of
 * go-getter (`github.com: bad response code: 504`, a provider's zip) and of
 * Terraform's registry client (`504 Gateway Timeout returned from
 * github.com`), which Terraform's init prints (AFK-6219); any other 4xx, a
 * missing provider and a checksum mismatch stay the code's.
 */
const NETWORK_ERRORS: RegExp[] = [
  /getaddrinfo (ENOTFOUND|EAI_AGAIN)/,
  /\b(ETIMEDOUT|ENETUNREACH|EHOSTUNREACH|EAI_AGAIN|UND_ERR_CONNECT_TIMEOUT|ERR_SOCKET_TIMEOUT)\b/,
  /Connect Timeout Error/,
  /request to https?:\/\/\S+ failed, reason:/,
  /Could not resolve host/,
  /Failed to connect to .*(timed out|Network is unreachable|No route to host)/,
  /Connection timed out after \d+/,
  /Temporary failure in name resolution/,
  /bad address '/,
  /temporary error \(try again later\)|network error \(check Internet connection/,
  /dial tcp .*: (i\/o timeout|connect: (network is unreachable|no route to host|connection timed out))/,
  /no such host/,
  /Failed to establish a new connection/,
  /\b(Get|Head|Post|Put) "https:\/\/[^"\s]+": (context deadline exceeded|net\/http: (TLS handshake timeout|request canceled)|.*\(Client\.Timeout exceeded)/,
  /\b[\w-]+(\.[\w-]+)*\.[a-z]{2,}: bad response code: (5\d\d|408|429)\b/,
  /\b(5\d\d|408|429) [A-Z][A-Za-z ]* returned from [\w-]+(\.[\w-]+)*\.[a-z]{2,}\b/,
];

/**
 * How many lines an error may be wrapped over: Terraform wraps its diagnostics
 * at about 78 columns, so a request's `Get`, its URL and its timeout sit on
 * lines of their own (AFK-2828).
 */
const WRAPPED_LINES = 4;

/** A line with Terraform's diagnostic gutter, `│ `, taken off. */
const unwrapped = (line: string) => line.replace(/^\s*│\s?/, "").trim();

/**
 * Whether a step failed on the network, and the line that says so: an exit
 * of NETWORK_EXIT, or a DNS or connect error in its output (AFK-911). Read
 * from the end, each line alone and then joined with the few before it, so an
 * error a tool wrapped is read too, as the fewest lines that say it.
 */
export function networkFailure(output: string, code?: number | null): string | null {
  const lines = output.split("\n").map(unwrapped);
  for (let end = lines.length - 1; end >= 0; end--) {
    for (let start = end; start >= Math.max(0, end - WRAPPED_LINES + 1); start--) {
      const said = lines.slice(start, end + 1).filter(Boolean).join(" ");
      if (NETWORK_ERRORS.some((re) => re.test(said))) return said.slice(0, 300);
    }
  }
  return code === NETWORK_EXIT ? `exit ${NETWORK_EXIT}: the step said it hit the network` : null;
}

interface Attempt {
  state: CheckOutcome["state"];
  output: string;
  code?: number | null;
}

/** The network line of an attempt that failed on it, or null. */
export function networkOf(r: Attempt): string | null {
  return r.state === "failed" ? networkFailure(r.output, r.code) : null;
}

/**
 * Run a setup, and once more after a pause where it failed on the network
 * and `retries` says the failure was the setup's: the connects out of
 * a cell stall now and then (AFK-911). The output
 * carries both attempts, and `network` the last one's line.
 */
export async function onceMoreOnNetwork<R extends Attempt>(
  attempt: (retry: boolean) => Promise<R>,
  opts: { retries?: (r: R) => boolean; again: string },
): Promise<R & { network: string | null }> {
  const r = await attempt(false);
  const net = networkOf(r);
  if (!net || (opts.retries && !opts.retries(r))) return { ...r, network: net };
  const wait = networkRetryMs();
  await new Promise((resolve) => setTimeout(resolve, wait));
  const second = await attempt(true);
  return {
    ...second,
    network: networkOf(second),
    output: tail(`${r.output}\n[afk] setup failed on the network; ${opts.again} after ${Math.round(wait / 1000)}s\n${second.output}`),
  };
}

/* ---------- what a check is given ---------- */

/** What a check's container or pod is given, beyond its own env. */
export function checkEnv(file: ChecksFile, check: Check | null): Record<string, string> {
  const env: Record<string, string> = { CI: "1", XDG_CACHE_HOME: "/cache", ...(file.env ?? {}), ...(check?.env ?? {}) };
  if (check) env.AFK_CHECK = check.declared ?? check.name;
  // A shard is told which it is, for its runner's own shard flag (AFK-4129).
  if (check?.shard) {
    env.AFK_SHARD = String(check.shard.index);
    env.AFK_SHARDS = String(check.shard.count);
  }
  for (const svc of check?.services ?? []) {
    const n = envName(svc.name);
    env[`${n}_HOST`] = svc.name;
    if (svc.ports[0]) env[`${n}_PORT`] = String(svc.ports[0]);
    for (const p of svc.ports) env[`${n}_PORT_${p}`] = String(p);
  }
  return env;
}

/**
 * The list of paths a check is handed (AFK-3257): its landing's
 * (`ctx.changed`), or none at all where no landing is behind the run. A
 * check that declares a key is handed none, since later landings whose
 * lists differ reuse its output (AFK-4128), and nor is any check of a
 * landing that changes a path holding a newline or a carriage return, which
 * no line of the file can hold: `note` says so in its output.
 */
export function changedPathsFor(ctx: Pick<CheckContext, "changed">, check: Pick<Check, "key">): { paths: string[] | null; note: string | null } {
  if (check.key) return { paths: null, note: null };
  const paths = ctx.changed ?? [];
  if (paths.some((p) => /[\n\r]/.test(p))) {
    return { paths: null, note: "[afk] this landing changes a path holding a line break, which no line of AFK_CHANGED_PATHS can hold, so its checks are handed no list" };
  }
  return { paths, note: null };
}

/**
 * An empty directory for what a landing's check hands back (AFK-2564), under
 * the lander's root, writable by whatever user the check's image runs as. A cell's place writes its pod's hand-back here too
 * (AFK-2585), so the lander reads and removes either the same way.
 */
export function handBackDir(ctx: CheckContext, check: Check): string {
  const dir = path.join(/*turbopackIgnore: true*/ LANDER_ROOT, ctx.product.slug, ".trees", `handback-${check.name}-${createHash("sha256").update(`${ctx.landingId}${Math.random()}`).digest("hex").slice(0, 8)}`);
  mkdirSync(dir, { recursive: true });
  chmodSync(dir, 0o777);
  return dir;
}

/** Where a check's pod copies its test report (AFK-3086), outside /work. */
export const REPORT_DIR = "/afk-report";

/** Another repo of the product, at a branch or a commit, resolved on afk's remote. */
export async function otherRepo(ctx: CheckContext, name: string, ref: string): Promise<{ repo: ProductRepo; gitDir: string; sha: string }> {
  const repo = ctx.product.repos.find((r) => r.name === name || repoDirName(r.name) === repoDirName(name));
  if (!repo) throw new Error(`${ctx.product.name} has no repo ${name}: it has ${ctx.product.repos.map((r) => r.name).join(", ")}`);
  const gitDir = bareRepoPath(ctx.product.slug, repo.name);
  await prepareBare(gitDir, repo.localPath);
  const r = await run("git", ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], gitDir);
  if (!r.ok || !r.stdout) throw new Error(`${repo.name} has no branch or commit ${ref} on afk's remote`);
  return { repo, gitDir, sha: r.stdout };
}

/** A scanner as one scheduled check of its own, with no setup. */
export function scanCheck(spec: ScanSpec): { file: ChecksFile; check: Check } {
  const check: Check = {
    name: spec.name,
    run: spec.command,
    image: spec.image,
    build: null,
    repos: [],
    where: "image",
    on: "schedule",
    lane: null,
    needs: [],
    keep: [],
    key: null,
    shards: null,
    paths: null,
    handsBack: null,
    report: null,
    everyMs: null,
    timeoutMs: spec.timeoutMs,
    memoryBytes: spec.memoryBytes,
    cpuMillis: null,
    env: spec.env ?? {},
    services: [],
    mac: null,
  };
  return { check, file: { image: spec.image, env: {}, memoryBytes: spec.memoryBytes, cpuMillis: null, setup: [], shared: [], keep: [], checks: [check] } };
}

/** The login shell's environment the checks are run from, or this process's where it can't be read. */
export async function checkShell(): Promise<Record<string, string>> {
  return await shellEnv().catch(() => ({ ...(process.env as Record<string, string>) }));
}

/**
 * What a record run came to, from the result.json that came back from where
 * it was composed, a cell's record pod (AFK-3519) or a Mac job (AFK-3651),
 * with its clip beside it where it was recorded, or a still's image where
 * it was taken. Read as untrusted: a client's files went into it, so the
 * image is kept only as the kind its own first bytes say, within the size a
 * still may be. A terminal or http run's run.json (AFK-3699) is read the
 * same way, by `readRunOf`.
 */
export async function composedResult(out: string, still: boolean, read = false): Promise<{ recording: RecordingResult; read?: ReadRun } | { still: StillResult } | { error: string }> {
  const text = await readPlainFile(path.join(/*turbopackIgnore: true*/ out, COMPOSED_RESULT), RESULT_MAX_BYTES);
  if (!text) return { error: "its recording came back without what the run came to" };
  let v: unknown;
  try {
    v = JSON.parse(text.toString("utf8"));
  } catch {
    return { error: "its recording came back with a result that isn't JSON" };
  }
  // Composing's own failure carries no `kind`; a run that failed carries its kind and its own `error`.
  if (v && typeof v === "object" && !("kind" in v) && typeof (v as { error?: unknown }).error === "string") return { error: (v as { error: string }).error.slice(0, 4_000) };
  if (still) {
    const taken = stillResultOf(v);
    if (!taken) return { error: "its still came back with a result that isn't one" };
    if (taken.kind !== "taken") return { still: taken };
    const bytes = await readPlainFile(path.join(/*turbopackIgnore: true*/ out, STILL_FILE), STILL_MAX);
    if (!bytes || imageKind(bytes)?.mediaType !== taken.mediaType) return { error: "its still came back without the image it names" };
    return { still: taken };
  }
  const result = recordingResultOf(v);
  if (!result) return { error: "its recording came back with a result that isn't one" };
  if (result.kind === "read" && !read) return { error: "its recording came back read, though it records no terminal or http" };
  if (read && (result.kind === "read" || result.kind === "recorded")) {
    const ran = await readPlainFile(path.join(/*turbopackIgnore: true*/ out, COMPOSED_RUN), READ_RUN_MAX_BYTES);
    let parsed: ReadRun | null = null;
    try {
      parsed = ran ? readRunOf(JSON.parse(ran.toString("utf8"))) : null;
    } catch {
      parsed = null;
    }
    if (!parsed) return { error: ran ? "its recording came back with a run that isn't one" : "its recording came back without what its run read" };
    if (result.kind === "read") return { recording: result, read: parsed };
    const clip = await lstat(/*turbopackIgnore: true*/ path.join(/*turbopackIgnore: true*/ out, CLIP_FILE)).catch(() => null);
    if (!clip?.isFile()) return { error: "its recording came back without its clip" };
    return { recording: result, read: parsed };
  }
  const clip = await lstat(/*turbopackIgnore: true*/ path.join(/*turbopackIgnore: true*/ out, CLIP_FILE)).catch(() => null);
  if (result.kind === "recorded" && !clip?.isFile()) return { error: "its recording came back without its clip" };
  return { recording: result };
}

/**
 * The env a slow run adds to its check's: afk's kit preloaded beside any
 * NODE_OPTIONS the check sets, where it writes its recordings, and where
 * Playwright's blob reporter, which afk appends, writes its report. A
 * still's run (AFK-1866) has no kit, so only the report's place is added.
 */
export function recordEnv(env: Record<string, string>, kit = true): Record<string, string> {
  const blob = { PLAYWRIGHT_BLOB_OUTPUT_DIR: `${RECORD_DIR}/blob` };
  if (!kit) return { ...env, ...blob };
  const preload = `--require ${KIT_DIR}/preload.cjs`;
  return {
    ...env,
    NODE_OPTIONS: env.NODE_OPTIONS ? `${env.NODE_OPTIONS} ${preload}` : preload,
    AFK_KIT_OUT: RECORD_DIR,
    ...blob,
  };
}
