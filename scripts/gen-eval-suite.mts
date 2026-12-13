/**
 * Write `plugin/afk/evals/` from the code it measures, and its command-mode
 * twins in `plugin/afk/evals-by-command/` (AFK-7506).
 *
 *   npm run eval:gen              # write the generated half of the suite,
 *                                 # naming each file it rewrote or removed
 *   npx tsx scripts/gen-eval-suite.mts --check   # fail if it is stale
 *   npx tsx scripts/gen-eval-suite.mts --hand-back "$AFK_HANDS_BACK"
 *       # write what is stale into a check's hand-back directory, for the
 *       # lander to land (AFK-2564, `src/lib/hand-back.ts`), and leave the tree;
 *       # the `copies` check writes the same from `eval-suite.test.ts`, which
 *       # generates the suite once (`src/lib/eval-suite/hand-back.ts`, AFK-13378)
 *   npx tsx scripts/gen-eval-suite.mts --assemble
 *       # write only each case's whole tool catalogue, from the shared one and
 *       # the case's committed tools-overlay.json, for a `claude plugin eval`
 *       # run without `npm run eval` (AFK-12919)
 *   npx tsx scripts/gen-eval-suite.mts --cases-read <file>
 *       # write the suite as eval:gen does, then into <file> the cases whose
 *       # case.yaml it rewrote, every case's digest, and the cases that are
 *       # only a command-mode twin (AFK-14004), for the eval-cases gate
 *       # before a Verify round (AFK-12226, `src/lib/eval-cases.ts`)
 *
 * A case's whole catalogue, `<case>/mocks/harness/_tools.json`, is never
 * committed and git ignores it: the generator's default run writes it after
 * the rest, and `--check` and `--hand-back` neither compare nor write it
 * (`src/lib/eval-suite/catalogue-overlay.ts`).
 *
 * A thin entry point: the generator is `src/lib/eval-suite/`, which is also
 * what `eval-suite.test.ts` calls, so `npm test` goes red the day the
 * preamble or a tool description moves without the suite moving with it.
 *
 * Three things have to happen before the app's modules load, which is why
 * every import below is dynamic:
 *
 *  - `AFK_HOME` decides every workspace path in the briefing, and
 *    `repo-path.ts` reads it once at module load. The fixture value makes
 *    those paths relative, which is what lets a case run in a sandbox cwd it
 *    did not choose.
 *  - `HARNESS_DB` decides which database the store's connection opens, also once at module
 *    load. `pglite:`, in memory, is what keeps generation off the real board.
 *  - `VITEST` is what `todo-kind.ts` checks before queueing a classifier run
 *    for each todo it is handed. Seeding the fixture list would otherwise
 *    spawn seven `claude` processes a few seconds after this script was
 *    finished with them.
 */

import { rmSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const ROOT = resolve(import.meta.dirname, "..");

/** Each case's whole catalogue under the suite's root, as `catalogue-overlay.ts` assembles it; the cases written. */
async function assembleCatalogues(evalsDir: string): Promise<string[]> {
  const { assembleCatalogues: assemble } = await import("../src/lib/eval-suite/catalogue-overlay");
  return assemble(join(ROOT, evalsDir));
}

if (process.argv.includes("--assemble")) {
  // Only the catalogues: the suite as the tree holds it, with no store opened and nothing generated.
  const written = await assembleCatalogues("plugin/afk/evals");
  console.log(`[afk] assembled ${written.length} cases' catalogues: ${written.join(" ")}`);
  process.exit(0);
}

process.env.HARNESS_DB = "pglite:";
process.env.VITEST = "1";

const { FIXTURE_AFK_HOME, FIXTURE_AFK_URL } = await import("../src/lib/eval-suite/world");
process.env.AFK_HOME = FIXTURE_AFK_HOME;
process.env.AFK_URL = FIXTURE_AFK_URL;

const { generateSuite, EVALS_DIR, AUTHORED_DIR } = await import("../src/lib/eval-suite/suite");
const { handBackSuite, readRoots } = await import("../src/lib/eval-suite/hand-back");
const { BY_COMMAND_DIR } = await import("../src/lib/eval-suite/by-command");
const { generatedLine } = await import("../src/lib/eval-token");

const check = process.argv.includes("--check");
const handBackAt = process.argv.indexOf("--hand-back");
const casesReadAt = process.argv.indexOf("--cases-read");
const casesRead = casesReadAt >= 0 ? process.argv[casesReadAt + 1] : null;
if (casesReadAt >= 0 && !casesRead) {
  console.error("--cases-read names the file to write");
  process.exit(2);
}
const handBack = handBackAt >= 0 ? process.argv[handBackAt + 1] : null;
if (handBackAt >= 0 && !handBack) {
  console.error("--hand-back names the directory to write into");
  process.exit(2);
}

const generated = await generateSuite();
const roots = readRoots(ROOT, [
  { dir: EVALS_DIR, wanted: generated.suite, authored: AUTHORED_DIR },
  { dir: BY_COMMAND_DIR, wanted: generated.byCommand, authored: null },
]);

if (check) {
  let clean = true;
  for (const { dir, wanted, stale, orphaned } of roots) {
    if (stale.length === 0 && orphaned.length === 0) {
      console.log(`${dir}: up to date (${wanted.size} generated files)`);
      continue;
    }
    clean = false;
    for (const path of stale) console.error(`stale:    ${dir}/${path}`);
    for (const path of orphaned) console.error(`orphaned: ${dir}/${path}`);
  }
  if (clean) process.exit(0);
  console.error("\nRun `npm run eval:gen`.");
  process.exit(1);
}

if (handBack) {
  // The same hand-back `eval-suite.test.ts` writes on a landing's `copies` check (AFK-13378).
  for (const line of handBackSuite(handBack, roots)) console.log(line);
  process.exit(0);
}

for (const { dir, wanted, stale, orphaned } of roots) {
  const out = join(ROOT, dir);
  for (const path of orphaned) rmSync(join(out, path));
  for (const [path, text] of wanted) {
    const target = join(out, path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, text);
  }
  // Which files the tree held otherwise, by name: `npm run eval` says them again after its run (AFK-5365).
  console.log(generatedLine(dir, stale, orphaned));
}
// Each case's whole catalogue, which the run reads and git ignores (AFK-12919).
await assembleCatalogues(EVALS_DIR);

if (casesRead) {
  // Each case whose briefing the tree held otherwise, in the suite or its twin, every case's digest as now written, and the twins with no original.
  const { byCommandOnlyAt, caseDigests, casesAt, changedCases } = await import("../src/lib/eval-suite/digest");
  const changed = changedCases(roots);
  writeFileSync(resolve(casesRead), JSON.stringify({ changed, digests: caseDigests(ROOT, casesAt(ROOT)), byCommandOnly: byCommandOnlyAt(ROOT) }));
  console.log(`[afk] eval-cases: ${changed.length ? changed.join(", ") : "no case's briefing"} rewritten at this tree`);
}

// The seeded store leaves a settle timer per todo behind it (see the note
// above), and nothing else is waiting on the event loop.
process.exit(0);
