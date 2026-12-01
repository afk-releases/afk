import type { Check, ChecksFile } from "../checks";
import { tail, type CheckContext, type CheckPlace, type ReadMounts, type ReadOutcome } from "../check-place/shared";
import { peakOf, SAY_PEAK } from "../memory-peak";
import { findingsOf, type Findings } from "./findings";
import { readReport } from "./report";
import { readingTree, TREE } from "./tree";

/**
 * A code-health reading (AFK-10364, the code-health plan's R2): the hub
 * builds the tree (`tree.ts`), the product's check place runs afk's script
 * over it in a pod of its own (`code_health.py`), never in this process nor
 * in the secrets scan's pod, and the hub reads its one CSV report
 * (`report.ts`) and holds it to the limits (`findings.ts`). A reading that
 * can't run, is killed or runs out of time ends as `failed`, in words, and
 * never throws: it touches no landing and no other check's outcome.
 */

/**
 * The interpreter, the official image pinned by digest (Security standard,
 * Supply chain), pulled through the cell's Zot mirror of docker.io.
 */
export const CODE_HEALTH_IMAGE = "python:3.13.18-slim@sha256:7249d5587b78209a006dc4a3b5340678f84ea729239193aa559962cd8c1fce50";

/**
 * What a reading's pod may hold and take, measured in a Do pod on x86 (2
 * CPUs) with afk's own repo (AFK-10364). A change's: the largest of afk's
 * last 60 landings (71 files at both sides, 4.2 MB) peaked at 287 MiB
 * resident and took 7.3 s, so 512 MiB and two minutes. A whole repo's:
 * afk at main, 4,612 files and a 60 MB tree, peaked at 188 MiB resident
 * and took 49 s, so 512 MiB, twice that with the tree's own pages, and
 * five minutes, six times its time. A repo that outgrows either is killed
 * or timed out, and its reading says so, never that it read clean.
 */
export const READING_POD = {
  change: { memoryBytes: 512 * 1024 ** 2, timeoutMs: 2 * 60_000 },
  whole: { memoryBytes: 512 * 1024 ** 2, timeoutMs: 5 * 60_000 },
} as const;

/**
 * The pod's command: afk's script from `tool/`, run from /tmp, outside every
 * file it reads, with nothing imported from beside them; a change's reading
 * adds duplicates and the digests that pair a moved function. A whole
 * reading says its pod's memory peak as it ends (AFK-11278), which the
 * daily reading of main keeps; a change's output stays as it was.
 */
export function readingCommand(duplicates: boolean): string {
  const script = `python3 -I /work/${TREE.tool}/code_health.py /work/${TREE.list} /work/${TREE.report}`;
  return duplicates ? `cd /tmp && exec ${script} --duplicates --digests` : `cd /tmp && ${script}; s=$?; ${SAY_PEAK}; exit $s`;
}

/** The reading as a check of its own, with no setup, on the cell's own pool as the secrets scan's is. */
export function readingCheck(mode: Findings["mode"]): { file: ChecksFile; check: Check } {
  const { memoryBytes, timeoutMs } = READING_POD[mode];
  const check: Check = {
    name: "code-health",
    run: readingCommand(mode === "change"),
    image: CODE_HEALTH_IMAGE,
    build: null,
    repos: [],
    where: "image",
    on: "schedule",
    lane: null,
    needs: [],
    keep: [],
    key: null,
    shards: null,
    setup: false,
    cellPool: true,
    paths: null,
    handsBack: null,
    report: TREE.report,
    everyMs: null,
    timeoutMs,
    memoryBytes,
    cpuMillis: null,
    env: {},
    services: [],
    mac: null,
  };
  return { check, file: { image: CODE_HEALTH_IMAGE, env: {}, memoryBytes, cpuMillis: null, setup: [], shared: [], keep: [], checks: [check] } };
}

/**
 * Its exits. lizard 1.26.1's own exits (2) are all in lizard.py and its
 * command line, read in its source, and afk's script imports neither, so
 * none is taken: the script exits 4 where lizard's modules won't import
 * from the wheels, 3 where it can't read its list or write its report, and
 * Python exits 1 on an error nothing caught.
 */
export const READING_EXITS: Record<number, string> = {
  1: "afk's script stopped on an error it didn't expect",
  3: "afk's script couldn't read its list or write its report",
  4: "lizard's modules wouldn't import from the wheels",
};

/** How a reading that gave no report ended, in words that follow "the code-health reading". */
export function readingStopped(out: Pick<ReadOutcome, "state" | "exitCode" | "killed" | "room" | "network">): string {
  if (out.killed) return `couldn't finish, as ${out.killed}`;
  if (out.room) return "waited for room in its cell past its bound, and never ran";
  if (out.network) return `couldn't run, on the network: ${out.network}`;
  // A place that couldn't run it says why in its output, which follows these words.
  if (out.state === "error") return "couldn't run";
  if (out.state === "failed") return out.exitCode === undefined ? "failed before it finished" : `stopped with exit ${out.exitCode}${READING_EXITS[out.exitCode] ? `: ${READING_EXITS[out.exitCode]}` : ""}`;
  return `${out.state.replace("_", " ")} before it finished`;
}

/** A reading's findings, or why there are none; `ended`, where its pod ran, is how the pod ended (AFK-10365), which a recorded run takes as its state; `peakBytes`, on a whole reading, is the peak its pod said (AFK-11278). */
export type Reading = { findings: Findings; head: string; base: string | null; peakBytes?: number | null } | { failed: string; ended?: ReadOutcome["state"] };

/**
 * Read `head` against `base` (the merge base) or, where `base` is null, the
 * repo at `head` whole, in `clone`, at `place`. `ctx` is what a check of
 * the repo there runs with; its tree is the reading's own. `opts.row`, where
 * a run is recorded, is the row its pod's notes and wait for room go to.
 */
export async function readCodeHealth(place: CheckPlace, ctx: Omit<CheckContext, "tree" | "sha">, head: string, base: string | null, opts: ReadMounts = {}): Promise<Reading> {
  const mode: Findings["mode"] = base === null ? "whole" : "change";
  let built;
  try {
    built = await readingTree(ctx.clone, head, base);
  } catch (e) {
    return { failed: `the hub couldn't build the reading's tree: ${(e as Error).message}` };
  }
  if (!built) return { findings: { mode, functions: [], files: [], duplicates: [], read: { files: 0, functions: 0, newOrChanged: 0, alreadyPast: 0 }, unread: [] }, head, base };
  const { file, check } = readingCheck(mode);
  let out: ReadOutcome;
  try {
    out = await place.readReport({ ...ctx, sha: head, tree: { sha: built.tree, dir: "" } }, file, check, opts);
  } catch (e) {
    return { failed: `the code-health reading couldn't run: ${(e as Error).message}` };
  }
  if (out.state !== "passed" || !out.report || "missing" in out.report) {
    const why = out.state === "passed" ? `gave no report (${out.report && "missing" in out.report ? out.report.missing : "none came back"})` : readingStopped(out);
    return { failed: `the code-health reading ${why}:\n${tail(out.output, 3000)}`, ended: out.state };
  }
  const report = await readReport(out.report.text);
  if ("garbled" in report) return { failed: `the code-health reading's report isn't one the hub reads: ${report.garbled}` };
  const findings = await findingsOf(report, mode, built.changed);
  findings.unread.push(...built.unread);
  return finished(findings, head, base, out.output);
}

/** A reading that finished: a whole one keeps the peak its pod said (AFK-11278), a change's says none. */
function finished(findings: Findings, head: string, base: string | null, output: string): Reading {
  return base === null ? { findings, head, base, peakBytes: peakOf(output) } : { findings, head, base };
}
