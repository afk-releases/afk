import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";
import type { ClockSpec } from "../clock";
import type { MainReading } from "../domain/code-health";
import type { Product, ProductRepo } from "../domain/products";
import { bareRepoPath } from "../git-remote";
import { log } from "../log";
import { failMainReading, keepMainReading, latestMainReadings, startMainReading } from "../store/bound/code-health-readings";
import { listProducts } from "../store/bound/products";
import { hotspotsOf, landingsByPath } from "./hotspots";
import { READING_POD } from "./reading";
import { CODE_HEALTH_ROOM_MS, codeHealthOf } from "./repo";

/**
 * afk's daily reading of each repo at main whole (AFK-11278, the code-health
 * plan's C3): the hub's leader reads each repo of every active product
 * through `codeHealthOf` once its main has moved since its last kept reading
 * and that reading is a day old, and keeps what it counted with the five
 * files to split first (`hotspots.ts`) in `code_health_readings`, which
 * Metrics' Code health section reads. It is no check run, so no landing
 * figure, Speed's checks or `checkReadingsOnMain` reads it.
 *
 * **The tick waits on no queue (rule 2.37).** `codeHealthOf` waits for room
 * in the product's cell and then for its pod, so the tick never awaits a
 * reading: it marks each due repo's reading running, starts it as a job of
 * its own and returns, and a later tick finds it kept. A repo whose reading
 * is running isn't started again. The job outlives the tick that started
 * it, and decides nothing by the running clock (rule 2.21).
 *
 * **A failed reading backs off (rule 2.35).** One that can't be placed or
 * doesn't finish is kept with why, and its repo is tried again an hour
 * after, the gap doubling after each failure in a row up to a day; a
 * reading that finishes resets it. A running mark older than the reading's
 * own bound, as a restart or a lost lead leaves one, counts as a failure.
 */

const exec = promisify(execFile);

export const MAIN_SWEEP_MS = 10 * 60_000;

/** How old a repo's kept reading must be before its moved main is read again. */
export const READ_EVERY_MS = 24 * 3_600_000;

/**
 * The hub's own part of a reading past its pod: the clone and the tree
 * before it, then the report, the judging of every function at main and the
 * 28 days' `git log` after it. Over afk's main (4,600 files) the hub's part
 * took well under a minute in AFK-11278's pass (rule 1.2.5), so ten minutes
 * leaves a loaded hub its room.
 */
export const HUB_SIDE_MS = 10 * 60_000;

/** The reading's own bound: its wait for room in the cell, its pod's, and the hub's part. A running mark older than this is a reading that will never settle. */
export const READING_BOUND_MS = CODE_HEALTH_ROOM_MS + READING_POD.whole.timeoutMs + HUB_SIDE_MS;

/** The gap before the first try after a failure, and the most a gap grows to. */
export const RETRY_FIRST_MS = 3_600_000;
export const RETRY_MOST_MS = 24 * 3_600_000;

/** How long after a repo's `failures`-th failed reading in a row it is tried again: an hour, doubling, up to a day. */
export const retryAfterMs = (failures: number): number => Math.min(RETRY_FIRST_MS * 2 ** Math.max(0, failures - 1), RETRY_MOST_MS);

/** The words a running mark past its bound is failed with. */
export const STALE_WHY = `the reading didn't finish within its bound of ${READING_BOUND_MS / 60_000} minutes, as when the hub restarts or loses its lead mid-reading`;

/**
 * What the sweep does with a repo now, given its newest reading and the sha
 * its main has on the bare (null where that couldn't be read): read it,
 * fail a running mark past its bound, or leave it.
 */
export function mainDue(last: MainReading | undefined, mainSha: string | null, now: Date): "read" | "stale" | null {
  if (!last) return "read";
  const t = now.getTime();
  if (last.state === "running") return t - Date.parse(last.startedAt) >= READING_BOUND_MS ? "stale" : null;
  return (last.state === "failed" ? retryDue(last, t) : readAgainDue(last, mainSha, t)) ? "read" : null;
}

/** Whether a failed reading's gap has passed. */
const retryDue = (last: MainReading, t: number) => t >= Date.parse(last.endedAt ?? last.startedAt) + retryAfterMs(last.failures);

/** Whether a kept reading's main has moved, or can't be named, and the reading is a day old. */
const readAgainDue = (last: MainReading, mainSha: string | null, t: number) => (mainSha === null || mainSha !== last.sha) && t - Date.parse(last.startedAt) >= READ_EVERY_MS;

/**
 * How long the tick waits for one bare to name its main: a `rev-parse`
 * reads one ref in milliseconds, so ten seconds only bounds a wedged bare,
 * which then reads as moved (null) rather than holding up the tick's walk
 * over every other repo.
 */
export const MAIN_SHA_TIMEOUT_MS = 10_000;

/** The sha main has on the repo's bare, or null where the bare has none yet. */
async function mainShaOf(product: Product, repo: ProductRepo): Promise<string | null> {
  return exec("git", ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], { cwd: bareRepoPath(product.slug, repo.name), timeout: MAIN_SHA_TIMEOUT_MS }).then(
    (r) => r.stdout.trim() || null,
    () => null,
  );
}

/** One reading, run to its end and settled: kept with its counts, or failed with why. Never throws. */
export async function readMain(product: Product, repo: ProductRepo, id: string, at: Date): Promise<void> {
  const fail = async (why: string, sha: string | null = null) => {
    log.warn("code-health", `✗ couldn't read ${product.name}'s ${repo.name} at main: ${why}`);
    await failMainReading(id, new Date().toISOString(), why, sha);
  };
  try {
    const reading = await codeHealthOf(product, repo, null);
    if ("failed" in reading) return await fail(reading.failed);
    const landings = await landingsByPath(bareRepoPath(product.slug, repo.name), reading.head, at);
    if ("failed" in landings) return await fail(landings.failed, reading.head);
    const f = reading.findings;
    const { hotspots, changedWithFindings, filesWithFindings } = hotspotsOf(f, landings);
    await keepMainReading(id, new Date().toISOString(), reading.head, {
      filesRead: f.read.files,
      filesUnread: f.unread.length,
      functionsRead: f.read.functions,
      functionsPast: f.functions.length,
      filesPast: f.files.length,
      changedWithFindings,
      filesWithFindings,
      hotspots,
      peakBytes: reading.peakBytes ?? null,
    });
    log.info("code-health", `read ${product.name}'s ${repo.name} at main ${reading.head.slice(0, 7)}: ${f.functions.length} functions past a limit`);
  } catch (e) {
    await fail(`the reading stopped on an error: ${(e as Error).message}`).catch((err) => log.error("code-health", "✗ couldn't keep a failed reading", err));
  }
}

/** One tick: fail each running mark past its bound, and start each due repo's reading without awaiting it. Returns the readings started, as `product/repo`. */
export async function mainSweepTick(now = new Date(), start: (product: Product, repo: ProductRepo, id: string, at: Date) => Promise<void> = readMain): Promise<string[]> {
  const latest = new Map((await latestMainReadings()).map((r) => [`${r.productId}\n${r.repo}`, r]));
  const started: string[] = [];
  for (const product of await listProducts("active")) {
    for (const repo of product.repos) {
      const last = latest.get(`${product.id}\n${repo.name}`);
      const due = mainDue(last, last?.state === "read" ? await mainShaOf(product, repo) : null, now);
      if (due === "stale" && last) {
        log.warn("code-health", `✗ ${product.name}'s ${repo.name}: ${STALE_WHY}`);
        await failMainReading(last.id, now.toISOString(), STALE_WHY);
      }
      if (due !== "read") continue;
      const id = randomUUID();
      await startMainReading({ id, productId: product.id, repo: repo.name, at: now.toISOString() });
      // Not awaited: the reading waits for room in a cell, and a later tick finds it kept.
      void start(product, repo, id, now).catch((e) => log.error("code-health", `✗ the reading of ${product.name}'s ${repo.name} stopped`, e));
      started.push(`${product.slug}/${repo.name}`);
    }
  }
  return started;
}

/**
 * The first tick waits a sweep's length past the lead, so each cell has
 * reported before a reading asks it for room: a tick before that fails every
 * repo its cell serves, and each then waits an hour (seen on a pinned copy,
 * whose cell joined ten seconds after the first tick).
 */
export const mainCodeHealthClock: ClockSpec = {
  name: "code-health reading of main",
  everyMs: MAIN_SWEEP_MS,
  first: MAIN_SWEEP_MS,
  on: "hub",
  tick: async (now) => await mainSweepTick(now),
};
