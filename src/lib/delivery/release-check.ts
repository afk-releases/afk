import type { CheckRun } from "../domain/chrome-status";
import type { EvidenceItem } from "../domain/declared-tools";
import type { DeliveryTarget } from "../domain/releases";
import { bareRepoPath } from "../git-remote";
import { imageCommits } from "./image-commits";
import { commitLine, LOST_MAX, type CheckGate, type CommitState } from "./release-check-lines";
import { blobsAt, pinAt, targetSource } from "./source";

export { LOST_MAX };
export type { CheckGate, CommitState };

/**
 * A chain's `check` gate (AFK-11878, P1 of AFK-11815's plan): a step holds
 * until a check of a repo's `.afk/checks.yaml` has passed, run whole with no
 * changed-paths list, at the exact commit of that repo the version runs, at
 * each where the version names two (a hub's script pin and its images'
 * commit). Product-neutral: any chain may name any check of the repo it
 * delivers, or of one its target runs at a pin or builds images from.
 *
 * This module judges, from the runs the store holds (`check_runs` of kind
 * `release`, no landing behind them); `release-check-run.ts` starts a run
 * where a judgement asks for one, and tells what a red or lost run comes to.
 * One run serves every step and chain at its commit, since the runs are
 * keyed by repo, check and commit, never by target.
 */

/**
 * A red run (AFK-11878): the check failed, or was skipped as a check it
 * needs failed at that commit. Either is the code's, so it never runs again
 * there. A run skipped for a need the line lost is recorded as lost
 * instead (`whySkipped` in `release-check-run.ts`), never left skipped, and
 * a skip is red only once decided (`isRed`).
 */
export const RED: ReadonlySet<CheckRun["state"]> = new Set(["failed", "skipped"]);

/** A run the line lost (AFK-11878): no pass and no failure of the code, so it runs again, up to `LOST_MAX` at one commit. */
export const LOST: ReadonlySet<CheckRun["state"]> = new Set(["interrupted", "timed_out", "error", "stopped"]);

/** The gate's evidence key: `check:<repo>/<check>`. */
export const checkKey = (g: CheckGate): string => `check:${g.repo}/${g.check}`;

/** The repos a step's versions run code of: its own, the one its target runs at a pin, and the one it builds images from. */
export function reposRun(target: Pick<DeliveryTarget, "spec">, repo: string): string[] {
  const out = [repo];
  const pinned = targetSource(target)?.repo;
  if (pinned && !out.includes(pinned)) out.push(pinned);
  const images = "images" in target.spec ? target.spec.images?.repo : undefined;
  if (images && !out.includes(images)) out.push(images);
  return out;
}

/**
 * The commits of `repo` the version runs (AFK-11878): the version itself on
 * the chain's own repo, the commit its target's pin names, and each commit
 * its images are built at, once each. A string says why they can't be read,
 * which holds the step.
 */
export async function commitsRun(o: CommitsQuery): Promise<string[] | string> {
  const out = new Set<string>();
  if (o.repo === o.chainRepo) out.add(o.version);
  for (const read of [pinnedCommits, imagesCommits]) {
    const got = await read(o);
    if (typeof got === "string") return got;
    for (const sha of got) out.add(sha);
  }
  return out.size ? [...out] : `${o.target.name} runs no code of ${o.repo}`;
}

/** What `commitsRun` reads: the target and its product, the chain's repo and bare, the version, and the repo asked about. */
interface CommitsQuery {
  slug: string;
  target: Pick<DeliveryTarget, "name" | "spec">;
  chainRepo: string;
  git: string;
  version: string;
  repo: string;
}

/** The commit of `repo` the target's pin names at the version, where it pins that repo. */
async function pinnedCommits({ target, git, version, repo }: CommitsQuery): Promise<string[] | string> {
  const source = targetSource(target);
  if (source?.repo !== repo) return [];
  const pinned = await pinAt(git, source, version);
  return pinned ? [pinned] : `${source.pin} at ${version.slice(0, 7)} names no commit of ${repo}`;
}

/** The commits of `repo` the target's images are built at, as the version's release files name them. */
async function imagesCommits({ slug, target, git, version, repo }: CommitsQuery): Promise<string[] | string> {
  const images = "images" in target.spec ? target.spec.images : null;
  if (images?.repo !== repo) return [];
  const files = [...new Set(Object.values(images.from).map((f) => f.split("#")[0]))];
  const texts = await blobsAt(git, files.map((path) => ({ path, commit: version })));
  try {
    return Object.values(await imageCommits((file) => texts.get(`${version}:${file}`) ?? null, images.from, bareRepoPath(slug, repo), repo));
  } catch (e) {
    return (e as Error).message;
  }
}

/** Worst first: what a gate over several commits reads as. */
const ORDER: CommitState["kind"][] = ["failed", "lost", "none", "room", "running", "passed"];

/**
 * One commit's runs, newest first, read as the gate reads them: a pass
 * meets it; a run under way, or waiting for room, is under way; a red run,
 * failed or skipped for a need that failed, holds it and never runs again at
 * that commit; otherwise what the line
 * lost counts toward `LOST_MAX`, and fewer ask for a run again.
 */
export function commitState(runs: readonly CheckRun[]): CommitState {
  const passed = runs.find((r) => r.state === "passed");
  if (passed) return { kind: "passed", run: passed };
  const running = runs.find((r) => r.state === "running" || undecidedSkip(r));
  if (running) return { kind: running.waitsFor === "room" ? "room" : "running", run: running };
  const failed = runs.find(isRed);
  if (failed) return { kind: "failed", run: failed };
  const lost = runs.filter((r) => LOST.has(r.state));
  return lost.length ? { kind: "lost", lost } : { kind: "none" };
}

/**
 * A skipped run whose why isn't read yet (AFK-11878): the place finishes the
 * gated check `skipped` as soon as a need ends, and `whySkipped` decides it
 * after, marking a red one with its failing files (none) or rewriting a lost
 * one. Until then it reads as under way, never red; one a restart left
 * undecided the release gate's sweep reads as lost (`settleSkips`).
 */
export const undecidedSkip = (r: CheckRun): boolean => r.state === "skipped" && r.failedFiles == null;

/** A red run: failed, or skipped for a need that failed, once that is decided. */
export const isRed = (r: CheckRun): boolean => r.state === "failed" || (r.state === "skipped" && r.failedFiles != null);
/** What judging the gate found: its line, and the commits it asks a run at. */
export interface CheckJudged {
  item: EvidenceItem;
  /** Commits with no run under way, passed or failed, and fewer than `LOST_MAX` lost: what an evaluation starts a run at. */
  ask: string[];
}

/**
 * The gate's line over the commits the version runs (AFK-11878): met once a
 * run passed at each; its label the worst commit's line, and every commit's
 * line beneath where there are several. A line a run is asked for stands
 * until an evaluation starts it (`untilReevaluated`), as the range review's
 * does. A Production approver may override it, as any gate.
 */
export function checkJudged(g: CheckGate, commits: string[] | string, runs: readonly CheckRun[]): CheckJudged {
  const key = checkKey(g);
  if (typeof commits === "string") return { item: { key, label: `Whole ${g.check} can't be judged: ${commits}`, met: false, overridable: true }, ask: [] };
  const states = commits.map((sha) => ({ sha, s: commitState(runs.filter((r) => r.sha === sha)) }));
  const worst = [...states].sort((a, b) => ORDER.indexOf(a.s.kind) - ORDER.indexOf(b.s.kind))[0];
  const ask = states.filter(({ s }) => s.kind === "none" || (s.kind === "lost" && s.lost.length < LOST_MAX)).map(({ sha }) => sha);
  const met = states.every(({ s }) => s.kind === "passed");
  const item: EvidenceItem = { key, label: commitLine(g, worst.sha, worst.s), met, overridable: true };
  if (states.length > 1) item.detail = states.map(({ sha, s }) => commitLine(g, sha, s));
  if (ask.length) item.untilReevaluated = true;
  return { item, ask };
}

