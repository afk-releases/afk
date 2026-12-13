import { getSetting, setSetting } from "./store/bound/settings";
import { SOAK_SETUP_SETTING, type SoakBuild, type SoakSetup } from "./domain/chrome-status";
import type { Waiting } from "./soak-build-verdict";
import { soakSetupProduct } from "./soak-build-source";

/**
 * A staging hub's run of afk's own setup as the board keeps it (AFK-14021,
 * `soak-setup.ts`): the kept run, whether it holds the board's build of the
 * same commit (`soak-build.ts`), which reads it without loading the run, and
 * whether the build's BuildKit may still hold the room it needs.
 */

export const sameCommit = (a: string, b: string) => a.length >= 7 && b.length >= 7 && a.startsWith(b.slice(0, 7)) && b.startsWith(a.slice(0, 7));

/** The run's states that stand judged for good. */
export const JUDGED = new Set<SoakSetup["state"]>(["passed", "failed", "unrun"]);

/** The kept run, or null where none is kept or it can't be read. */
export async function readRun(): Promise<SoakSetup | null> {
  const v = await getSetting(SOAK_SETUP_SETTING);
  if (!v) return null;
  try {
    return JSON.parse(v) as SoakSetup;
  } catch {
    return null;
  }
}

export const keepRun = (run: SoakSetup) => setSetting(SOAK_SETUP_SETTING, JSON.stringify(run));

/** Whether the kept run is of `commit` and stands judged. */
function judgedAt(run: SoakSetup | null, commit: string): boolean {
  return !!run && sameCommit(run.commit, commit) && JUDGED.has(run.state);
}

/** How the words open that say the run holds the build, which the build reads to count its hours from the run's end. */
export const SETUP_HOLDS = "waiting for the board's run of afk's setup";

/**
 * Why the board's run of afk's setup at `commit` keeps its build from the
 * cell: the run goes first, and the build waits while it is still to run or
 * under way. Null where it stands judged, or the board runs none.
 */
export async function setupHoldsBuild(commit: string): Promise<string | null> {
  if (!soakSetupProduct()) return null;
  if (judgedAt(await readRun(), commit)) return null;
  return `${SETUP_HOLDS} at ${commit.slice(0, 7)} to end, which goes first, so the two never share staging's room`;
}

/** How long after the board's build ends the open BuildKit may still stand: the agent scales it to zero 20 minutes after its last use, at a look that runs each few minutes. */
export const BUILDKIT_IDLE_MS = 25 * 60_000;

/** Why the open BuildKit may still stand, so a pod would take the room it is held; null where it stands at zero. Pure, for the suite. */
export function buildKitUp(build: SoakBuild | null, at: Date): Waiting | null {
  if (build?.state === "building") return { why: "waiting for the board's build of its release to end, so the open BuildKit stands at zero", cause: "staging" };
  const ended = build?.endedAt ? Date.parse(build.endedAt) : NaN;
  if (!(at.getTime() - ended < BUILDKIT_IDLE_MS)) return null;
  return { why: `waiting for the open BuildKit to stand at zero: the board's build ended at ${build!.endedAt}, under ${BUILDKIT_IDLE_MS / 60_000} minutes ago`, cause: "staging" };
}

/** A fresh run of a commit, waiting to start. */
export function freshRun(product: string, commit: string, at = new Date()): SoakSetup {
  return { product, commit, state: "waiting", why: null, cause: null, tries: 0, since: at.toISOString(), startedAt: null, endedAt: null, pod: null, pods: [], tail: null };
}

/**
 * What a run waits on while a pod the try before this hub's restart asked
 * for may still stand (`podUntil`, kept as the lost try's start, the try's
 * own bound, by which its last pod was asked, and a pod's deadline), or
 * null: that pod runs on in the cell to its own end or its deadline, so the
 * next try's pod waits it out, and the room the BuildKit term holds takes
 * one probe pod at a time. Pure, for the suite.
 */
export function orphanLeft(run: SoakSetup, at: Date): Waiting | null {
  if (!run.podUntil || !(Date.parse(run.podUntil) > at.getTime())) return null;
  return { why: `waiting until ${run.podUntil} for the pod the try before this hub's restart asked for to reach its deadline, so no two stand at once`, cause: "staging" };
}
