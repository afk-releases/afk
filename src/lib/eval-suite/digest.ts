import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { BY_COMMAND_DIR, SUITE_DIR } from "../eval-suite-dirs";
import { isCaseCatalogue } from "./catalogue-overlay";

/**
 * One case's digest (AFK-12226): a sha256 over every file a run of the case
 * reads of the plugin eval suite as it stands once the generator has written
 * it, so a run at an earlier commit counts for a later head only where the
 * two read the same text, as rule 1.2.1 compares them. Both sides compute it
 * here: `scripts/eval.ts` for each case a run took, and
 * `scripts/gen-eval-suite.mts --cases-read` at the head a Verify ask reads.
 * A case's whole tool catalogue is left out: git ignores it, and the shared
 * catalogue and the case's committed overlay it is assembled from are both
 * read (AFK-12919), so the digest is the same whether or not it was written.
 */

/** The suite, named in the leaf the eval-cases gate reads too; `suite.ts` loads the whole briefing, so it isn't imported here. */
export { SUITE_DIR } from "../eval-suite-dirs";

/** What every case reads beside its own directories: the harness's and the browser's mocks, and the skills. */
export const DIGEST_SHARED = [`${SUITE_DIR}/mocks`, "plugin/afk/skills"] as const;

/** A run's reports, which no case reads. */
const LEFT_OUT = "results";

/** Every file under `dir` in `root`, by its path from `root`, a `results` directory left out; none where `dir` is missing. */
function filesUnder(root: string, dir: string): string[] {
  let entries;
  try {
    entries = readdirSync(path.join(/*turbopackIgnore: true*/ root, dir), { withFileTypes: true });
  } catch {
    return [];
  }
  return entries.flatMap((e) => {
    const rel = `${dir}/${e.name}`;
    if (e.isDirectory()) return e.name === LEFT_OUT ? [] : filesUnder(root, rel);
    return e.isFile() ? [rel] : [];
  });
}

/** The directories a case's digest reads: its own, its command-mode twin's, and the shared ones. */
export function digestDirs(name: string): string[] {
  return [`${SUITE_DIR}/${name}`, `${BY_COMMAND_DIR}/${name}`, ...DIGEST_SHARED];
}

/** Whether a path is a case's assembled catalogue, which the digest leaves out. */
const assembled = (f: string): boolean => f.startsWith(`${SUITE_DIR}/`) && isCaseCatalogue(f.slice(SUITE_DIR.length + 1));

/** Each file under `dirs` at `root`, by path, with its bytes, an assembled catalogue left out. */
function filesOf(root: string, dirs: readonly string[]): [string, Buffer][] {
  return dirs
    .flatMap((d) => filesUnder(root, d))
    .filter((f) => !assembled(f))
    .map((f) => [f, readFileSync(path.join(/*turbopackIgnore: true*/ root, f))]);
}

/** A digest of files: each one's path and bytes, in path order. */
function digestOf(files: [string, Buffer][]): string {
  const hash = createHash("sha256");
  for (const [f, bytes] of [...files].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    hash.update(`${f}\0`);
    hash.update(bytes);
    hash.update("\0");
  }
  return hash.digest("hex");
}

/** A case's digest in the tree at `root`. */
export function caseDigest(root: string, name: string): string {
  return digestOf(filesOf(root, digestDirs(name)));
}

/** The digest of each case named, by name, the shared directories read once. */
export function caseDigests(root: string, names: Iterable<string>): Record<string, string> {
  const shared = filesOf(root, DIGEST_SHARED);
  const out: Record<string, string> = {};
  for (const name of names) out[name] = digestOf([...filesOf(root, digestDirs(name).slice(0, 2)), ...shared]);
  return out;
}

/** The cases whose `case.yaml` the generator rewrote, from each root's stale paths: a briefing changed in the suite or its twin. */
export function changedCases(roots: readonly { stale: readonly string[] }[]): string[] {
  const names = roots.flatMap((r) => r.stale).flatMap((p) => /^([^/]+)\/case\.yaml$/.exec(p)?.[1] ?? []);
  return [...new Set(names)].sort();
}

/**
 * A run's report with `afkCaseDigests` written in: the digest of each case
 * it holds, from `digests`. Null where the report isn't JSON.
 */
export function withDigests(report: string, digests: Record<string, string>): string | null {
  let parsed: { cases?: { name?: unknown }[]; afkCaseDigests?: Record<string, string> };
  try {
    parsed = JSON.parse(report);
  } catch {
    return null;
  }
  const names = (parsed.cases ?? []).map((c) => c.name).filter((n): n is string => typeof n === "string" && n in digests);
  parsed.afkCaseDigests = Object.fromEntries(names.map((n) => [n, digests[n]]));
  return JSON.stringify(parsed, null, 2);
}

/** The cases `dir` holds at `root`: each directory with a `case.yaml`. */
function casesIn(root: string, dir: string): string[] {
  let entries;
  try {
    entries = readdirSync(path.join(/*turbopackIgnore: true*/ root, dir), { withFileTypes: true });
  } catch {
    return [];
  }
  return entries.filter((e) => e.isDirectory() && existsSync(path.join(/*turbopackIgnore: true*/ root, dir, e.name, "case.yaml"))).map((e) => e.name);
}

/** Every case the suite and its twins hold at `root`: each directory with a `case.yaml`. */
export function casesAt(root: string): string[] {
  return [...new Set([...casesIn(root, SUITE_DIR), ...casesIn(root, BY_COMMAND_DIR)])].sort();
}

/**
 * The cases that are only a command-mode twin at `root`, with no original
 * in the suite (AFK-14004): a run reaches them only with `--tag by-command`,
 * where a plain run of a case with both reads the twin's files in its digest.
 */
export function byCommandOnlyAt(root: string): string[] {
  const suite = new Set(casesIn(root, SUITE_DIR));
  return casesIn(root, BY_COMMAND_DIR)
    .filter((c) => !suite.has(c))
    .sort();
}
