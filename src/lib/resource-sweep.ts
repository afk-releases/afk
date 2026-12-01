import type { ClockSpec } from "./clock";
import { pruneResourceSamples, recordPodPeaks, recordResourceSamples, resourceRunsDue, resourceSamplesOf, saveResourceSummary } from "./store/bound/resource-use";
import { noteSessionUse } from "./cells/cluster";
import { notePressure, stalledWords } from "./cells/pressure";
import { movePressured } from "./cells/sessions";
import { diskNoteFailed, noteDisk } from "./cells/disk-full";
import { cleanDisk } from "./pod-disk";
import { log } from "./log";
import { cleanPeaks, cleanPressure } from "./pod-peaks";
import { CPU_WAIT_FIELDS, summarise, type ResourceSample } from "./resource-use";
import type { UsageReport } from "./runner-protocol";

/**
 * The server's half of the session resource record (AFK-739): a runner's
 * reports stored, and summarised once a runner life ends. The record and
 * how to read it are in the *Session resource use* document; the arithmetic is `resource-use.ts`.
 */

/** A run quiet for this long has ended, and is summarised. */
export const IDLE_MS = 10 * 60_000;
/** A live run's summary is brought up to date this often. */
export const STALE_MS = 60 * 60_000;
/** How long samples are kept once their run has ended and been summarised. */
export const RETENTION_MS = 7 * 24 * 60 * 60_000;
/** How often the rollup and the prune run. */
export const ROLLUP_MS = 5 * 60_000;
const PRUNE_BATCH = 500;
const PRUNE_BATCHES = 20;

function finite(n: unknown): n is number {
  return typeof n === "number" && Number.isFinite(n) && n >= 0;
}

/** A sample's figures a runner from before sends none of. */
const OPTIONAL_FIGURES = ["workingSetBytes", "unreclaimableBytes", ...CPU_WAIT_FIELDS] as const;

/** A report's samples, minus anything that is not one. */
export function cleanSamples(samples: unknown[]): ResourceSample[] {
  return samples.filter((s): s is ResourceSample => {
    const x = s as Partial<ResourceSample> | null;
    return !!x && typeof x.at === "string" && !Number.isNaN(Date.parse(x.at)) && finite(x.intervalS) && finite(x.cpuS) && finite(x.rssBytes) && (x.cgroupBytes === undefined || finite(x.cgroupBytes));
  }).map((s) => {
    // A CPU wait that isn't a number of seconds is left out, so it reads as unread, not as none (AFK-5531),
    // and so is a memory figure that isn't a number of bytes (AFK-11422), so the reading falls back past it.
    const out = { ...s };
    for (const f of OPTIONAL_FIGURES) if (out[f] !== undefined && !finite(out[f])) delete out[f];
    return out;
  });
}

/** What its pod's container holds now (AFK-2628), which a session past its
 * request grows by: its working set where the sample has it, as a learned
 * size reads (AFK-11422), else its cgroup's memory.current. */
function heldNow(samples: ResourceSample[]): { bytes: number; at: number } | null {
  const last = samples.filter((s) => s.cgroupBytes !== undefined).at(-1);
  const bytes = last?.workingSetBytes ?? last?.cgroupBytes;
  return last && bytes ? { bytes, at: Date.parse(last.at) } : null;
}

/** Store a runner's report. */
export async function recordRunnerUsage(sessionId: string, report: UsageReport): Promise<void> {
  const samples = cleanSamples(report.samples);
  await recordResourceSamples([{ runId: report.run, source: "session", sessionId, productId: null, samples }]);
  const held = heldNow(samples);
  if (held) noteSessionUse(sessionId, held.bytes, held.at);
  // A cell pod's cgroup peaks (AFK-1291), onto the row the samples made.
  const peaks = cleanPeaks(report.peaks);
  if (peaks) await recordPodPeaks(report.run, peaks);
  // How stalled for memory it is (AFK-3602): where that has lasted, it moves.
  const pressure = cleanPressure(report.memoryPressure);
  const stalled = pressure ? notePressure(sessionId, pressure.fullAvg60) : null;
  if (stalled) {
    const words = stalledWords(stalled);
    if (await movePressured(sessionId, words)) log.warn("cells", `session ${sessionId} is moved: stalled under memory pressure, ${words}`);
  }
  // How full its own disk is (AFK-9717): told, or moved, as it fills. A
  // runner from before sends none.
  const disk = cleanDisk(report.disk);
  if (disk) await noteDisk(sessionId, report.run, disk).catch((e) => diskNoteFailed(sessionId, e));
}

/* ---------- the rollup ---------- */

/** Summarise every run that is due, then prune what a week has passed. */
export async function rollUp(now: number = Date.now()): Promise<{ summarised: number; pruned: number }> {
  const due = await resourceRunsDue({
    idleBefore: new Date(now - IDLE_MS).toISOString(),
    staleBefore: new Date(now - STALE_MS).toISOString(),
    limit: 100,
  });
  let summarised = 0;
  for (const run of due) {
    const summary = summarise(await resourceSamplesOf(run.runId, run.source));
    if (!summary) continue;
    await saveResourceSummary(run.runId, run.source, summary);
    summarised++;
  }
  // Small batches, each its own statement, so no one delete holds the
  // table: a week's samples of a busy day is a few hundred thousand rows.
  let pruned = 0;
  const before = new Date(now - RETENTION_MS).toISOString();
  for (let i = 0; i < PRUNE_BATCHES; i++) {
    const n = await pruneResourceSamples(before, PRUNE_BATCH);
    pruned += n;
    if (n < PRUNE_BATCH) break;
  }
  return { summarised, pruned };
}

/** The rollup, on every server, every {@link ROLLUP_MS}. */
export const resourceRollupClock: ClockSpec = {
  name: "resource rollup",
  everyMs: ROLLUP_MS,
  tick: () => rollUp(),
};
