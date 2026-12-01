import { existsSync } from "node:fs";
import path from "node:path";
import type { ShapeItem } from "./shape";
import { run } from "./run-command";

/**
 * What changes together (AFK-2434, P9 of AFK-2399's plan): a product's parts,
 * and for each part and each pair of parts, how often its recent landings
 * cross between them. The architect reads it to decide whether a part has a
 * boundary clean enough to split along, and whether two repos change together
 * so often they would be cheaper as one.
 *
 * - **Its parts** are each repo, and each deployable the shape reading
 *   (AFK-2425) finds with a directory of its own below its repo's root: an
 *   image's directory, a chart's directory. A manifest or a Compose file is a
 *   file, not a source tree, so it is no part.
 * - **A change** is one todo's landings among the product's recent ones, by
 *   the ref the lander's branch is under, so a todo that landed in two repos
 *   changed both (AFK-2399's answer). Its files are read from git on afk's
 *   remote: main is linear, so a landing's commits are those from its landed
 *   commit back to the one before it, the store's own landings marking where
 *   a landing begins and never counted. A repo's oldest landing read, with
 *   none before it, only marks where the next begins.
 * - **A part's crossing**: of the changes touching it, those that also
 *   changed something outside it (elsewhere in its repo, or another repo).
 * - **A pair's share**: of the changes touching either, those touching both.
 *
 * `changeTogether` is pure, so the rule is tested on values; `readChanges`
 * is the git read.
 */

/** How many of a product's landings that landed count as recent. */
export const RECENT_LANDINGS = 200;
/** A part or pair touched by fewer changes than this has no figure. */
export const CHANGE_FLOOR = 10;
/** How many pairs `changeTogether` returns, the largest share first. */
export const TOP_PAIRS = 20;

export interface Part {
  /** `repo:<repo>`, or the shape item's key it stands for. */
  key: string;
  kind: "repo" | "image" | "chart";
  name: string;
  repo: string;
  /** Its directory, without a trailing slash; null for a whole repo. */
  dir: string | null;
}

/** One todo's recent landings: the files they changed, by repo. */
export interface Change {
  ref: string;
  files: Map<string, string[]>;
}

export interface PartFigure {
  part: Part;
  /** Changes that touched it. */
  touching: number;
  /** Of those, the ones that also changed something outside it. */
  crossed: number;
}

export interface PairFigure {
  a: Part;
  b: Part;
  /** Changes that touched either. */
  either: number;
  /** Of those, the ones that touched both. */
  both: number;
}

export interface ChangeTogether {
  /** How many changes it was read over. */
  changes: number;
  /** Every part, with its figure (touching under the floor included, so the reader sees why it is not judged). */
  parts: PartFigure[];
  /** Pairs touched by at least the floor, the largest share first, at most `TOP_PAIRS`. */
  pairs: PairFigure[];
}

/** A product's parts: each repo, then each image or chart with a directory of its own, one part a directory. */
export function partsOf(repos: readonly string[], items: readonly ShapeItem[]): Part[] {
  const parts: Part[] = repos.map((repo) => ({ key: `repo:${repo}`, kind: "repo", name: repo, repo, dir: null }));
  const seen = new Set<string>();
  for (const i of items) {
    if (i.from !== "repo" || !i.repo || !repos.includes(i.repo)) continue;
    if (i.kind !== "image" && i.kind !== "chart") continue;
    const raw = i.kind === "image" ? path.posix.dirname(i.paths[0] ?? "") : (i.paths[0] ?? "").replace(/\/$/, "");
    const dir = raw === "." ? "" : raw;
    if (!dir || seen.has(`${i.repo}\0${dir}`)) continue;
    seen.add(`${i.repo}\0${dir}`);
    parts.push({ key: i.key, kind: i.kind, name: i.name, repo: i.repo, dir });
  }
  return parts;
}

const inDir = (dir: string, file: string) => file.startsWith(`${dir}/`);

/** Whether a change touches a part. */
function touches(c: Change, p: Part): boolean {
  const files = c.files.get(p.repo) ?? [];
  return p.dir === null ? files.length > 0 : files.some((f) => inDir(p.dir!, f));
}

/** Whether a change touching a part also changed something outside it. */
function crosses(c: Change, p: Part): boolean {
  for (const [repo, files] of c.files) {
    if (files.length === 0) continue;
    if (repo !== p.repo) return true;
    if (p.dir !== null && files.some((f) => !inDir(p.dir!, f))) return true;
  }
  return false;
}

/** Each part's crossing and each pair's share over these changes. */
export function changeTogether(parts: readonly Part[], changes: readonly Change[]): ChangeTogether {
  const touched = parts.map((p) => changes.map((c) => touches(c, p)));
  const figures: PartFigure[] = parts.map((part, i) => {
    let touching = 0;
    let crossed = 0;
    changes.forEach((c, j) => {
      if (!touched[i][j]) return;
      touching++;
      if (crosses(c, part)) crossed++;
    });
    return { part, touching, crossed };
  });
  const pairs: PairFigure[] = [];
  for (let i = 0; i < parts.length; i++) {
    for (let k = i + 1; k < parts.length; k++) {
      // A part inside a repo always changes with that repo: no pair to read.
      if (parts[i].repo === parts[k].repo && (parts[i].dir === null || parts[k].dir === null)) continue;
      let either = 0;
      let both = 0;
      changes.forEach((_, j) => {
        const a = touched[i][j];
        const b = touched[k][j];
        if (a || b) either++;
        if (a && b) both++;
      });
      if (either >= CHANGE_FLOOR) pairs.push({ a: parts[i], b: parts[k], either, both });
    }
  }
  pairs.sort((x, y) => y.both / y.either - x.both / x.either || y.either - x.either || x.a.key.localeCompare(y.a.key) || x.b.key.localeCompare(y.b.key));
  return { changes: changes.length, parts: figures, pairs: pairs.slice(0, TOP_PAIRS) };
}

/** The todo ref a landing's namespace names: `s/AFK-12/` gives `AFK-12`. */
export function refOfNamespace(ns: string): string {
  return ns.replace(/^s\//, "").replace(/\/$/, "");
}

/** A landing that landed, newest first, as `landedShas` reads them. */
export interface LandedSha {
  repo: string;
  ref: string;
  sha: string;
  counted: boolean;
}

/**
 * Each commit's files from `git log --first-parent --name-only` with
 * `--format=%x01%H`, newest first, bucketed to the landing whose landed
 * commit begins its run: the files of each counted landing, by its sha.
 */
export function bucketLog(log: string, landings: readonly LandedSha[]): Map<string, string[]> {
  const bySha = new Map(landings.map((l) => [l.sha, l]));
  const out = new Map<string, string[]>();
  let current: LandedSha | null = null;
  let started = false;
  for (const line of log.split("\n")) {
    if (line.startsWith("\u0001")) {
      const sha = line.slice(1).trim();
      const l = bySha.get(sha);
      if (l) {
        started = true;
        current = l.counted ? l : null;
        if (current && !out.has(current.sha)) out.set(current.sha, []);
      } else if (!started) {
        current = null;
      }
      continue;
    }
    const file = line.trim();
    if (file && current) out.get(current.sha)!.push(file);
  }
  return out;
}

/**
 * The product's recent changes, read from git: for each repo, one `git log`
 * from the newest landed commit back to the landing before the oldest
 * counted, its commits bucketed to their landings, then grouped by todo.
 * `landings` is the store's read, newest first, the store's own landings
 * among them; only the newest `RECENT_LANDINGS` counted ones are read.
 */
export async function readChanges(landings: readonly LandedSha[], gitDirOf: (repo: string) => string): Promise<{ changes: Change[]; missing: string[] }> {
  // Copies, since the oldest of a repo may be marked uncounted below.
  const recent: LandedSha[] = [];
  let counted = 0;
  const boundary = new Map<string, string>();
  for (const l of landings) {
    if (counted >= RECENT_LANDINGS) {
      // The first landing past the recent ones in each repo marks where its oldest begins.
      if (!boundary.has(l.repo)) boundary.set(l.repo, l.sha);
      continue;
    }
    recent.push({ ...l });
    if (l.counted) counted++;
  }
  const missing: string[] = [];
  const filesBySha = new Map<string, string[]>();
  for (const repo of [...new Set(recent.map((l) => l.repo))]) {
    const ofRepo = recent.filter((l) => l.repo === repo);
    const gitDir = gitDirOf(repo);
    if (!existsSync(/*turbopackIgnore: true*/ gitDir)) {
      missing.push(`${repo}: no repo on disk`);
      continue;
    }
    const from = boundary.get(repo);
    // With no landing before the oldest, its commits run back to the repo's first: it only marks where the next begins.
    if (!from) ofRepo.at(-1)!.counted = false;
    // From the boundary, or from the oldest itself, whose own commits nothing counts (AFK-8984: never a count of commits).
    const range = [`${from ?? ofRepo.at(-1)!.sha}..${ofRepo[0].sha}`];
    const log = await run("git", ["-c", "core.quotePath=false", "log", "--first-parent", "--name-only", "--format=%x01%H", ...range, "--"], gitDir);
    if (!log.ok) {
      missing.push(`${repo}: ${log.stderr.trim() || "git log failed"}`);
      continue;
    }
    for (const [sha, files] of bucketLog(log.stdout, ofRepo)) filesBySha.set(`${repo}\0${sha}`, files);
  }
  const byRef = new Map<string, Change>();
  for (const l of recent) {
    if (!l.counted) continue;
    const files = filesBySha.get(`${l.repo}\0${l.sha}`);
    if (!files) continue;
    const ref = refOfNamespace(l.ref);
    const c = byRef.get(ref) ?? { ref, files: new Map<string, string[]>() };
    c.files.set(l.repo, [...(c.files.get(l.repo) ?? []), ...files]);
    byRef.set(ref, c);
  }
  return { changes: [...byRef.values()], missing };
}
