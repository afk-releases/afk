import { verdictsFor } from "../store/bound/chains";
import { landingsLandedAt } from "../store/bound/landings";
import { foreignCommitsAmong } from "../store/bound/foreign-commits";
import { pullOf } from "../pull-requests/record";
import { DOCS_REF, EXPORT_DIR } from "../docs-export";
import { type Regenerated } from "../domain/chrome-status";
import { ROLE_LABEL } from "../domain/jobs";
import { type VerifiedHow } from "../domain/releases";
import { run, tool } from "./exec";
import { allFull, keptGit } from "./git-kept";
import { fixLabel, passHolds, type RangeCommit, type RangeTips } from "./verdicts";
import type { ChainReads } from "./chain-reads";

/** A range's commit as the `verified` gate judged it. */
export interface JudgedCommit extends RangeCommit {
  how: VerifiedHow;
  /** For one left to the range review, a standing role fail or hold it carries, which that review weighs. */
  note?: string;
}

const DOCS_PREFIX = `${EXPORT_DIR.split("\\").join("/")}/`;

/** The store's reads of a range's commits, where the judgement hands in none. */
const STORE = { landingsLandedAt, foreignCommitsAmong, verdictsFor };

/**
 * How each of a range's commits is verified (AFK-1749, AFK-1751; T8 and T10
 * of AFK-1676's plan). Main is linear, and every landing fast-forwards it to
 * its `landed_sha`, so the landings that landed at commits in the range cut
 * it into stretches, each ending at its landing's commit.
 *
 * - **`do`**: the landing closing its stretch carries a Verify pass
 *   (`verification_id`) and names the session the commit's own `Afk-Session`
 *   trailer names.
 * - **`export`**: the lander's own export of the store (`s/afk-docs/store`,
 *   no session), alone in its stretch and touching only `docs/store/`. It
 *   copies the store's documents, and a public repo's guard judges it.
 * - **`regenerated`**: the lander's own commit of what a landing's checks
 *   handed back (AFK-2564), known by its landing's record, never by a
 *   trailer a branch could write. Nothing verified it at a Do, so the range
 *   review reads it, as it reads `range`.
 * - **`role`**: a pass a reviewing role recorded before per-commit review
 *   retired (AFK-1751), standing, holding in this range, with no role's
 *   fail or hold beside it. Nothing records one any more; it is history.
 * - **`range`**: anything else, which reached main some other way
 *   (catch_up_main, before AFK-1746, a role's or an exploration's landing),
 *   or carries a standing fail. The step's release Verify reads each of
 *   these as its Do's Verify would have, so `verified` is met only beside
 *   `range`.
 *
 * Where people write main too, on a repo landing through pull requests
 * (AFK-10413, trust AFK-10392), the stretches no longer say whose a commit
 * is. A landing whose row records a pull request earns `do` only for the
 * exact commits its checked merge recorded (`pullRequest.landed`), never
 * for the rest of its stretch; and a commit the record of commits afk
 * didn't land holds is `range`, whatever its trailers say and whichever
 * landing closes its stretch, the mode on or off since. So a copied or
 * forged `Afk-Session` trailer, a person's commit merged in, and a main
 * that isn't a straight line all reach the release Verify.
 */
export async function judgeRange(productId: string, repo: string, git: string, range: RangeCommit[], tips: RangeTips, reads: Pick<ChainReads, "landingsLandedAt" | "foreignCommitsAmong" | "verdictsFor"> = STORE): Promise<JudgedCommit[]> {
  if (range.length === 0) return [];
  const how = new Map<string, VerifiedHow>();
  const landings = await reads.landingsLandedAt(productId, repo, range.map((c) => c.sha));
  const by = new Map(landings.map((l) => [l.landedSha!, l]));
  const inRange = new Set(range.map((c) => c.sha));
  const [sessions, foreign] = await Promise.all([
    landings.some((l) => l.verificationId) ? sessionTrailers(git, range.map((c) => c.sha)) : new Map<string, string>(),
    reads.foreignCommitsAmong(productId, repo, range.map((c) => c.sha)).then((shas) => new Set(shas)),
  ]);
  const exports: string[] = [];
  let stretch: string[] = [];
  for (const c of [...range].reverse()) {
    stretch.push(c.sha);
    const l = by.get(c.sha);
    if (!l) continue;
    if ((l.result?.regenerated as Regenerated | undefined)?.sha === c.sha) how.set(c.sha, "regenerated");
    // A pull request's checked merge names its own commits exactly (AFK-10413): the stretch around them may hold anyone's.
    const own = pullOf(l.result)?.landed?.filter((sha) => inRange.has(sha)) ?? stretch;
    if (l.verificationId && l.sessionId) for (const sha of own) if (sessions.get(sha) === l.sessionId) how.set(sha, "do");
    if (l.sessionId === null && l.ref === DOCS_REF && stretch.length === 1) exports.push(c.sha);
    stretch = [];
  }
  for (const sha of await onlyDocs(git, exports)) how.set(sha, "export");
  for (const sha of foreign) how.delete(sha);
  const rest = range.filter((c) => !how.has(c.sha));
  const notes = new Map<string, string>();
  if (rest.length) {
    const verdicts = await reads.verdictsFor(productId, repo, rest.map((c) => c.sha));
    const of = new Map<string, typeof verdicts>();
    for (const v of verdicts) of.set(v.sha, [...(of.get(v.sha) ?? []), v]);
    for (const c of rest) {
      const vs = of.get(c.sha) ?? [];
      const holds = await Promise.all(vs.map((v) => passHolds(v, tips)));
      if (vs.length && holds.every(Boolean)) {
        how.set(c.sha, "role");
        continue;
      }
      const standing = vs.find((_, i) => !holds[i]);
      if (standing) {
        notes.set(
          c.sha,
          standing.verdict === "pass"
            ? `failed by ${ROLE_LABEL[standing.role]}: ${standing.replacedNote ?? standing.note} (its fix ${fixLabel(repo, standing.fixedBy!)} isn't in this range)`
            : `${standing.verdict === "held" ? "held" : "failed"} by ${ROLE_LABEL[standing.role]}: ${standing.note}`,
        );
      }
    }
  }
  return range.map((c) => {
    const note = notes.get(c.sha);
    return { ...c, how: how.get(c.sha) ?? "range", ...(note ? { note: note.slice(0, 300) } : {}) };
  });
}

/**
 * What `judgeRange` read of the store for a range, as one string (AFK-3027):
 * the landings landed at its commits and the roles' past verdicts on those
 * it judged by them (`judged`, those not verified at a Do or exported), by
 * every field it draws. A kept judgement and Install now's kept evidence
 * both stand on it, so neither misses a field the other reads. Through
 * `reads`, the store's where absent: a kept judgement hands in the chain
 * reads its Releases read shares (AFK-11946).
 */
export async function rangeReads(productId: string, { repo, shas, judged }: { repo: string; shas: string[]; judged: string[] }, reads: Pick<ChainReads, "landingsLandedAt" | "foreignCommitsAmong" | "verdictsFor"> = STORE): Promise<string> {
  const [landings, verdicts, foreign] = await Promise.all([reads.landingsLandedAt(productId, repo, shas), reads.verdictsFor(productId, repo, judged), reads.foreignCommitsAmong(productId, repo, shas)]);
  return JSON.stringify([
    landings.map((l) => JSON.stringify([l.id, l.landedSha, l.verificationId, l.sessionId, l.ref, (l.result?.regenerated as Regenerated | undefined)?.sha ?? null, pullOf(l.result)?.landed ?? null])).sort(),
    [...foreign].sort(),
    verdicts.map((v) => JSON.stringify([v.id, v.sha, v.role, v.verdict, v.fixedBy, v.note, v.replacedNote, v.createdAt])).sort(),
  ]);
}

/** The words a judged commit's line ends with. */
export const HOW_WORDS: Record<VerifiedHow, string> = {
  do: "verified at its Do",
  export: "the lander's export of the store",
  role: "passed by the roles before per-commit review retired",
  regenerated: "the lander's regeneration of what its checks handed back, read by the range review",
  range: "not verified at its Do, so the range review reads it",
};

/** git over these commits, kept for good where every one is full (AFK-10005). */
const overCommits = (git: string, args: string[], shas: string[]) => (allFull(...shas) ? keptGit(git, [...args, ...shas]) : run(tool("git"), [...args, ...shas], { cwd: git }));

/** Each commit's `Afk-Session` trailer, the session the lander's rebase named on it; absent where it has none. */
async function sessionTrailers(git: string, shas: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const r = await overCommits(git, ["log", "--no-walk=unsorted", "--format=%H%x1f%(trailers:key=Afk-Session,valueonly,separator=%x2C)%x1e"], shas);
  if (!r.ok) return out;
  for (const rec of r.stdout.split("\x1e")) {
    const [sha, session] = rec.trim().split("\x1f");
    if (sha && session?.trim()) out.set(sha, session.trim().split(",")[0].trim());
  }
  return out;
}

/** The commits among these that change nothing outside `docs/store/`, read in one call. */
async function onlyDocs(git: string, shas: string[]): Promise<string[]> {
  if (shas.length === 0) return [];
  const r = await overCommits(git, ["log", "--no-walk=unsorted", "--name-only", "--format=%x1e%H"], shas);
  if (!r.ok) return [];
  const out: string[] = [];
  for (const rec of r.stdout.split("\x1e")) {
    const [sha, ...files] = rec
      .trim()
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean);
    if (sha && files.length && files.every((f) => f.startsWith(DOCS_PREFIX))) out.push(sha);
  }
  return out;
}
