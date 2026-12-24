/**
 * How the line, not a check, ends a check's pod (AFK-4200), and what a run
 * that ended so says: lost with its cell's agent, its node, its tree or its
 * image, run again once, and lost a second time. Moved out of `cell.ts`
 * whole (AFK-15005), which imports it; it never imports `cell.ts`.
 */
import type { CheckPodEnd, CheckResult } from "../cells/types";
import { isLostTask } from "../dial-out/mailbox";
import type { MacServices } from "./mac";
import { networkFailure, tail, type CheckOutcome } from "./shared";

/** A run a server that restarted left in its cell, which its cell can't join (AFK-4042): it ends lost, and runs again. */
export class AdoptLost extends Error {}

/** Why a cell's agent refuses to join a pod that checked another candidate's tree (`adoptCheck`'s `otherTree`). */
export const OTHER_TREE = "it checked another tree than this run's";

/** What a landing's check no node took before its deadline says, after its cell's words (AFK-14834). */
export const UNPLACED_NOTE = "[afk] no node in its cell had room for its pod before its deadline, so it never ran: no failure of the change";

/**
 * A record run no node took before its deadline (AFK-12806): lost to the
 * line rather than its own failure, as a pod the line ended is, so its
 * journey's recording waits again once in a row and fails as afk's own loss
 * the second time, since a pod no node can ever take never clears.
 */
const lostIfUnplaced = (r: object): Pick<CheckOutcome, "lineLost"> => ("unplaced" in r && r.unplaced ? { lineLost: { why: "no node took its pod before its deadline", oom: false } } : {});

/** A run its cell's agent lost when it restarted, and couldn't join after (AFK-4200): it ends lost to the line, and runs again once, unless `last`, which isn't run again (AFK-8597). `network` is the line of a tree fetch the network failed (AFK-5846). */
export class LineLost extends Error {
  constructor(message: string, readonly network?: string, readonly last?: boolean) {
    super(message);
  }
}

/** How many times an ask again is made where an agent's restart loses that too (AFK-4200). */
const ASK_AGAIN_TRIES = 6;

/** How long between them, past the grace a going agent polls in: settable, so a test needn't wait it out. */
const askAgainMs = () => Number(process.env.AFK_CHECK_ASK_AGAIN_MS) || 10_000;

/**
 * An adopt asked of a cell whose agent restarted (AFK-4200), asked again
 * where a restart loses it too: a roll hands the ask to the agent that is
 * going as readily as to the one that came, and the one going drops it. Past
 * `ASK_AGAIN_TRIES` the run is lost to the line.
 */
export async function askAgain<T>(ask: () => Promise<T>): Promise<T> {
  for (let tried = 1; ; tried++) {
    try {
      return await ask();
    } catch (e) {
      if (!isLostTask(e)) throw e;
      if (tried >= ASK_AGAIN_TRIES) throw new LineLost(`its cell's agent restarted while it ran, and lost each of ${ASK_AGAIN_TRIES} asks to join its pod: ${(e as Error).message}`);
      await new Promise((resolve) => setTimeout(resolve, askAgainMs()));
    }
  }
}

/** A memory size as a checks file writes one: `3.5g`, `512m`. */
const memoryWords = (bytes: number) => (bytes >= 1024 ** 3 ? `${Number((bytes / 1024 ** 3).toFixed(2))}g` : `${Math.round(bytes / 1024 ** 2)}m`);

/** A Mac run's outcome, lost where the line ended its services' pod under it (AFK-12688), so it runs again once: a landing's check, or a journey's recording (AFK-12777). */
export function heldLost<T extends Pick<CheckOutcome, "state" | "output" | "lineLost">>(services: MacServices, ran: T): T {
  const lost = ran.state === "passed" || ran.state === "stopped" ? null : services.lost?.();
  return lost ? { ...ran, state: "interrupted", output: `${ran.output}\n[afk] lost to the line: ${lost.why}`, lineLost: lost } : ran;
}

/**
 * A record run's end where its recording never reached the hub (AFK-3519).
 * Where the line ended its pod (AFK-13468), a pod removed, evicted,
 * preempted or lost with its node is lost to the line, for its caller to run
 * again or count as lost, as a landing's check is (AFK-4200); one killed at
 * its memory limit keeps the run's own end, saying so. Otherwise it keeps its
 * own end, lost only where no node took its pod (AFK-12806).
 */
export function recordUnheard<R extends { state: CheckOutcome["state"] }>(r: R, said: string, podEnd: CheckPodEnd | undefined): Pick<CheckOutcome, "state" | "output" | "lineLost"> {
  const lost = podEnd && r.state !== "passed" ? podEndWords(podEnd) : null;
  if (!lost) return { state: r.state, output: said, ...lostIfUnplaced(r) };
  return lost.oom ? { state: r.state, output: said, lineLost: lost } : { state: "interrupted", output: tail(`${said}\n[afk] lost to the line: ${lost.why}`), lineLost: lost };
}

/**
 * A run's end where the line, not its check, ended it, or null. A
 * landing's pod no node took before its deadline (AFK-14834) never ran, so it
 * ends `room`, as a wait past its bound for quota does, whatever end its pod
 * was given; any other run's keeps its cell's error. Otherwise a pod the line
 * ended (AFK-4200) ends lost, saying why, and a landing runs it again once.
 */
export function lineEnded(r: { state: CheckOutcome["state"]; podEnd?: CheckPodEnd; unplaced?: boolean }, o: { name: string; output: string; landing: boolean }): CheckOutcome | null {
  if (o.landing && r.unplaced) return { name: o.name, state: "error", output: tail(`${o.output}\n${UNPLACED_NOTE}`), room: true };
  if (!r.podEnd || r.state === "passed") return null;
  const lost = podEndWords(r.podEnd);
  return { name: o.name, state: "interrupted", output: tail(`${o.output}\n[afk] lost to the line: ${lost.why}`), lineLost: lost };
}

/** How the line ends a held pod under its Mac job that loses the run (AFK-12688): never the removal its check-stop makes. */
export const HELD_LOST = new Set<CheckPodEnd["reason"]>(["evicted", "preempted", "node_lost"]);

/** How the line ended a Mac check's held pod (AFK-12688), in words as for any check's pod, naming it its services'. */
export function heldLostWords(end: CheckPodEnd): { why: string; oom: boolean } {
  const words = podEndWords(end);
  return { ...words, why: words.why.replace(/^its /, "its services' ") };
}

/** How the line ended a check's pod (AFK-4200), in words, and whether it was a kill at its limit. */
export function podEndWords(end: CheckPodEnd): { why: string; oom: boolean } {
  if (end.reason === "oom_killed") {
    const limit = end.limitBytes ? ` of ${memoryWords(end.limitBytes)}` : "";
    return { why: `its ${end.container ?? "check"} was killed at its memory limit${limit}`, oom: true };
  }
  const words: Record<Exclude<CheckPodEnd["reason"], "oom_killed">, string> = {
    evicted: "its pod was evicted from its node",
    preempted: "its pod was preempted for another",
    node_lost: "its pod was lost with its node",
    deleted: "its pod was removed before it finished (a node drained, or deleted under it)",
  };
  return { why: words[end.reason], oom: false };
}

/**
 * A pod whose fetch of the candidate's tree failed on the network (AFK-5846),
 * as its cell answers it, with the tree's log after: lost to the line, as a
 * pod refused while the agent restarts is, so the landing runs it once more,
 * and a journey's recording waits again once (AFK-14722).
 * Beside the network's words every step is read for, busybox wget's
 * `error getting response`, a connection closed before any answer (AFK-9552):
 * read here alone, since a suite's own wget can print it against a service
 * the change broke, and the tree is afk's to deliver whatever the change
 * holds. A tree that failed on anything else, a 404 among them, is the run's
 * error, as it came.
 */
export function treeLost(result: Pick<CheckResult, "check" | "error">): LineLost | null {
  if (result.check || !result.error?.startsWith(TREE_UNREACHED)) return null;
  const log = result.error.slice(TREE_UNREACHED.length).replace(/^:\s*/, "");
  const network = networkFailure(log) ?? log.match(TREE_NO_RESPONSE)?.[0].trim() ?? null;
  return network ? new LineLost(`its pod couldn't fetch the candidate's tree, on the network: ${network}`, network) : null;
}

/** How busybox wget says the connection closed before an answer came, with any reason after it. */
const TREE_NO_RESPONSE = /wget: error getting response.*/;

/**
 * A pod one of whose images didn't pull from its cell's registry (AFK-6315),
 * as its cell's agent names it stuck: lost to the line, as a tree the network
 * failed is, so the landing runs it once more, and a journey's recording
 * waits again once (AFK-14722). A pull the base's checks file
 * makes too is the line's, carried as `network` so a second such loss ends
 * the landing on the network. A pull only a held landing's branch declares
 * (AFK-10003, `branchImage`) is the change's: it runs again once too, since
 * a new image is the one its cell's Zot syncs on demand at its first pull,
 * but carries no `network`, so a second such loss fails the landing on the
 * change, naming the image. An image that can't be named
 * (`InvalidImageName`) stays the run's error, since no second run pulls it.
 */
export function pullLost(result: Pick<CheckResult, "check" | "error">, branchImage: (container: string) => string | null = () => null): LineLost | null {
  const stuck = result.check ? null : result.error?.match(PULL_STUCK);
  if (!stuck) return null;
  const own = branchImage(stuck[1]);
  if (own) return new LineLost(`its ${stuck[1]} image ${own}, which your branch declares and the base's checks file doesn't, didn't pull from its cell's registry: ${result.error}`);
  // Whole: the agent already cut the kubelet's words after the image they name.
  return new LineLost(`its ${stuck[1]} image didn't pull from its cell's registry: ${result.error}`, result.error!);
}

/** How a cell's agent names a container whose image won't pull (`stuck` in cell-agent/templates.mts). */
const PULL_STUCK = /^([\w-]+): (?:ErrImagePull|ImagePullBackOff): /;

/** What a check run again after the line ended its last says first (AFK-4200). */
export const ranAgainNote = (before: { why: string }) => `[afk] run again: its last run was lost to the line, as ${before.why}`;

/**
 * A check the line ended a second time (AFK-4200): the landing fails, naming
 * both ends. Killed at its limit twice, it ends `failed`, as a change that
 * outgrew its memory, and says so in `killed` (AFK-2586); any other second
 * end stays lost, which fails it too.
 */
export function lostTwice(o: CheckOutcome, before: { why: string; oom: boolean }): CheckOutcome {
  const now = o.lineLost!;
  const note = `[afk] lost to the line a second time, so the landing fails: first ${before.why}; then ${now.why}`;
  const { lineLost: _, ...rest } = o;
  // A tree the network failed a second time is the network's, so the landing ends as it (AFK-5846).
  const killed = before.oom && now.oom ? { killed: `${now.why}, as on its first run` } : {};
  return { ...rest, ...killed, state: before.oom && now.oom ? "failed" : "interrupted", output: tail(`${ranAgainNote(before)}\n${o.output}\n${note}`), ...(now.network ? { network: now.network } : {}) };
}

/** What a cell's agent says of a pod that never got the candidate's tree. */
export const TREE_UNREACHED = "the candidate's tree did not reach the pod";

/**
 * An answer a cell joined or kept across a restart with nothing of the pod's
 * own (AFK-5702): no setup or check result, no error and no end the line
 * gave it. Such a pod ended before its check, most likely on what lived only
 * in the restarted server or agent, so nothing in it is the change's.
 */
export const endedUnheard = (r: Pick<CheckResult, "setup" | "check" | "error" | "podEnd">) => !r.setup && !r.check && !r.error && !r.podEnd;

/** What a run whose pod ended unheard across a restart says of it (AFK-5702). */
export const UNHEARD = "its pod ended before its check ran, and its cell said nothing of why";
