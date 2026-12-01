import { existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { AFK_COMMITTER, commitDomain, noreplyAt } from "../commit-identity";
import type { ChangeItem } from "../domain/declared-tools";
import type { Product, ProductRepo } from "../domain/products";
import type { PublishTargetSpec } from "../domain/releases";
import { bareRepoPath } from "../git-remote";
import { publishedHeadFor, publishFor } from "../connections/app-routes";
import type { PublicationScan } from "../lander";
import { describeFindings, gitleaksFound, gitleaksStopped } from "../public-guard";
import { AFK_HOME } from "../repo-path";
import { must, run, tool } from "./exec";
import type { DeliveryContext, TargetAdapter } from "./types";
import { MAIN_UNREAD, mainRefOf } from "../main-ref";

/**
 * A public repo, as a delivery (AFK-1652, ADR 0064's sixth kind): a
 * `publish` target. A repo's main lands on afk's own remote and its git of
 * record; the public repo receives it only through a delivery, so every
 * commit it carries has had the chain's verdicts first.
 *
 * The public repo holds a mirror of main, never main's own history
 * (AFK-1045): the record's history from before the first publication stays
 * private. The first publication is one root commit whose tree is main's at
 * the version. Each later one adds, for each commit on main's first-parent
 * line since the last, a commit with that commit's tree, message, author and
 * committer, whose parent is the mirror's last. Every mirrored commit ends
 * with a `Published-from: <sha>` trailer naming the commit it mirrors, which
 * is how the next publication knows where main was published to. The mirror
 * is kept in afk's bare repo at `refs/afk/published/<target>`.
 *
 * - **Evaluate** refuses a version that isn't on the repo's main; a public
 *   branch the mirror didn't write; and a version the last published commit
 *   isn't an ancestor of, which refuses any rollback: a publication can't be
 *   taken back. It runs the public guard over the whole tree at the version
 *   (names, identifiers and gitleaks, as `scan_public` does) and over the
 *   messages of every commit it mirrors (AFK-1465), and refuses on any
 *   finding. The change set is one line, the branch from its head to the
 *   version, with the commits it would mirror under it.
 * - **Execute** writes the mirrored commits in afk's bare repo and pushes the
 *   last to `refs/heads/<branch>`, as afk's App: no `+` and no lease, so
 *   GitHub refuses a non-fast-forward. It never deletes, tags or forces, and
 *   moves the mirror's ref only once the push is taken.
 * - **Verify** reads the branch head back, as the App, and checks it is the
 *   mirror of the version.
 *
 * `stub://owner/repo` is the integration tier's stand-in (and the suite's): a
 * bare repo under afk's home, pushed and read with plain git the same way.
 */

/** How many of a publication's commits its change set lists by name. */
export const LISTED_COMMITS = 200;

/** Where a publication is read and pushed: GitHub as afk's App, or the tier's stand-in. */
interface PublishHost {
  /** `product` is the target's: GitHub is reached through an installation its client holds (AFK-9812). */
  head(spec: PublishTargetSpec, gitDir: string, product: Product): Promise<string | null>;
  push(spec: PublishTargetSpec, sha: string, gitDir: string, product: Product): Promise<void>;
}

const specOf = (ctx: DeliveryContext): PublishTargetSpec => {
  if (ctx.target.spec.kind !== "publish") throw new Error(`${ctx.target.name} is not a publish target`);
  return ctx.target.spec;
};

function repoOf(ctx: DeliveryContext, name: string): ProductRepo {
  const repo = ctx.product.repos.find((r) => r.name === name);
  if (!repo) throw new Error(`${ctx.product.name} has no repo ${name}, which ${ctx.target.name} publishes`);
  return repo;
}

/** The tier's stand-in for a public repo: a bare repo of its own under afk's home. */
export function stubRepoPath(to: string): string {
  const [owner, repo] = to.replace(/^stub:\/\//, "").split("/");
  return path.join(/*turbopackIgnore: true*/ AFK_HOME, "publish-stub", owner, `${repo}.git`);
}

async function stubRepo(to: string): Promise<string> {
  if (process.env.AFK_TIER !== "1" && !process.env.VITEST) throw new Error(`${to} is the integration tier's stand-in for a public repo, and this afk is not the tier`);
  const dir = stubRepoPath(to);
  if (!existsSync(/*turbopackIgnore: true*/ path.join(/*turbopackIgnore: true*/ dir, "HEAD"))) {
    mkdirSync(dir, { recursive: true });
    await must(tool("git"), ["init", "--quiet", "--bare", dir], "making the stand-in public repo", { cwd: path.dirname(dir) });
  }
  return dir;
}

const stubHost: PublishHost = {
  async head(spec) {
    const r = await run(tool("git"), ["rev-parse", "--verify", "--quiet", `refs/heads/${spec.branch}^{commit}`], { cwd: await stubRepo(spec.to) });
    return r.ok && r.stdout.trim() ? r.stdout.trim() : null;
  },
  async push(spec, sha, gitDir) {
    // The same push as GitHub's: no `+`, so git itself refuses a non-fast-forward.
    await must(tool("git"), ["push", "--porcelain", "--no-follow-tags", await stubRepo(spec.to), `${sha}:refs/heads/${spec.branch}`], `publishing ${spec.to} ${spec.branch}`, { cwd: gitDir });
  },
};

const appHost: PublishHost = {
  head: (spec, gitDir, product) => publishedHeadFor(product, spec.to, spec.branch, gitDir),
  push: (spec, sha, gitDir, product) => publishFor(product, spec.to, spec.branch, sha, gitDir),
};

const hostOf = (spec: PublishTargetSpec): PublishHost => (spec.to.startsWith("stub://") ? stubHost : appHost);

type Guard = (ctx: DeliveryContext, repo: ProductRepo, from: string | null, sha: string) => Promise<PublicationScan>;
let guard: Guard = async (ctx, repo, from, sha) => (await import("../lander")).guardPublication(ctx.product, repo, from, sha);

/** The suite's public guard, since the real one runs gitleaks in a container; null for the real one. */
export function setPublishGuardForTests(g: Guard | null): void {
  guard = g ?? (async (ctx, repo, from, sha) => (await import("../lander")).guardPublication(ctx.product, repo, from, sha));
}

/** Why the guard refuses this publication, or null where it found nothing. */
export function guardRefusal(scan: PublicationScan): string | null {
  const why: string[] = [];
  const names = describeFindings(scan.names);
  const identifiers = describeFindings(scan.identifiers);
  const messages = describeFindings(scan.messages);
  if (names.length) why.push(`its tree names another client at ${names.join("; ")}`);
  if (identifiers.length) why.push(`its tree carries an identifier from this product's private repos at ${identifiers.join("; ")}`);
  if (messages.length) why.push(`a commit it carries says so in its message: ${messages.join("; ")}`);
  if (scan.secrets.state !== "passed") {
    // Only gitleaks' finding code is a secret found; any other end stopped it before it read the whole tree (AFK-2586).
    why.push(gitleaksFound(scan.secrets) ? `gitleaks found a secret in its tree:\n${scan.secrets.output.slice(-2000)}` : `gitleaks ${gitleaksStopped(scan.secrets)}, so its tree wasn't read whole for secrets:\n${scan.secrets.output.slice(-2000)}`);
  }
  return why.length ? why.join(", and ") : null;
}

async function isAncestor(gitDir: string, a: string, b: string): Promise<boolean> {
  return (await run(tool("git"), ["merge-base", "--is-ancestor", a, b], { cwd: gitDir })).ok;
}

async function commitsOf(gitDir: string, from: string | null, to: string): Promise<{ count: number; listed: string[] }> {
  const range = from ? `${from}..${to}` : to;
  const count = Number((await must(tool("git"), ["rev-list", "--count", "--first-parent", range], "counting the commits it publishes", { cwd: gitDir })).trim());
  const log = await must(tool("git"), ["log", "--reverse", "--first-parent", "--format=%h %s", range], "listing the commits it publishes", { cwd: gitDir });
  const all = log.split("\n").filter(Boolean);
  const listed = all.length > LISTED_COMMITS ? [...all.slice(-LISTED_COMMITS), `…and ${all.length - LISTED_COMMITS} before them`] : all;
  return { count, listed };
}

/** The trailer each mirrored commit ends with, naming the commit of main it mirrors. */
export const PUBLISHED_FROM = "Published-from";

/** Where afk's bare repo keeps a publish target's mirror of main. */
export const mirrorRef = (target: string) => `refs/afk/published/${target}`;

/** The mirror's last commit, as afk's bare repo holds it; null before the first publication. */
async function mirrorHead(gitDir: string, target: string): Promise<string | null> {
  const r = await run(tool("git"), ["rev-parse", "--verify", "--quiet", `${mirrorRef(target)}^{commit}`], { cwd: gitDir });
  return r.ok && r.stdout.trim() ? r.stdout.trim() : null;
}

/** The commit of main a mirrored commit names in its trailer, or null where it names none. */
export async function publishedFrom(gitDir: string, mirrored: string): Promise<string | null> {
  const r = await run(tool("git"), ["log", "-1", `--format=%(trailers:key=${PUBLISHED_FROM},valueonly,separator=%x20)`, mirrored], { cwd: gitDir });
  const sha = r.ok ? r.stdout.trim() : "";
  return /^[0-9a-f]{40}$/.test(sha) ? sha : null;
}

/** Where the public branch stands: its head, and the commit of main it mirrors, or nothing published yet. */
async function standing(ctx: DeliveryContext, spec: PublishTargetSpec, git: string, repo: ProductRepo): Promise<{ head: string | null; from: string | null }> {
  const head = await hostOf(spec).head(spec, git, ctx.product);
  const mirror = await mirrorHead(git, ctx.target.name);
  if (!head) {
    // Execute builds on the mirror afk holds, so an emptied branch would take the whole mirror again, unread by this delivery.
    if (mirror) {
      throw new Error(
        `${spec.to} ${spec.branch} is empty, but afk has published ${repo.name} to it before (its mirror is at ${mirror.slice(0, 7)}): the public repo was emptied or made again. Nothing is published there; a person decides.`,
      );
    }
    return { head: null, from: null };
  }
  const from = head === mirror ? await publishedFrom(git, head) : null;
  if (!from) {
    throw new Error(
      `${spec.to} ${spec.branch} is at ${head.slice(0, 7)}, a commit ${repo.name}'s main doesn't hold and no publication wrote: something other than a delivery wrote it. Nothing is published over it; a person decides.`,
    );
  }
  return { head, from };
}

/** The commits a publication mirrors, oldest first: main's first-parent line after `from`, or the version alone the first time. */
async function mirroredOf(gitDir: string, from: string | null, to: string): Promise<string[]> {
  if (!from) return [to];
  const out = await must(tool("git"), ["rev-list", "--reverse", "--first-parent", `${from}..${to}`], "listing the commits it mirrors", { cwd: gitDir });
  return out.split("\n").filter(Boolean);
}

/**
 * Write one mirrored commit: `of`'s tree on `parent` (none for the root),
 * with `of`'s message, author and committer, and the trailer naming it. The
 * root is authored and committed by afk instead, dated as `of` was, since no
 * one commit of main's history is what it holds.
 */
async function mirrorCommit(gitDir: string, of: string, parent: string | null): Promise<string> {
  const who = (await must(tool("git"), ["log", "-1", "--format=%an%x00%ae%x00%aI%x00%cn%x00%ce%x00%cI", of], "reading the commit it mirrors", { cwd: gitDir })).replace(/\n$/, "");
  const [an, ae, ad, cn, ce, cd] = who.split("\0");
  let message: string;
  let env: Record<string, string>;
  if (parent) {
    message = await must(tool("git"), ["log", "-1", "--format=%B", of], "reading the message it mirrors", { cwd: gitDir });
    env = { GIT_AUTHOR_NAME: an, GIT_AUTHOR_EMAIL: ae, GIT_AUTHOR_DATE: ad, GIT_COMMITTER_NAME: cn, GIT_COMMITTER_EMAIL: ce, GIT_COMMITTER_DATE: cd };
  } else {
    message = "afk, published from one clean root\n\nIts tree is afk's main as it stood when it was first published. Its history\nbefore then stays private.\n";
    const me = noreplyAt(await commitDomain());
    env = { GIT_AUTHOR_NAME: AFK_COMMITTER, GIT_AUTHOR_EMAIL: me, GIT_AUTHOR_DATE: cd, GIT_COMMITTER_NAME: AFK_COMMITTER, GIT_COMMITTER_EMAIL: me, GIT_COMMITTER_DATE: cd };
  }
  const trailed = await must(tool("git"), ["interpret-trailers", "--if-exists", "addIfDifferent", "--trailer", `${PUBLISHED_FROM}: ${of}`], "naming the commit it mirrors", {
    cwd: gitDir,
    input: message,
  });
  const args = ["commit-tree", `${of}^{tree}`, ...(parent ? ["-p", parent] : []), "-F", "-"];
  return (await must(tool("git"), args, "writing a mirrored commit", { cwd: gitDir, input: trailed, env })).trim();
}

export const publishTarget: TargetAdapter = {
  async evaluate(ctx, recheck) {
    const spec = specOf(ctx);
    const repo = repoOf(ctx, spec.repo);
    const git = bareRepoPath(ctx.product.slug, repo.name);
    const main = await mainRefOf(git);
    if (!main) throw new Error(`${repo.name}: ${MAIN_UNREAD}`);
    if (!(await isAncestor(git, ctx.version, main))) {
      throw new Error(`${ctx.version.slice(0, 7)} is not on ${repo.name}'s main, and only main is published`);
    }
    const { head, from } = await standing(ctx, spec, git, repo);
    if (from === ctx.version) return { items: [], pins: { head: head ?? "" } };
    if (from && !(await isAncestor(git, from, ctx.version))) {
      throw new Error(
        `${spec.to} ${spec.branch} mirrors ${from.slice(0, 7)}, which ${ctx.version.slice(0, 7)} doesn't descend from: a publication only ever moves forward, so nothing published is taken back. Publish a commit after it.`,
      );
    }
    // The confirming call's look at the target reads only where it is: the guard judged this version already.
    if (!recheck) {
      // The first publication carries no commit of main's history, so only its tree is read; later ones read every message they mirror.
      const scan = await guard(ctx, repo, from ?? ctx.version, ctx.version);
      const refused = guardRefusal(scan);
      if (refused) throw new Error(`${ctx.version.slice(0, 7)} isn't published to ${spec.to}: ${refused}. Fix it on main, then publish a commit after the fix.`);
      ctx.log(`the public guard read ${repo.name}'s tree at ${ctx.version.slice(0, 7)}${from ? " and the messages it mirrors" : ""}: nothing found`);
    }
    const detail = from
      ? await (async () => {
          const { count, listed } = await commitsOf(git, from, ctx.version);
          return [`${count} commit${count === 1 ? "" : "s"} mirrored, fast-forward only:`, ...listed];
        })()
      : [`one clean root commit, holding ${repo.name}'s tree at ${ctx.version.slice(0, 7)} and none of its history`];
    const item: ChangeItem = { adapter: "publish", what: spec.branch, where: spec.to, from: head, to: ctx.version, detail };
    return { items: [item], pins: { head: head ?? "" } };
  },

  async execute(ctx) {
    const spec = specOf(ctx);
    const repo = repoOf(ctx, spec.repo);
    const git = bareRepoPath(ctx.product.slug, repo.name);
    // Built on the mirror afk holds, never on whatever the public branch reads now: a branch moved under it refuses the push.
    const last = await mirrorHead(git, ctx.target.name);
    let tip = last;
    for (const of of await mirroredOf(git, last ? await publishedFrom(git, last) : null, ctx.version)) tip = await mirrorCommit(git, of, tip);
    if (!tip || tip === last) return;
    await hostOf(spec).push(spec, tip, git, ctx.product);
    await must(tool("git"), ["update-ref", "-m", `published ${ctx.version}`, mirrorRef(ctx.target.name), tip, ...(last ? [last] : [])], "recording the mirror", { cwd: git });
    ctx.log(`pushed ${repo.name}'s mirror of ${ctx.version.slice(0, 7)} (${tip.slice(0, 7)}) to ${spec.to} ${spec.branch}`);
  },

  async verify(ctx) {
    const spec = specOf(ctx);
    const git = bareRepoPath(ctx.product.slug, repoOf(ctx, spec.repo).name);
    const head = await hostOf(spec).head(spec, git, ctx.product);
    const from = head && head === (await mirrorHead(git, ctx.target.name)) ? await publishedFrom(git, head) : null;
    if (from !== ctx.version) throw new Error(`${spec.to} ${spec.branch} reads ${head?.slice(0, 7) ?? "nothing"} after the push, which doesn't mirror ${ctx.version.slice(0, 7)}`);
    ctx.log(`${spec.to} ${spec.branch} reads ${head!.slice(0, 7)}, the mirror of ${ctx.version.slice(0, 7)}`);
  },
};
