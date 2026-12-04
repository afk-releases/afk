import { listProducts } from "./store/bound/products";
import { rangeReviewsTo } from "./store/bound/range-cover";
import { rangeReviewsFor } from "./store/bound/range-reviews";
import { reviewedRanges, verifiedSummary } from "./delivery/chain";
import { run, tool } from "./delivery/exec";
import { bareOf, commitsBetween, isAncestor, releaseReviewRange, type RangeCommit } from "./delivery/verdicts";
import { judgeRange, rangeReads, type JudgedCommit } from "./delivery/verified";
import type { RangeReview } from "./domain/chrome-status";
import type { Product } from "./domain/products";
import type { ReleaseEvidence } from "./domain/releases";
import { coveringReview, rangeLine } from "./delivery/range-gate";
import { claimRangeReview } from "./range-review";
import { keep, KEPT_MAX_MS, KEPT_WAIT_MS, refreshKept, type Kept } from "./releases-kept";
import { log } from "./log";
import { mainRefOf } from "./main-ref";

/**
 * Install now's evidence (AFK-1143; decision 9 of AFK-988's plan: "for afk
 * itself, Install now is the user's sign-off, with the same evidence
 * shown"). The release range — what this server runs up to what Install now
 * would install — read as a chain step naming `verified` and `range` reads
 * its range (AFK-1751): how each commit is verified, and the release
 * Verify's line over the whole. Nothing here refuses: Install now stays the
 * user's act, made with this in front of them.
 *
 * The range moves at every landing, so its release Verify isn't asked on
 * every read, as a chain step's is when it is evaluated: the release review
 * sweep asks one a day (`release-review-sweep.ts`), and Review now asks one
 * at once. Where the newest stops short of the tip, the line says how far it
 * read.
 *
 * A hub's Install now is its hub chain's delivery, whose step carries the
 * journey gates (AFK-3636), so nothing here reads them.
 */

/** The target Install now's release Verifies are asked for, as a range review names its target. */
export const INSTALL_NOW_TARGET = "install-now";
/** The chain name they carry: Install now is in no chain. */
const INSTALL_NOW_CHAIN = "afk's release";

interface RangeRead {
  product: Product;
  repo: string;
  git: string;
  /** Null for `to` alone. */
  from: string | null;
  range: RangeCommit[];
  judged: JudgedCommit[];
}

/** `known` is a caller's read of the product, so a look that has one lists products no second time (AFK-3924). */
async function releaseProduct(known?: Product | null): Promise<{ product: Product; repo: string; from: string } | null> {
  const range = releaseReviewRange();
  if (!range) return null;
  const product = known?.slug === range.slug ? known : (await listProducts("active")).find((p) => p.slug === range.slug);
  if (!product?.repos.some((r) => r.name === range.repo)) return null;
  return { product, repo: range.repo, from: range.from };
}

/** A range of a product's repo, judged as the `verified` gate judges one. */
async function readRange(product: Product, repo: string, git: string, from: string | null, range: RangeCommit[]): Promise<RangeRead> {
  const tips = new Map(range[0] ? [[repo, { git, tip: range[0].sha }]] : []);
  return { product, repo, git, from, range, judged: await judgeRange(product.id, repo, git, range, tips) };
}

const FULL_SHA = /^[0-9a-f]{40}$/;
const g = globalThis as unknown as { __afkReleaseFromV1?: Map<string, string> };

/**
 * The running version as a full sha, asked of git once per process and
 * kept only where git answered (AFK-2109): the version is a short sha, and
 * `isAncestor` keeps only answers between full ones. On `globalThis`, since
 * the routes and the clocks are bundled apart.
 */
async function fullFrom(git: string, from: string): Promise<string> {
  if (FULL_SHA.test(from)) return from;
  const known = (g.__afkReleaseFromV1 ??= new Map());
  const key = `${git}\n${from}`;
  const had = known.get(key);
  if (had) return had;
  const r = await run(tool("git"), ["rev-parse", "--verify", "--quiet", `${from}^{commit}`], { cwd: git });
  const sha = r.stdout.trim();
  if (!r.ok || !FULL_SHA.test(sha)) return from;
  known.set(key, sha);
  return sha;
}

/** The release range to `to`, judged; null where this server isn't a release of a product on its board. */
async function readRelease(to: string | null, known?: Product | null): Promise<RangeRead | null> {
  const ctx = await releaseProduct(known);
  if (!ctx || !to) return null;
  const { product, repo } = ctx;
  const git = await bareOf(product, repo);
  const from = await fullFrom(git, ctx.from);
  // The release check reads origin, which can be a moment ahead of afk's own copy: read to its main then.
  const range = await commitsBetween(git, from, to, null).catch(async (e) => {
    const main = await mainRefOf(git);
    if (!main) throw e;
    return commitsBetween(git, from, main, null);
  });
  return await readRange(product, repo, git, from, range);
}

/** The evidence for installing `to`, or null where this server isn't a release of a product on its board. */
export async function releaseEvidence(to: string | null, known?: Product | null): Promise<ReleaseEvidence | null> {
  const r = await readRelease(to, known);
  if (!r) return null;
  return await rangeEvidence(r, { target: INSTALL_NOW_TARGET, chain: INSTALL_NOW_CHAIN });
}

/**
 * Any range's evidence, read as Install now's is: a move on Releases
 * (AFK-1660) lists what it carries this way, between the version a place
 * runs and the next. `from` null reads only `to` itself. Its range line is
 * whatever release Verify of the move's chain covers it, any chain's for a
 * target in none, which has no range gate (AFK-2348); nothing here asks for
 * one.
 */
export async function commitRangeEvidence(product: Product, chain: string | null, repo: string, from: string | null, to: string): Promise<ReleaseEvidence> {
  const git = await bareOf(product, repo);
  const range = await commitsBetween(git, from, to, null);
  return await rangeEvidence(await readRange(product, repo, git, from, range), { target: null, chain });
}

/** A move's range as kept: its evidence, or why git couldn't read it. */
export type RangeReading = { evidence: ReleaseEvidence } | { failed: string };

/**
 * What a range's evidence read of the store, as one string: the landings and
 * past verdicts at its commits (`rangeReads`), and the release Verifies of
 * the chain to its tip, which `coveringReview` reads. Its git is keyed by
 * commits, so this is the whole of what a kept range stands on.
 */
async function commitRangeReads(productId: string, chain: string | null, repo: string, evidence: ReleaseEvidence): Promise<string> {
  const commits = evidence.commits;
  const range = await rangeReads(productId, {
    repo,
    shas: commits.map((c) => c.sha),
    judged: commits.filter((c) => c.how !== "do" && c.how !== "export").map((c) => c.sha),
  });
  const tip = commits[0]?.sha;
  const reviews = tip ? await rangeReviewsTo(productId, repo, tip, chain) : [];
  return JSON.stringify([range, reviews.map((x) => JSON.stringify(x)).sort()]);
}

/**
 * A move's range on Releases (AFK-2331), kept as Install now's is: by the
 * product, the repo and the commits at either end, which never change, so
 * a second look runs no git and judges nothing again. It is read again when
 * what it read of the store changes, or after 15 minutes. A read git failed
 * is kept as its words for a minute, so the sheet says why rather than that
 * it is still reading, and only git's whole answer stands longer.
 */
export function keptCommitRangeEvidence(product: Product, chain: string | null, repo: string, from: string | null, to: string, waitMs = KEPT_WAIT_MS): Promise<Kept<RangeReading> | null> {
  return keep<RangeReading>(
    {
      // Two chains' rows can share a repo and both ends, and each reads its own chain's reviews.
      key: `range:${product.id}:${chain ?? ""}:${repo}:${from ?? ""}:${to}`,
      ttlMs: SHORT_TTL_MS,
      ttlOf: (r) => ("evidence" in r ? KEPT_MAX_MS : SHORT_TTL_MS),
      read: () =>
        commitRangeEvidence(product, chain, repo, from, to).then(
          (evidence): RangeReading => ({ evidence }),
          (err): RangeReading => ({ failed: (err as Error).message.slice(0, 200) }),
        ),
      still: async (r) => ("evidence" in r ? commitRangeReads(product.id, chain, repo, r.evidence) : ""),
    },
    waitMs,
  );
}

/** The ranges a release Verify of this one reads, with the commits no Verify read at their Do. */
function reviewedOf(r: RangeRead) {
  return reviewedRanges([{ repo: r.repo, from: r.from ?? `${r.range[0].sha}^`, to: r.range[0].sha, range: r.range }], new Map([[r.repo, r.judged]]));
}

/** Release Verifies asked for `target` that are queued or running. */
const underWay = (asked: RangeReview[]) => asked.find((x) => x.state === "queued" || x.state === "running") ?? null;

/**
 * A range's evidence, its line read from the release Verifies of `chain`
 * (any chain's where null), and with a `target`, that target's under way.
 * Install now's line names no chain or target, which are always its own.
 */
async function rangeEvidence(r: RangeRead, of: { target: string | null; chain: string | null }): Promise<ReleaseEvidence> {
  const { product, repo, git, from, range, judged } = r;
  const n = `${range.length} commit${range.length === 1 ? "" : "s"}${from ? ` since ${from.slice(0, 7)}` : ""}`;
  const commits = judged.map((c) => ({ sha: c.sha, subject: c.subject, todo: c.todo ?? null, at: c.at, how: c.how, ...(c.note ? { note: c.note } : {}) }));
  if (range.length === 0) return { line: n, range: { label: "range review: nothing to review", met: true }, ok: true, commits, reviewing: false, askable: false };
  const covering = await coveringReview(product.id, of.chain, reviewedOf(r), new Map([[repo, git]]));
  const asked = of.target ? await rangeReviewsFor(product.id, of.target) : [];
  const named = of.target !== INSTALL_NOW_TARGET;
  const live = covering ? null : underWay(asked);
  // The panel shows the line's words alone, never rangeLine's mark for the ops wake sweep (AFK-4489).
  const shown = (l: { label: string; met: boolean; detail?: string[] }) => ({ label: l.label, met: l.met, ...(l.detail ? { detail: l.detail } : {}) });
  const line = covering
    ? shown(rangeLine(covering, n, named))
    : live
      ? shown(rangeLine(live, `${live.ranges[0]?.commits ?? 0} commits to ${live.ranges[0]?.to.slice(0, 7) ?? "its tip"}`, named))
      : await partialLine(git, from, range, asked);
  const reading = (x: RangeReview | null) => !!x && (x.state === "queued" || x.state === "running");
  return { line: `${n}: ${verifiedSummary(judged)}`, range: line, ok: line.met, commits, reviewing: reading(covering) || reading(live), askable: !covering && !live };
}

/**
 * How far a passed release Verify read of a range no review covers: the
 * first of `candidates` (newest first) that passed, ends at one of
 * `range`'s commits (newest first) and started at or before `from`, as the
 * range line's words; null where none did. Install now's line and a
 * release pull request's (`releases.ts`) both read it, each with its own
 * candidates and its own words for none.
 */
export async function passedReach(git: string, from: string | null, range: RangeCommit[], candidates: RangeReview[]): Promise<string | null> {
  for (const x of candidates) {
    const had = x.ranges[0];
    if (x.state !== "passed" || !had) continue;
    const at = range.findIndex((c) => c.sha === had.to);
    if (at < 0 || !from || !(await isAncestor(git, had.from, from))) continue;
    return `range review: a release Verify passed the range to ${had.to.slice(0, 7)}; no release Verify has read ${at === 1 ? "the commit" : `the ${at} commits`} since`;
  }
  return null;
}

/**
 * The range line where no review covers the range: how far the newest
 * passed review of an earlier tip read (`passedReach`); else that none has
 * read the range.
 */
async function partialLine(git: string, from: string | null, range: RangeCommit[], asked: RangeReview[]): Promise<{ label: string; met: boolean }> {
  const reach = await passedReach(git, from, range, asked);
  if (reach) return { label: reach, met: false };
  return {
    label: `range review: no release Verify has read ${range.length === 1 ? "this commit" : `these ${range.length} commits`} yet; one is asked each day, and Review now asks one at once`,
    met: false,
  };
}

/**
 * What Install now's evidence read of the store, as one string (AFK-1672):
 * the landings at its commits, the roles' past verdicts on them, and the
 * release Verifies asked for Install now and of its chain to its tip, through the same
 * helpers the read calls (`rangeReads`, which a kept judgement shares). Its git is keyed by commits, which never change,
 * so this is the whole of what a kept reading stands on (AFK-2109): every
 * field the evidence draws from these rows is in it.
 */
export async function releaseEvidenceReads(evidence: ReleaseEvidence, known?: Product | null): Promise<string> {
  const ctx = await releaseProduct(known);
  if (!ctx) return "";
  const commits = evidence.commits;
  const range = await rangeReads(ctx.product.id, {
    repo: ctx.repo,
    shas: commits.map((c) => c.sha),
    judged: commits.filter((c) => c.how !== "do" && c.how !== "export").map((c) => c.sha),
  });
  const tip = commits[0]?.sha;
  const reviews = [...(await rangeReviewsFor(ctx.product.id, INSTALL_NOW_TARGET)), ...(tip ? await rangeReviewsTo(ctx.product.id, ctx.repo, tip, INSTALL_NOW_CHAIN) : [])];
  return JSON.stringify([range, reviews.map((x) => JSON.stringify(x)).sort()]);
}

/** One that couldn't read its tip, read to main instead, or read nothing, is read again sooner. */
const SHORT_TTL_MS = 60_000;
/** The tag `refreshKept` reads Install now's evidence to `to` afresh by: older tips' readings aren't read again. */
const evidenceTag = (to: string | null) => `release-evidence:${to}`;

const sameSha = (a: string, b: string) => a.startsWith(b) || b.startsWith(a);

/**
 * Install now's evidence for `to`, kept (AFK-1672, AFK-2109): the version
 * panel's GET `/api/release`, Releases' afk row and its move sheet read one
 * reading, by the range from what this server runs to `to`. A look that
 * finds it kept runs no git and no shell; it is read again when main moves
 * (a new `to`), when what it read of the store changes, or once it is old.
 * A look waits up to `waitMs` for a reading on its way, then has the one it
 * had, or null where there is none yet, and the page is nudged once it is in.
 */
export function keptReleaseEvidence(to: string | null, waitMs = KEPT_WAIT_MS, known?: Product | null): Promise<Kept<ReleaseEvidence | null> | null> {
  return keep<ReleaseEvidence | null>(
    {
      key: `release:${process.env.NEXT_PUBLIC_AFK_VERSION ?? ""}:${to}`,
      ttlMs: SHORT_TTL_MS,
      ttlOf: (e) => (e && to && (e.commits.length === 0 || sameSha(e.commits[0].sha, to)) ? KEPT_MAX_MS : SHORT_TTL_MS),
      read: () =>
        releaseEvidence(to, known).catch((err) => {
          log.warn("release", `reading Install now's verdicts failed: ${(err as Error).message}`);
          return null;
        }),
      still: async (e) => (e ? releaseEvidenceReads(e, known) : ""),
      tags: [evidenceTag(to)],
    },
    waitMs,
  );
}

/** After a press that changes it, such as Review now: read the evidence to `to` afresh before answering. */
export function refreshReleaseEvidence(to: string | null): Promise<void> {
  return refreshKept(evidenceTag(to));
}

/**
 * Review now, and the release review sweep's daily ask: a release Verify of
 * Install now's range to `to`, unless one covers it or one is under way,
 * as a claim, so two asks at once start one (AFK-2337). Install now never
 * waits on it.
 */
export async function askReleaseReview(to: string | null, askedBy: string | null = null): Promise<{ asked: boolean; review: RangeReview | null; why?: string }> {
  const r = await readRelease(to);
  if (!r) throw new Error("this server isn't a release of a product on its board, so there is no range to review");
  if (r.range.length === 0) return { asked: false, review: null, why: "Install now would install nothing" };
  const claim = await claimRangeReview(r.product, INSTALL_NOW_TARGET, { chain: INSTALL_NOW_CHAIN, ranges: reviewedOf(r) }, new Map([[r.repo, r.git]]), askedBy, { oneUnderWay: true });
  if (claim.asked) return claim;
  const { review } = claim;
  if (claim.by === "under_way") return { asked: false, review, why: "a release Verify of Install now's range is already under way" };
  return { asked: false, review, why: review.state === "passed" ? "a release Verify already passed this range" : `a release Verify of this range is already ${review.state === "failed" ? "failed: a version carrying its fixes gets its own" : "under way"}` };
}

/** When the newest release Verify asked for Install now was asked, or null: what the daily ask is timed by. */
export async function lastReleaseReviewAt(): Promise<string | null> {
  const ctx = await releaseProduct();
  if (!ctx) return null;
  return (await rangeReviewsFor(ctx.product.id, INSTALL_NOW_TARGET, 1))[0]?.createdAt ?? null;
}
