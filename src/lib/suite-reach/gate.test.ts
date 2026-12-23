import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { initRepo, writeCommit } from "../git-objects-testing";
import { suiteReachBefore, type SuiteTimes } from "./gate";
import { SUITE_REACH_NAME } from "./words";

/**
 * The suite reach gate at its seam (AFK-14849): a bare repo whose main
 * declares `tests:`, the suite's file times handed in, and a branch from
 * main, read by the real worker. Its two cases replay the two the codebase
 * pass found by their shape: AFK-14771's `transcript.ts` taking a constant
 * from `domain/teams.ts`, and AFK-11878's new `store/release-runs.ts`, which
 * the store loads, taking constants from `domain/releases.ts`.
 */

const CHECKS = ["image: node:24", "checks:", "  suite:", "    run: vitest run", "    report: test-results/vitest.json", "    tests:", '      files: ["**/*.test.ts"]', "      run: vitest run $AFK_TEST_FILES", ""].join("\n");

/**
 * Main's tree: the transcript and the store, each loaded by the wide tests
 * (90% of the suite's time between them), and the two domain slices, each
 * loaded by one narrow test of 5%.
 */
const MAIN: Record<string, string> = {
  ".afk/checks.yaml": CHECKS,
  "tsconfig.json": "{}\n",
  "src/lib/transcript.ts": 'export const NEW_TEAM = "New team";\n',
  "src/lib/store/index.ts": 'import { teamRows } from "./team-proposals";\nexport const store = teamRows;\n',
  "src/lib/store/team-proposals.ts": "export const teamRows = [];\n",
  "src/lib/domain/teams.ts": 'export type TeamProposalState = "open" | "added";\nexport const SETTLED_WORDS = { added: "Added as proposed" };\n',
  "src/lib/domain/releases.ts": "export const RELEASE_STEPS = 3;\n",
  "src/lib/wide-a.test.ts": 'import { NEW_TEAM } from "./transcript";\nimport { store } from "./store";\n',
  "src/lib/wide-b.test.ts": 'import { NEW_TEAM } from "./transcript";\nimport { store } from "./store";\n',
  "src/lib/teams.test.ts": 'import { SETTLED_WORDS } from "./domain/teams";\n',
  "src/lib/releases.test.ts": 'import { RELEASE_STEPS } from "./domain/releases";\n',
};

const TIMES: SuiteTimes = {
  run: "the file times of `suite`'s newest whole run",
  times: [
    ["src/lib/wide-a.test.ts", 50],
    ["src/lib/wide-b.test.ts", 40],
    ["src/lib/teams.test.ts", 5],
    ["src/lib/releases.test.ts", 5],
  ],
};

/** A bare repo with main, and a branch from it committing `files` with `message`, each a commit of its own where `then` follows. */
function branchOf(files: Record<string, string>, message: string, then?: { files: Record<string, string>; message: string }) {
  const git = mkdtempSync(path.join(tmpdir(), "afk-suite-reach-"));
  initRepo(git, { bare: true });
  const main = writeCommit(git, { files: MAIN, message: "init\n", branch: "main" });
  let head = writeCommit(git, { files, message, parent: main });
  if (then) head = writeCommit(git, { files: then.files, message: then.message, parent: head });
  return { git, main, base: main, head };
}

const times = async () => TIMES;

/** The transcript taking SETTLED_WORDS from domain/teams.ts at run time, as 19e69adc2 did. */
const TRANSCRIPT_TAKES_TEAMS = { "src/lib/transcript.ts": 'import { SETTLED_WORDS } from "./domain/teams";\nexport const NEW_TEAM = "New team";\nexport const WORDS = SETTLED_WORDS;\n' };

/** A new store slice the store loads, taking constants from domain/releases.ts, as fa1b850f0 did. */
const STORE_TAKES_RELEASES = {
  "src/lib/store/release-runs.ts": 'import { RELEASE_STEPS } from "../domain/releases";\nexport const steps = RELEASE_STEPS;\n',
  "src/lib/store/index.ts": 'import { teamRows } from "./team-proposals";\nimport { steps } from "./release-runs";\nexport const store = [teamRows, steps];\n',
};

describe("the suite reach gate (AFK-14849)", () => {
  it("refuses AFK-14771's shape, the transcript importing domain/teams.ts, naming both modules and both figures", async () => {
    const out = await suiteReachBefore(branchOf(TRANSCRIPT_TAKES_TEAMS, "The transcript says how a team settled (AFK-1)\n"), times);
    if (!("refused" in out)) throw new Error(JSON.stringify(out));
    expect(out.refused).toContain("`src/lib/transcript.ts` (90.0% at the head) imports `src/lib/domain/teams.ts` at run time, which takes it from 5.0% of the suite's time at the merge base to 95.0% at the head.");
    expect(out.refused).toContain("the file times of `suite`'s newest whole run");
    expect(out.refused).toContain("No Verify was asked for.");
  });

  it("refuses AFK-11878's shape, a new store slice the store loads importing domain/releases.ts", async () => {
    const out = await suiteReachBefore(branchOf(STORE_TAKES_RELEASES, "A chain step holds until a check passes (AFK-1)\n"), times);
    if (!("refused" in out)) throw new Error(JSON.stringify(out));
    expect(out.refused).toContain("`src/lib/store/release-runs.ts` (90.0% at the head) imports `src/lib/domain/releases.ts` at run time, which takes it from 5.0% of the suite's time at the merge base to 95.0% at the head.");
  });

  it("lets each through where a later commit's paragraph names the imported module's whole path and suite reach, naming it for the Verify", async () => {
    const why = (module: string) => ({ files: { "README.md": "why\n" }, message: `The reasons are written down (AFK-1)\n\n- \`${module}\` takes the ${SUITE_REACH_NAME} hit: its names can't move, as each is its own record's.\n` });
    const teams = await suiteReachBefore(branchOf(TRANSCRIPT_TAKES_TEAMS, "The transcript says how a team settled (AFK-1)\n", why("src/lib/domain/teams.ts")), times);
    expect(teams).toEqual({ notice: expect.stringContaining("`src/lib/transcript.ts` (90.0% at the head) imports `src/lib/domain/teams.ts`") });
    expect("notice" in teams && teams.notice).toContain("which your Verify judges against rule 6.11");
    const releases = await suiteReachBefore(branchOf(STORE_TAKES_RELEASES, "A chain step holds until a check passes (AFK-1)\n", why("src/lib/domain/releases.ts")), times);
    expect(releases).toEqual({ notice: expect.stringContaining("imports `src/lib/domain/releases.ts`") });
  });

  it("still refuses where the paragraph names the module without suite reach, or names another module", async () => {
    const vague = { files: { "README.md": "why\n" }, message: "Reasons (AFK-1)\n\n`src/lib/domain/teams.ts` is fine.\n\nThe suite reach of `src/lib/domain/teams.tsx` is fine.\n" };
    expect(await suiteReachBefore(branchOf(TRANSCRIPT_TAKES_TEAMS, "The transcript says how a team settled (AFK-1)\n", vague), times)).toHaveProperty("refused");
  });

  it("lets through a type-only import, as store/team-proposals.ts takes domain/teams.ts's types", async () => {
    const typeOnly = { "src/lib/store/team-proposals.ts": 'import type { TeamProposalState } from "../domain/teams";\nexport const teamRows: TeamProposalState[] = [];\n' };
    expect(await suiteReachBefore(branchOf(typeOnly, "Team rows are typed (AFK-1)\n"), times)).toEqual({});
  });

  it("lets through the rule's own fix: a new leaf the wide module takes the names from", async () => {
    const leaf = {
      "src/lib/domain/team-settled.ts": 'import type { TeamProposalState } from "./teams";\nexport const SETTLED_WORDS: Record<TeamProposalState, string> = { open: "", added: "Added as proposed" };\n',
      "src/lib/transcript.ts": 'import { SETTLED_WORDS } from "./domain/team-settled";\nexport const NEW_TEAM = "New team";\nexport const WORDS = SETTLED_WORDS;\n',
    };
    expect(await suiteReachBefore(branchOf(leaf, "SETTLED_WORDS sits in a leaf (AFK-1)\n"), times)).toEqual({});
  });

  it("reads no import a narrow module adds, and none of a module already past half", async () => {
    const narrow = { "src/lib/domain/releases.ts": 'import { SETTLED_WORDS } from "./teams";\nexport const RELEASE_STEPS = 3;\nexport const W = SETTLED_WORDS;\n' };
    expect(await suiteReachBefore(branchOf(narrow, "Releases read team words (AFK-1)\n"), times)).toEqual({});
    const already = { "src/lib/transcript.ts": 'import { teamRows } from "./store/team-proposals";\nexport const NEW_TEAM = "New team";\nexport const R = teamRows;\n' };
    expect(await suiteReachBefore(branchOf(already, "The transcript reads team rows (AFK-1)\n"), times)).toEqual({});
  });

  it("reads no import a test file adds, nor one a module at half or less adds, whatever it does to the module", async () => {
    // A test file of 60% and a module of 45% its own test loads, beside the narrow slice's 5%.
    const lopsided: SuiteTimes = { run: TIMES.run, times: [["src/lib/wide-a.test.ts", 60], ["src/lib/half.test.ts", 45], ["src/lib/teams.test.ts", 5]] };
    const half = { "src/lib/half.ts": "export const H = 1;\n", "src/lib/half.test.ts": 'import { H } from "./half";\n' };
    const at = (files: Record<string, string>) => branchOf({ ...half, ...files }, "Half reads team words (AFK-1)\n");
    const testTakes = { "src/lib/wide-a.test.ts": 'import { NEW_TEAM } from "./transcript";\nimport { SETTLED_WORDS } from "./domain/teams";\n' };
    expect(await suiteReachBefore(at(testTakes), async () => lopsided)).toEqual({});
    const halfTakes = { "src/lib/half.ts": 'import { SETTLED_WORDS } from "./domain/teams";\nexport const H = SETTLED_WORDS;\n' };
    // Half at 45% and the slice's own test at 15%: the import takes the slice to 60%, through a module at half or less.
    const halfWide: SuiteTimes = { run: TIMES.run, times: [["src/lib/wide-a.test.ts", 40], ["src/lib/half.test.ts", 45], ["src/lib/teams.test.ts", 15]] };
    expect(await suiteReachBefore(at(halfTakes), async () => halfWide)).toEqual({});
  });

  it("reads a repo that holds no module at either end as adding no import", async () => {
    const git = mkdtempSync(path.join(tmpdir(), "afk-suite-reach-"));
    initRepo(git, { bare: true });
    const main = writeCommit(git, { files: { ".afk/checks.yaml": CHECKS, "README.md": "terraform\n" }, message: "init\n", branch: "main" });
    const head = writeCommit(git, { files: { "main.tf": "# a root\n" }, message: "A root (AFK-1)\n", parent: main });
    expect(await suiteReachBefore({ git, main, base: main, head }, times)).toEqual({});
    expect(await suiteReachBefore({ git, main, base: main, head }, async () => null)).toEqual({});
  });

  it("reads nothing where main declares no tests:, and where no whole run was timed opens with a notice only for a branch adding a run-time import", async () => {
    const at = branchOf(TRANSCRIPT_TAKES_TEAMS, "The transcript says how a team settled (AFK-1)\n");
    const noTests = writeCommit(at.git, { files: { ".afk/checks.yaml": "image: node:24\nchecks:\n  suite:\n    run: vitest run\n" }, message: "plain\n", parent: at.main });
    expect(await suiteReachBefore({ ...at, main: noTests }, times)).toEqual({});
    expect(await suiteReachBefore(at, async () => null)).toEqual({ notice: expect.stringContaining("couldn't weigh the run-time import your branch adds, since `suite`, the check main's .afk/checks.yaml declares `tests:` on, has no whole run with its files timed") });
    expect(await suiteReachBefore(branchOf({ "README.md": "words\n" }, "The readme has words (AFK-1)\n"), async () => null)).toEqual({});
    expect(await suiteReachBefore(at, async () => Promise.reject(new Error("the store didn't answer")))).toEqual({ notice: expect.stringContaining("couldn't run: the store didn't answer") });
  });

  it("opens with a notice where its worker fails or outlasts its bound", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "afk-suite-reach-workers-"));
    writeFileSync(path.join(dir, "throws.mjs"), 'throw new Error("the graph broke");\n');
    writeFileSync(path.join(dir, "hangs.mjs"), "setInterval(() => {}, 1000);\n");
    const at = branchOf(TRANSCRIPT_TAKES_TEAMS, "The transcript says how a team settled (AFK-1)\n");
    expect(await suiteReachBefore(at, times, { worker: path.join(dir, "throws.mjs") })).toEqual({ notice: expect.stringContaining("afk's suite reach reading couldn't run: the graph broke. This round opened unread") });
    expect(await suiteReachBefore(at, times, { worker: path.join(dir, "hangs.mjs"), bound: 300 })).toEqual({ notice: expect.stringContaining("afk's suite reach reading gave no answer within 0.3 s, so this round opened unread") });
  });
});
