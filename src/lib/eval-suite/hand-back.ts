import { appendFileSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { handedBackLines } from "../eval-token";
import { isCaseCatalogue } from "./catalogue-overlay";

/**
 * What the generator owns in the tree, and what it hands back where it
 * differs (AFK-2564): one reading shared by `scripts/gen-eval-suite.mts`
 * and `eval-suite.test.ts`, which hands back from the suite it has already
 * generated on a landing's `copies` check, so the check generates it once
 * (AFK-13378).
 *
 * `eval-token.ts` reaches `repo-path.ts`, which reads `AFK_HOME` once at
 * load, so a caller that sets the fixture home imports this after setting it.
 */

/** A generated root: its directory in the repo, what the generator writes there, and the hand-written directory it leaves alone. */
export type SuiteRoot = { dir: string; wanted: Map<string, string>; authored: string | null };

/** A root read against the tree: each wanted file the tree holds otherwise, and each it holds that the generator no longer writes. */
export type ReadRoot = SuiteRoot & { stale: string[]; orphaned: string[] };

/**
 * Every file under a generated directory that the generator claims to own.
 * `results/` is where a run puts its reports, and in the suite `graders/` is
 * written by hand, so neither is the generator's to compare or to delete; a
 * twin's graders are generated (AFK-7506), so `authored` is the suite's alone.
 * A case's whole catalogue in the suite is assembled, never generated, so it
 * is left out too (AFK-12919).
 */
export function generatedOnDisk(out: string, authored: string | null): Map<string, string> {
  const found = new Map<string, string>();
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      const rel = relative(out, path);
      if (entry.isDirectory()) {
        if (entry.name !== authored && entry.name !== "results") walk(path);
        continue;
      }
      if (authored !== null && isCaseCatalogue(rel)) continue;
      found.set(rel, readFileSync(path, "utf8"));
    }
  };
  try {
    if (statSync(out).isDirectory()) walk(out);
  } catch {
    /* nothing generated yet */
  }
  return found;
}

/** Each root read against the tree at `repo`. */
export function readRoots(repo: string, roots: SuiteRoot[]): ReadRoot[] {
  return roots.map((r) => {
    const onDisk = generatedOnDisk(join(repo, r.dir), r.authored);
    return {
      ...r,
      stale: [...r.wanted].filter(([path, text]) => onDisk.get(path) !== text).map(([p]) => p),
      orphaned: [...onDisk.keys()].filter((path) => !r.wanted.has(path)),
    };
  });
}

/**
 * Write what is stale into a check's hand-back directory, each at its path
 * in the repo under `files/`, and the orphans as `removed`, for the lander
 * to land (`src/lib/hand-back.ts`): the generator's own list is what goes,
 * never what it left out. Returns the lines to print, with the two commands
 * that hand nothing back for the day a cell refuses it for its size (AFK-12596).
 */
export function handBackSuite(handBack: string, roots: ReadRoot[]): string[] {
  for (const { dir, wanted, stale, orphaned } of roots) {
    for (const path of stale) {
      const target = join(handBack, "files", dir, path);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, wanted.get(path)!);
    }
    if (orphaned.length > 0) appendFileSync(join(handBack, "removed"), orphaned.map((p) => `${dir}/${p}\n`).join(""));
  }
  return handedBackLines(roots);
}
