import { listAllProducts } from "./store/bound/products";
import { installStandIn } from "./store/bound/release-builds";
import type { InstallStandIn } from "./store/release-builds";
import { bareRepoPath } from "./git-remote";
import { isPlatformProduct } from "./history/reach";
import { DECIDER_MS, holdsCommit, onAfkMain, readAfkMain, type AfkMain, type RepoCopy } from "./install-decider";

/**
 * An install wait's commit, judged against afk's main (AFK-11130), and the
 * words a commit off it turns into. `install-decider.ts` reads git; this
 * module finds the copies it reads, whatever product the waiting todo is
 * on, looks up what a sha off main names in the store, and words it.
 *
 * `wait_for`'s `install` and `checkedAwait` (add_todo, update_todo) refuse
 * a commit off main when it is set and store a full sha; the park sweep
 * meets a parked Do's stored one as impossible, and the await sweep marks a
 * Backlog todo's, which the Delivery lead's stuck walk lists at once. Each
 * reads main once, after listing what it judges, through one `installJudge`.
 */

/** afk itself, the platform's product, where this board has it. */
async function afkProduct() {
  return (await listAllProducts()).find((p) => isPlatformProduct(p) && p.status === "active") ?? null;
}

/** A repo of afk's as the decider reads it, or null where afk has no such repo here. */
function copyOf(afk: NonNullable<Awaited<ReturnType<typeof afkProduct>>>, name: string): RepoCopy | null {
  const repo = afk.repos.find((r) => r.name === name);
  return afk.slug && repo ? { bare: bareRepoPath(afk.slug, name), checkout: repo.localPath } : null;
}

/**
 * Where afk's history is read (AFK-8923): the bare copy on afk's remote,
 * never the workspace checkout the lander moves, since it mirrors main and
 * has no origin, so a fetch there writes nothing a landing reads.
 */
export async function afkBare(): Promise<string[]> {
  const afk = await afkProduct();
  const copy = afk && copyOf(afk, "afk");
  return copy ? [copy.bare] : [];
}

/** What a sha off afk's main is: what the store says it names, an afk-deploy commit no release names, a commit afk holds off main, or none. */
export type OffMain = { hex: string } & (InstallStandIn | { kind: "deploy_repo" | "branch" | "none" });

/** The sha an install wait names, as its words name it: as given where it is short, its first eight digits where it is full. */
function named(hex: string): string {
  return hex.length === 40 ? hex.slice(0, 8) : hex;
}

/**
 * The one set of words for an install wait on a commit off afk's main
 * (AFK-11130): the refusal `wait_for` and `update_todo`'s `wait` give, and
 * the why the park sweep's revival and the Delivery lead's stuck item give
 * for one already standing. Each says the sha, that no install of afk will
 * carry it, and what to wait on instead. They reach agents alone: a screen
 * shows its fixed line from `wait-kinds.ts`.
 */
export function installWaitWords(found: OffMain, as: "refusal" | "why"): string {
  const sha = named(found.hex);
  const carried = "sha" in found ? found.sha.slice(0, 7) : "";
  const what = {
    build: `${sha} is the id of a release build of afk, not an afk commit: that build carries afk ${carried}`,
    delivery: `${sha} is the id of a delivery of afk, not an afk commit: it installed afk ${carried}`,
    deploy: `${sha} is an afk-deploy commit, not an afk commit: it names the release of afk ${carried}`,
    landed: `${sha} is a branch head, which the lander landed on afk's main as ${carried}`,
    deploy_repo: `${sha} is an afk-deploy commit, not an afk commit`,
    branch: `${sha} is a commit on no main of afk's: a pushed branch lands rebased, under another sha`,
    none: `${sha} is no commit of afk's`,
  }[found.kind];
  const instead = carried
    ? `wait on install ${carried} instead`
    : found.kind === "deploy_repo"
      ? "a wait on afk-deploy is wait_for's `delivery`, naming the target and the commit, instead"
      : found.kind === "branch"
        ? "wait on install of the commit `land` returned instead"
        : "name the commit of afk's main an install must carry instead";
  return as === "refusal"
    ? `${what}, so no install of afk will ever carry it. An install wait names a commit on afk's main: ${instead}.`
    : `${what}, so no install of afk will ever carry it: ${instead}`;
}

/** An install wait's commit, judged: on afk's main by its full sha, off it with its words, or unknown, which refuses and marks nothing. */
export type InstallVerdict = { state: "on"; sha: string } | { state: "off"; refusal: string; why: string } | { state: "unknown" };

export interface InstallJudge {
  judge: (commit: string) => Promise<InstallVerdict>;
}

/**
 * A judge for one read of afk's main: the copies are found and main read at
 * the first `judge`, so after the reader has listed what it judges, and that
 * one read serves every `judge` after it. `boundMs` bounds each git read.
 */
export function installJudge(opts: { boundMs?: number } = {}): InstallJudge {
  const boundMs = opts.boundMs ?? DECIDER_MS;
  let read: Promise<{ productId: string; main: AfkMain; deploy: RepoCopy | null } | null> | null = null;
  const once = () =>
    (read ??= (async () => {
      const afk = await afkProduct();
      const copy = afk && copyOf(afk, "afk");
      if (!afk || !copy) return null;
      const main = await readAfkMain(copy, boundMs);
      return main ? { productId: afk.id, main, deploy: copyOf(afk, "afk-deploy") } : null;
    })());
  return {
    judge: async (commit) => {
      const hex = commit.trim().toLowerCase();
      const at = await once();
      const answer = at && (await onAfkMain(at.main, hex, boundMs));
      if (!at || !answer) return { state: "unknown" };
      if (answer.on) return { state: "on", sha: answer.sha };
      const found = await offMain(at, hex, answer.resolved, boundMs);
      return { state: "off", refusal: installWaitWords(found, "refusal"), why: installWaitWords(found, "why") };
    },
  };
}

/** What a sha off afk's main is, looked up only now git has said no: in the store first, then in afk-deploy's copy where it resolved as nothing in afk's. */
async function offMain(at: { productId: string; deploy: RepoCopy | null }, hex: string, resolved: boolean, boundMs: number): Promise<OffMain> {
  const standIn = await installStandIn(at.productId, hex);
  if (standIn) return { hex, ...standIn };
  if (resolved) return { hex, kind: "branch" };
  return { hex, kind: at.deploy && (await holdsCommit(at.deploy, hex, boundMs)) ? "deploy_repo" : "none" };
}
