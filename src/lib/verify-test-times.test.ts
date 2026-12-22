import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { commitFiles, initRepo } from "./git-objects-testing";

/**
 * The test-time run before a Verify round (AFK-11679), through `askVerify`:
 * main's checks file declares `tests:` on its suite, and a stand-in pod
 * times each test file the branch changes as the json report a vitest run
 * writes would. A slow new test no commit body explains refuses the ask; one
 * a body explains reaches the Verify's brief; one under the bound, or held
 * at the base, is named nowhere.
 */
const sandbox = vi.hoisted(() => {
  const fs = require("node:fs");
  const p = require("node:path");
  const home = fs.mkdtempSync(p.join(require("node:os").tmpdir(), "afk-verify-times-"));
  process.env.AFK_HOME = home;
  return { home };
});

/**
 * The pod: each test of a listed file timed from `times` (its title to ms;
 * a title marked flaky failed once and passed on its retry), what it was
 * asked kept in `asked`. While `hold` is set it answers only once stopped.
 */
const pod = vi.hoisted(() => ({
  times: {} as Record<string, number>,
  flaky: [] as string[],
  asked: [] as { files: string; run: string; memoryBytes: number; cpuMillis: number | null }[],
  hold: false,
  stopped: [] as string[],
  /** Files the report holds no test of, as one outside the project's or one that won't load. */
  untimed: [] as string[],
  /** Called as the pod is asked for, so a case can wait for it before moving the clock. */
  started: null as null | (() => void),
  noReport: false,
  /** Each listed file's whole time at each end, by its path at the base: its tests are those its text at that end holds (AFK-14731). */
  listed: {} as Record<string, { base: number; head: number }>,
  /** Where the base's run wrote no report. */
  noBase: false,
  /** The base each run with listed files mounted, and the base paths it passed. */
  bases: [] as { ref: string; files: string }[],
}));

/** A test file's json entry from its text at `sha` on the bare: each `it("…")` it holds, passed, sharing the file's whole time. */
function fileFrom(at: { bare: string; sha: string }, file: string, ms: number, root: string) {
  const text = require("node:child_process").execFileSync("git", ["show", `${at.sha}:${file}`], { cwd: at.bare, encoding: "utf8" }) as string;
  const titles = [...text.matchAll(/it\("([^"]+)"/g)].map((m) => m[1]);
  return { name: `${root}/${file}`, startTime: 0, endTime: ms, assertionResults: titles.map((title) => ({ title, ancestorTitles: ["the a file"], status: "passed", duration: ms / titles.length })) };
}
vi.mock("./check-place", async (orig) => {
  const real = await orig<typeof import("./check-place")>();
  const readReport: import("./check-place").CheckPlace["readReport"] = async (ctx, _file, check, mounts) => {
    // The code-health reading finds nothing: a report of no rows.
    if (check.name === "code-health") return { state: "passed", output: "", report: { text: '"end","0"\n' } };
    const files = check.env.AFK_TEST_FILES;
    pod.asked.push({ files, run: check.run ?? "", memoryBytes: check.memoryBytes, cpuMillis: check.cpuMillis });
    pod.started?.();
    if (pod.hold) {
      await new Promise<void>((resolve) => mounts.signal?.addEventListener("abort", () => resolve()));
      // A Verify ask's own pod, which evicts no Do (AFK-14079).
      pod.stopped.push(`${ctx.evictsNoDo ? "" : "evicting: "}${mounts.signal?.reason}`);
      return { state: "stopped", output: "stopped", report: null };
    }
    if (pod.noReport) return { state: "failed", output: "boom", exitCode: 1, report: { missing: "the check wrote no report at test-results/vitest.json" } };
    const testResults = files
      .split(" ")
      .filter((f) => !pod.untimed.includes(f))
      .map((f) => ({
        name: `/work/${f}`,
        assertionResults: Object.entries(pod.times).map(([title, ms]) => ({
          title,
          ancestorTitles: ["the a file"],
          fullName: `the a file ${title}`,
          status: "passed",
          duration: ms,
          ...(pod.flaky.includes(title) ? { retryReasons: ["boom"] } : {}),
        })),
      }));
    const baseFiles = check.env.AFK_BASE_TEST_FILES;
    if (baseFiles === undefined) return { state: "passed", output: "ran", report: { text: JSON.stringify({ testResults }) } };
    // The run with listed files: the head's listed files from their text there, and the base's from the mount it was given.
    const mount = check.repos.find((m) => m.name === ctx.repo.name)!;
    pod.bases.push({ ref: mount.ref, files: baseFiles });
    const head = testResults.map((r) => {
      const f = r.name.slice("/work/".length);
      return pod.listed[f] ? fileFrom({ bare: ctx.bare, sha: ctx.sha }, f, pod.listed[f].head, "/work") : r;
    });
    const base = baseFiles.split(" ").map((f) => fileFrom({ bare: ctx.bare, sha: mount.ref }, f, pod.listed[f].base, check.env.AFK_BASE_ROOT));
    const both = `{"afkHead":${JSON.stringify({ testResults: head, fileTimes: "whole" })},"afkBase":${pod.noBase ? "null" : JSON.stringify({ testResults: base, fileTimes: "whole" })}}`;
    return { state: "passed", output: "ran", report: { text: both } };
  };
  const scan: import("./check-place").CheckPlace["run"] = async (_ctx, _file, checks) => checks.map((c) => ({ name: c.name, state: "passed" as const, output: "no leaks found" }));
  return { ...real, placeFor: () => ({ ...real.placeFor(null), where: "cell", run: scan, readReport }) };
});

const db = { ...(await import("./store/bound/products")), ...(await import("./store/bound/sessions")), ...(await import("./store/bound/todo-writes")), ...(await import("./store/bound/verifications")), ...(await import("./store/bound/verify-asks")) };
const { BY_HUMAN } = await import("./domain/todos");
const { askVerify, briefOf, TESTS_BEFORE_ROUND_MS } = await import("./verify");
const { codeHealthOfBranch, secretsOfBranch } = await import("./lander");
const { testTimesOfBranch } = await import("./test-times-run");
const { bareOf } = await import("./delivery/verdicts");
const { GITLEAKS_FOUND_EXIT } = await import("./public-guard");
const docs = await import("./store/bound/docs");

const AUTHOR = ["-c", "user.email=s@afk.invalid", "-c", "user.name=session"];
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

const CHECKS = [
  "image: node:24",
  "checks:",
  "  suite:",
  "    run: vitest run",
  "    report: test-results/vitest.json",
  "    tests:",
  '      files: ["**/*.test.ts"]',
  "      run: vitest run --maxWorkers=2 $AFK_TEST_FILES",
  "",
].join("\n");

/** Main's test file: enough lines beside its one test that a branch adding two keeps git's rename of it. */
const HELD = `import { it } from "vitest";\n${Array.from({ length: 12 }, (_, i) => `// line ${i}\n`).join("")}it("reads a", () => {});\n`;

/** A product whose main declares `checks` and holds a.test.ts with one test, a Do's todo and a work clone. */
async function world(checks = CHECKS, more: Record<string, string> = {}) {
  const p = await db.createProduct(`times ${Math.random().toString(36).slice(2)}`);
  const repo = await db.createProductRepo(p.id, "app");
  await db.updateProductRepo(p.id, "app", { lander: true });
  initRepo(repo.localPath);
  commitFiles(repo.localPath, { "README.md": "hi\n", ".afk/checks.yaml": checks, "src/a.test.ts": HELD, ...more }, "init");
  const product = (await db.getProduct(p.id))!;
  const bare = await bareOf(product, "app");
  const work = path.join(sandbox.home, `work-${product.slug}`);
  execFileSync("git", ["clone", "-q", bare, work], { cwd: tmpdir() });
  const todo = await db.createTodo(product.id, "Change a", BY_HUMAN);
  const doSession = await db.createSession("todo", todo.id, "Do", "do");
  pod.times = {};
  pod.flaky = [];
  pod.asked = [];
  pod.hold = false;
  pod.stopped = [];
  pod.untimed = [];
  pod.noReport = false;
  pod.listed = {};
  pod.noBase = false;
  pod.bases = [];
  return { product, bare, work, todo, doSession };
}

type World = Awaited<ReturnType<typeof world>>;

function push(w: World, message: string, files: Record<string, string>) {
  for (const [f, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(w.work, f)), { recursive: true });
    writeFileSync(path.join(w.work, f), text);
  }
  git(w.work, "add", "-A");
  git(w.work, ...AUTHOR, "commit", "-q", "--allow-empty", "-m", message);
  git(w.bare, "fetch", "-q", "--force", w.work, `+HEAD:refs/heads/s/${w.todo.ref}/a`);
}

const ask = async (w: World) => askVerify((await db.getProduct(w.product.id))!, (await db.getTodo(w.todo.id))!, w.doSession.id, { repo: "app", branch: "a", proof: "p" }, secretsOfBranch, codeHealthOfBranch, testTimesOfBranch);
const NEW = `${HELD}it("waits out the poll", () => {});\nit("is quick", () => {});\n`;

describe("the test-time run before the round (AFK-11679)", () => {
  it("refuses a new test past the bound that no body explains, naming it with its time, and opens the round once a body does, with the test in the brief", async () => {
    const w = await world();
    pod.times = { "reads a": 3_000, "waits out the poll": 2_500, "is quick": 40 };
    push(w, "The a file waits out the poll", { "src/a.test.ts": NEW, "src/a.ts": "export const a = 1;\n", "notes.md": "x\n" });
    const refused = await ask(w);
    expect(typeof refused).toBe("string");
    // Only the new test past the bound: "reads a" is the base's, "is quick" is under it.
    expect(refused).toMatch(/^afk's test-time run found 1 test this branch adds that runs past 1\.00 s, with no commit body explaining it\. No Verify was asked for\./);
    expect(refused).toContain('\n`src/a.test.ts` "the a file › waits out the poll": 2.50 s (bound 1.00 s)');
    expect(refused).not.toContain("reads a");
    expect(refused).not.toContain("is quick");
    // The run took only the changed test file, in a pod sized by tests:, by its own command.
    expect(pod.asked).toEqual([{ files: "src/a.test.ts", run: "vitest run --maxWorkers=2 $AFK_TEST_FILES", memoryBytes: 4 * 1024 ** 3, cpuMillis: 2000 }]);
    expect(await db.verificationsOf(w.todo.id)).toEqual([]);
    expect((await db.verifyAsksOf(w.todo.id)).map((a) => [a.outcome, a.refusedBy])).toEqual([["refused", ["test_times"]]]);

    push(w, "The poll's test explains its time", { "notes.md": "y\n" });
    git(w.work, ...AUTHOR, "commit", "-q", "--amend", "-m", "The poll's test explains its time\n\nsrc/a.test.ts's \"waits out the\npoll\" keeps its Test time: it is the poller's own edge.");
    git(w.bare, "fetch", "-q", "--force", w.work, `+HEAD:refs/heads/s/${w.todo.ref}/a`);
    const asked = await ask(w);
    if (typeof asked === "string") throw new Error(asked);
    expect(asked.verification.round).toBe(1);
    expect(asked.notice).toBeUndefined();
    const brief = (await briefOf(asked.verification))!;
    expect(brief.findings.testTimes).toBe('1 test this branch adds runs past 1.00 s, each explained in a commit body for you to judge:\n`src/a.test.ts` "the a file › waits out the poll": 2.50 s (bound 1.00 s)');
  });

  it("names nothing for new tests under the bound, and runs nothing for a branch that changes no test file", async () => {
    const w = await world();
    pod.times = { "reads a": 10, "waits out the poll": 900, "is quick": 40 };
    push(w, "The a file grows", { "src/a.test.ts": NEW });
    const asked = await ask(w);
    if (typeof asked === "string") throw new Error(asked);
    expect(asked.notice).toBeUndefined();
    expect((await briefOf(asked.verification))!.findings.testTimes).toBe("no test this branch adds runs past 1.00 s");

    const v = await world();
    push(v, "The a file says b", { "src/a.ts": "export const a = 2;\n" });
    const other = await ask(v);
    if (typeof other === "string") throw new Error(other);
    expect(pod.asked).toEqual([]);
    expect((await briefOf(other.verification))!.findings.testTimes).toBeUndefined();
  });

  it("holds a test whose title the base held under the file's old name, names a flaky one as flaky, and names a file its report didn't time", async () => {
    const w = await world();
    pod.times = { "reads a": 3_000, "waits out the poll": 2_000, "is quick": 40 };
    pod.flaky = ["waits out the poll"];
    pod.untimed = ["mac/c.test.ts"];
    git(w.work, "mv", "src/a.test.ts", "src/b.test.ts");
    push(w, "The a file's test moves, and a mac test joins", { "src/b.test.ts": NEW, "mac/c.test.ts": "x\n", "docs/odd name.test.ts": "x\n" });
    const asked = await ask(w);
    if (typeof asked === "string") throw new Error(asked);
    expect(pod.asked[0].files.split(" ").sort()).toEqual(["mac/c.test.ts", "src/b.test.ts"]);
    expect(asked.notice).toBe(
      'afk\'s test-time run over your branch named flaky rather than slow, as each failed and then passed on its retry: `src/b.test.ts` "the a file › waits out the poll": 2.00 s (bound 1.00 s); and didn\'t time `mac/c.test.ts`, which its report holds no test of (a file outside the check\'s project, or one that won\'t load); and couldn\'t pass "docs/odd name.test.ts", whose path holds a character it passes none with.',
    );
  });

  it("starts no pod where a gate that needs none refuses the ask, and says only that gate (AFK-14079)", async () => {
    const w = await world();
    pod.hold = true;
    push(w, `The a file ${"waits ".repeat(20)}`, { "src/a.test.ts": NEW });
    const refused = await ask(w);
    expect(typeof refused).toBe("string");
    expect(pod.asked).toEqual([]);
    expect((await db.verifyAsksOf(w.todo.id)).map((a) => a.refusedBy)).toEqual([["subject_length"]]);
  });

  it("stops its pod once another gate's pod refuses the ask, and says only that gate", async () => {
    const w = await world();
    pod.hold = true;
    push(w, "The a file grows", { "src/a.test.ts": NEW });
    const started = new Promise<void>((resolve) => (pod.started = resolve));
    onTestFinished(() => void (pod.started = null));
    // gitleaks finds a secret once the test-time pod is asked for.
    const found = async () => (await started, { name: "secrets", state: "failed" as const, exitCode: GITLEAKS_FOUND_EXIT, output: "Finding: KEY=REDACTED" });
    const refused = await askVerify((await db.getProduct(w.product.id))!, (await db.getTodo(w.todo.id))!, w.doSession.id, { repo: "app", branch: "a", proof: "p" }, found, async () => null, testTimesOfBranch);
    expect(refused).toMatch(/^gitleaks found a secret/);
    expect(pod.stopped).toEqual(["another gate refused the ask"]);
    expect((await db.verifyAsksOf(w.todo.id)).map((a) => a.refusedBy)).toEqual([["secrets"]]);
  });

  it("stops its pod past its bound and opens the round with a notice, recording the ask as opened", async () => {
    const w = await world();
    pod.hold = true;
    push(w, "The a file grows", { "src/a.test.ts": NEW });
    const started = new Promise<void>((resolve) => (pod.started = resolve));
    onTestFinished(() => void (pod.started = null));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    onTestFinished(() => void vi.useRealTimers());
    // The secrets scan and the code-health reading find nothing at once, so only the test-time run meets the clock.
    const nothing = async () => null;
    const pending = askVerify((await db.getProduct(w.product.id))!, (await db.getTodo(w.todo.id))!, w.doSession.id, { repo: "app", branch: "a", proof: "p" }, nothing, nothing, testTimesOfBranch);
    await started;
    await vi.advanceTimersByTimeAsync(TESTS_BEFORE_ROUND_MS);
    const asked = await pending;
    if (typeof asked === "string") throw new Error(asked);
    expect(asked.verification.round).toBe(1);
    expect(asked.notice).toBe("afk's test-time run over your branch gave no answer within 6 minutes, so this round opened with no test's time read and its pod was stopped. Give your Verify the times of the tests you added.");
    expect(pod.stopped).toEqual(["past its bound before the round"]);
    expect((await db.verifyAsksOf(w.todo.id)).map((a) => [a.outcome, a.refusedBy])).toEqual([["opened", []]]);
  });

  it("opens the round with a notice where its run gave no report, and its brief says so", async () => {
    const w = await world();
    pod.noReport = true;
    push(w, "The a file grows", { "src/a.test.ts": NEW });
    const asked = await ask(w);
    if (typeof asked === "string") throw new Error(asked);
    expect(asked.verification.round).toBe(1);
    expect(asked.notice).toBe("afk's test-time run over your branch couldn't run: its pod failed with no report it reads (the check wrote no report at test-results/vitest.json). This round opened with no test's time read: give your Verify the times of the tests you added.");
    expect((await briefOf(asked.verification))!.findings.testTimes).toBe("the run gave no times (it ended failed), so ask the Do for the times of the tests it added");
  });
});

describe("a listed file's time at both ends (AFK-14731)", () => {
  const LIST = "| File | Minutes a landing | What breaks | Home |\n|---|---|---|---|\n| `src/a.test.ts` | 0.010 | store (1) | *when touched* |\n";
  /** A world whose product lists src/a.test.ts, which holds one test at main, and `rows` more of `more`'s files. */
  async function listedWorld(more: Record<string, string> = {}, rows = "") {
    const w = await world(CHECKS, more);
    await docs.createDoc({ productId: w.product.id }, "Test shape files list", LIST + rows);
    return w;
  }
  const base = async (w: World) => git(w.bare, "rev-parse", "main");

  it("refuses a listed file the branch makes dearer than its base's time a test, naming both ends, and runs the base from its mount in the same pod", async () => {
    const w = await listedWorld();
    // 0.5 s a test at the base; three tests at the head in 2.7 s, against 1.5 s expected.
    pod.listed = { "src/a.test.ts": { base: 500, head: 2_700 } };
    push(w, "The a file seeds a store", { "src/a.test.ts": NEW });
    const refused = await ask(w);
    expect(typeof refused).toBe("string");
    expect(refused).toMatch(/^afk's test-time run found a file the Test shape files list names made dearer by this branch/);
    expect(refused).toContain("- `src/a.test.ts`: 1 test in 0.50 s (0.50 s a test) at the merge base and 3 tests in 2.70 s (0.90 s a test) at the head, against 1.50 s expected at the base's time a test.");
    expect(pod.bases).toEqual([{ ref: await base(w), files: "src/a.test.ts" }]);
    expect((await db.verifyAsksOf(w.todo.id)).map((a) => [a.outcome, a.refusedBy])).toEqual([["refused", ["test_times"]]]);
  });

  it("opens the round once a commit paragraph names the file and test time, quoting both ends beside its row in the brief", async () => {
    const w = await listedWorld();
    pod.listed = { "src/a.test.ts": { base: 500, head: 2_700 } };
    push(w, "The a file seeds a store", { "src/a.test.ts": NEW });
    git(w.work, ...AUTHOR, "commit", "-q", "--amend", "-m", "The a file seeds a store\n\n- src/a.test.ts: its test time rises, as each case now seeds the store it reads.");
    git(w.bare, "fetch", "-q", "--force", w.work, `+HEAD:refs/heads/s/${w.todo.ref}/a`);
    const asked = await ask(w);
    if (typeof asked === "string") throw new Error(asked);
    expect(asked.notice).toBeUndefined();
    const brief = (await briefOf(asked.verification))!;
    expect(brief.findings.testShape).toContain("`src/a.test.ts`, whose row reads \"store (1)\"");
    expect(brief.findings.testShape).toContain(", afk's test-time run reading 1 test in 0.50 s (0.50 s a test) at the merge base and 3 tests in 2.70 s (0.90 s a test) at the head, against 1.50 s expected at the base's time a test, dearer");
    // The test-time line keeps to the slow new tests.
    expect(brief.findings.testTimes).toBe("no test this branch adds runs past 1.00 s");
  });

  it("passes a rise from tests the branch adds at the file's own time a test, quoting both ends in the brief", async () => {
    const w = await listedWorld();
    pod.listed = { "src/a.test.ts": { base: 500, head: 1_600 } };
    push(w, "The a file grows", { "src/a.test.ts": NEW });
    const asked = await ask(w);
    if (typeof asked === "string") throw new Error(asked);
    expect(asked.notice).toBeUndefined();
    expect((await briefOf(asked.verification))!.findings.testShape).toContain(", afk's test-time run reading 1 test in 0.50 s (0.50 s a test) at the merge base and 3 tests in 1.60 s (0.53 s a test) at the head, against 1.50 s expected at the base's time a test.");
  });

  it("opens the round with a notice naming a listed file it couldn't time at the base, and the brief says so beside its row", async () => {
    const w = await listedWorld();
    pod.listed = { "src/a.test.ts": { base: 500, head: 2_700 } };
    pod.noBase = true;
    push(w, "The a file grows", { "src/a.test.ts": NEW });
    const asked = await ask(w);
    if (typeof asked === "string") throw new Error(asked);
    expect(asked.notice).toBe("afk's test-time run couldn't judge `src/a.test.ts` (the run at the merge base wrote no report), which the Test shape files list names: give your Verify each one's time and count of tests at the merge base and the head (rule 5.7).");
    expect((await briefOf(asked.verification))!.findings.testShape).toContain(", afk's test-time run reading unjudged, as the run at the merge base wrote no report");
  });

  it("runs at the base only a listed file the head's run takes whose base path the run can pass, and refuses for neither of the others", async () => {
    // At main, a listed file under a path the run can't pass, and one the tests: check's files don't match.
    const odd = HELD.replace("reads a", "reads odd");
    const w = await listedWorld({ "src/odd name.test.ts": odd, "src/c.spec.ts": odd }, "| `src/odd name.test.ts` | 0.010 | store (1) | *when touched* |\n| `src/c.spec.ts` | 0.010 | store (1) | *when touched* |\n");
    // Each made far dearer, were either timed at the base.
    pod.listed = { "src/a.test.ts": { base: 500, head: 1_600 }, "src/odd name.test.ts": { base: 10, head: 900 }, "src/odd.test.ts": { base: 10, head: 900 }, "src/c.spec.ts": { base: 10, head: 900 } };
    git(w.work, "mv", "src/odd name.test.ts", "src/odd.test.ts");
    push(w, "The listed files grow", { "src/a.test.ts": NEW, "src/odd.test.ts": `${odd}// moved\n`, "src/c.spec.ts": `${odd}// changed\n` });
    const asked = await ask(w);
    if (typeof asked === "string") throw new Error(asked);
    expect(pod.asked[0].files.split(" ").sort()).toEqual(["src/a.test.ts", "src/odd.test.ts"]);
    expect(pod.bases).toEqual([{ ref: await base(w), files: "src/a.test.ts" }]);
    // Only the documents naming the renamed path speak; the test-time run says nothing.
    expect(asked.notice).not.toContain("test-time run");
  });
});

