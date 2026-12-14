import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { commitFiles, initRepo } from "./git-objects-testing";

/**
 * The eval-cases gate before a Verify round (AFK-12226), through
 * `askVerify`: main's checks file hands the eval suite back, the head
 * carries the generator, and a stand-in pod answers as `gen-eval-suite.mts
 * --cases-read` would, with the cases whose case.yaml it rewrote and each
 * case's digest. A changed case with no run recorded at its digest and no
 * reason refuses the ask; a run or a reason opens the round, and the brief
 * reads each.
 */
const sandbox = vi.hoisted(() => {
  const fs = require("node:fs");
  const p = require("node:path");
  const home = fs.mkdtempSync(p.join(require("node:os").tmpdir(), "afk-verify-cases-"));
  process.env.AFK_HOME = home;
  return { home };
});

/** The pod: what it says changed, each digest and the twin-only cases (unsaid, as an older generator), what it was asked kept in `asked`; while `hold` is set it answers only once stopped. */
const pod = vi.hoisted(() => ({
  changed: [] as string[],
  digests: {} as Record<string, string>,
  byCommandOnly: undefined as string[] | undefined,
  asked: [] as { run: string; report: string | null; memoryBytes: number; handsBack: string[] | null }[],
  hold: false,
  stopped: [] as string[],
  started: null as null | (() => void),
}));
vi.mock("./check-place", async (orig) => {
  const real = await orig<typeof import("./check-place")>();
  const readReport: import("./check-place").CheckPlace["readReport"] = async (ctx, _file, check, mounts) => {
    if (check.name === "code-health") return { state: "passed", output: "", report: { text: '"end","0"\n' } };
    pod.asked.push({ run: check.run ?? "", report: check.report, memoryBytes: check.memoryBytes, handsBack: check.handsBack });
    pod.started?.();
    if (pod.hold) {
      await new Promise<void>((resolve) => mounts.signal?.addEventListener("abort", () => resolve()));
      // A Verify ask's own pod, which evicts no Do (AFK-14079).
      pod.stopped.push(`${ctx.evictsNoDo ? "" : "evicting: "}${mounts.signal?.reason}`);
      return { state: "stopped", output: "stopped", report: null };
    }
    return { state: "passed", output: "[afk] eval-cases", report: { text: JSON.stringify({ changed: pod.changed, digests: pod.digests, byCommandOnly: pod.byCommandOnly }) } };
  };
  const scan: import("./check-place").CheckPlace["run"] = async (_ctx, _file, checks) => checks.map((c) => ({ name: c.name, state: "passed" as const, output: "no leaks found" }));
  return { ...real, placeFor: () => ({ ...real.placeFor(null), where: "cell", run: scan, readReport }) };
});

const db = { ...(await import("./store/bound/products")), ...(await import("./store/bound/sessions")), ...(await import("./store/bound/todo-writes")), ...(await import("./store/bound/verifications")), ...(await import("./store/bound/verify-asks")) };
const { BY_HUMAN } = await import("./domain/todos");
const { askVerify, briefOf, EVAL_CASES_BEFORE_ROUND_MS } = await import("./verify");
const { codeHealthOfBranch, secretsOfBranch } = await import("./lander");
const { EVAL_ENDED_EVENT } = await import("./eval-cases");
const { bareOf } = await import("./delivery/verdicts");

const AUTHOR = ["-c", "user.email=s@afk.invalid", "-c", "user.name=session"];
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

const CHECKS = [
  "image: node:24",
  "checks:",
  "  copies:",
  "    run: node scripts/gen-eval-suite.mts --check",
  "    hands_back: [plugin/afk/evals, plugin/afk/evals-by-command]",
  "    memory: 3g",
  "",
].join("\n");

/** A product whose main hands the suite back and carries the generator and two cases, a Do's todo and a work clone. */
async function world() {
  const p = await db.createProduct(`cases ${Math.random().toString(36).slice(2)}`);
  const repo = await db.createProductRepo(p.id, "app");
  await db.updateProductRepo(p.id, "app", { lander: true });
  initRepo(repo.localPath);
  commitFiles(
    repo.localPath,
    {
      ".afk/checks.yaml": CHECKS,
      "scripts/gen-eval-suite.mts": "// the generator\n",
      "plugin/afk/evals/ops-files/case.yaml": "prompt: a\n",
      "plugin/afk/evals/mocks/harness/_tools.json": "{}\n",
      "plugin/afk/evals/ops-files/tools-overlay.json": "{}\n",
      "plugin/afk/evals/do-lands/case.yaml": "prompt: b\n",
      "src/brief.ts": "export const brief = 'a';\n",
    },
    "init",
  );
  const product = (await db.getProduct(p.id))!;
  const bare = await bareOf(product, "app");
  const work = path.join(sandbox.home, `work-${product.slug}`);
  execFileSync("git", ["clone", "-q", bare, work], { cwd: tmpdir() });
  const todo = await db.createTodo(product.id, "Change the brief", BY_HUMAN);
  const doSession = await db.createSession("todo", todo.id, "Do", "do");
  pod.changed = [];
  pod.digests = { "ops-files": "d-ops-head", "do-lands": "d-do" };
  pod.byCommandOnly = undefined;
  pod.asked = [];
  pod.hold = false;
  pod.stopped = [];
  return { product, bare, work, todo, doSession };
}

type World = Awaited<ReturnType<typeof world>>;

function push(w: World, message: string, files: Record<string, string>): string {
  for (const [f, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(w.work, f)), { recursive: true });
    writeFileSync(path.join(w.work, f), text);
  }
  git(w.work, "add", "-A");
  git(w.work, ...AUTHOR, "commit", "-q", "--allow-empty", "-m", message);
  git(w.bare, "fetch", "-q", "--force", w.work, `+HEAD:refs/heads/s/${w.todo.ref}/a`);
  return git(w.work, "rev-parse", "HEAD");
}

/** A run `run_eval` recorded on `session` as ended, at `commit`, with each case's digest there. */
const ran = (session: string, run: string, at: { commit: string; cases: Record<string, string>; repo?: string }) =>
  db.appendSessionEvent(session, EVAL_ENDED_EVENT, { run, repo: at.repo ?? "app", commit: at.commit, state: "passed", cases: at.cases });

const ask = async (w: World, uncovered?: { case: string; why: string }[]) =>
  askVerify((await db.getProduct(w.product.id))!, (await db.getTodo(w.todo.id))!, w.doSession.id, { repo: "app", branch: "a", proof: "p", uncovered }, secretsOfBranch, codeHealthOfBranch);

describe("the eval-cases gate before the round (AFK-12226)", () => {
  it("refuses a branch whose regenerated briefing changes a case no run covers, naming the run_eval call, and opens once a run at the head's digest is recorded", async () => {
    const w = await world();
    pod.changed = ["ops-files"];
    const head = push(w, "The brief says b", { "src/brief.ts": "export const brief = 'b';\n" });
    const refused = await ask(w);
    expect(typeof refused).toBe("string");
    expect(refused).toContain("Your branch changes the briefing of an eval case of the plugin suite");
    expect(refused).toContain('- ops-files: `run_eval({ branch: "a", case: "ops-files", max_cost_usd: <the case\'s ceiling> })`');
    expect(refused).not.toContain("do-lands");
    // The generator ran at the head, as main's suite check is sized, handing nothing back.
    expect(pod.asked).toEqual([{ run: "node --no-wasm-code-gc --import tsx scripts/gen-eval-suite.mts --cases-read .afk-eval-cases.json", report: ".afk-eval-cases.json", memoryBytes: 3 * 1024 ** 3, handsBack: null }]);
    expect(await db.verificationsOf(w.todo.id)).toEqual([]);
    expect((await db.verifyAsksOf(w.todo.id)).map((a) => [a.outcome, a.refusedBy])).toEqual([["refused", ["eval_cases"]]]);

    // A run at another digest of the case, or on another repo, counts for nothing.
    await ran(w.doSession.id, "run-old", { commit: head, cases: { "ops-files": "d-ops-before" } });
    await ran(w.doSession.id, "run-other", { commit: head, cases: { "ops-files": "d-ops-head" }, repo: "web" });
    expect(typeof (await ask(w))).toBe("string");

    await ran(w.doSession.id, "run-1", { commit: head, cases: { "ops-files": "d-ops-head", "do-lands": "d-do" } });
    const asked = await ask(w);
    if (typeof asked === "string") throw new Error(asked);
    expect(asked.verification.round).toBe(1);
    expect(asked.notice).toBeUndefined();
    const brief = (await briefOf(asked.verification))!;
    expect(brief.findings.evalCases).toContain(`- ops-files: run run-1 through run_eval at ${head.slice(0, 12)}, whose text of the case is the head's`);
  });

  it("counts a run an earlier session on the todo made at an earlier commit whose digest of the case is the head's", async () => {
    const w = await world();
    pod.changed = ["ops-files"];
    const first = push(w, "The brief says b", { "src/brief.ts": "export const brief = 'b';\n" });
    const earlier = await db.createSession("todo", w.todo.id, "Do", "do");
    await ran(earlier.id, "run-early", { commit: first, cases: { "ops-files": "d-ops-head" } });
    push(w, "The brief's test grows", { "src/brief.test.ts": "// a test\n" });
    const asked = await ask(w);
    if (typeof asked === "string") throw new Error(asked);
    expect((await briefOf(asked.verification))!.findings.evalCases).toContain(`- ops-files: run run-early through run_eval at ${first.slice(0, 12)}`);
  });

  it("opens the round on a reason the Do names, and its brief quotes the reason; a reason for a case not changed is left out", async () => {
    const w = await world();
    pod.changed = ["ops-files"];
    push(w, "The brief says b", { "src/brief.ts": "export const brief = 'b';\n" });
    const asked = await ask(w, [
      { case: "ops-files", why: "its scenario never reaches the Google platform" },
      { case: "do-lands", why: "not changed" },
    ]);
    if (typeof asked === "string") throw new Error(asked);
    const lines = (await briefOf(asked.verification))!.findings.evalCases!;
    expect(lines).toContain(`- ops-files: not run; the Do says it doesn't cover the change: "its scenario never reaches the Google platform"`);
    expect(lines).not.toContain("do-lands");
  });

  it("names the by-command tag in the call for a case that is only a command-mode twin, the plain call beside it, and opens once that run is recorded (AFK-14004)", async () => {
    const w = await world();
    pod.changed = ["ops-files", "do-lands", "twin-only"];
    pod.digests = { ...pod.digests, "twin-only": "d-twin" };
    // do-lands has a twin as well as its original, so a plain run of it reads both.
    pod.byCommandOnly = ["twin-only"];
    const head = push(w, "The brief says b", { "src/brief.ts": "export const brief = 'b';\n" });
    const refused = await ask(w);
    expect(refused).toContain('- twin-only: `run_eval({ branch: "a", case: "twin-only", tag: "by-command", max_cost_usd: <the case\'s ceiling> })`');
    expect(refused).toContain('- ops-files: `run_eval({ branch: "a", case: "ops-files", max_cost_usd: <the case\'s ceiling> })`');
    expect(refused).toContain('- do-lands: `run_eval({ branch: "a", case: "do-lands", max_cost_usd: <the case\'s ceiling> })`');

    // The by-command run's report names the twin as the plain run's names the others, and counts the same.
    await ran(w.doSession.id, "run-plain", { commit: head, cases: { "ops-files": "d-ops-head", "do-lands": "d-do" } });
    expect(await ask(w)).toContain('- twin-only: `run_eval({ branch: "a", case: "twin-only", tag: "by-command"');
    await ran(w.doSession.id, "run-twin", { commit: head, cases: { "twin-only": "d-twin" } });
    const asked = await ask(w);
    if (typeof asked === "string") throw new Error(asked);
    expect((await briefOf(asked.verification))!.findings.evalCases).toContain(`- twin-only: run run-twin through run_eval at ${head.slice(0, 12)}, whose text of the case is the head's`);
  });

  it("refuses a case.yaml the diff itself changes, though the generator rewrites nothing at the head", async () => {
    const w = await world();
    push(w, "The do-lands case reads c", { "plugin/afk/evals/do-lands/case.yaml": "prompt: c\n" });
    const refused = await ask(w);
    expect(refused).toContain('- do-lands: `run_eval({ branch: "a", case: "do-lands"');
  });

  it("leaves untouched a branch whose regeneration changes only the shared catalogue or an overlay, or no case, with no line in the brief", async () => {
    const w = await world();
    push(w, "A tool's words change", { "plugin/afk/evals/mocks/harness/_tools.json": "{ \"tools\": [1] }\n", "plugin/afk/evals/ops-files/tools-overlay.json": "{ \"tools\": [1] }\n", "src/brief.ts": "export const brief = 'c';\n" });
    const asked = await ask(w);
    if (typeof asked === "string") throw new Error(asked);
    expect(asked.notice).toBeUndefined();
    expect((await briefOf(asked.verification))!.findings.evalCases).toBeUndefined();
  });

  it("reads nothing on a repo whose head carries no generator", async () => {
    const w = await world();
    git(w.work, "rm", "-q", "scripts/gen-eval-suite.mts");
    push(w, "The generator goes", {});
    const asked = await ask(w);
    if (typeof asked === "string") throw new Error(asked);
    expect(pod.asked).toEqual([]);
  });

  it("stops its pod past its bound and opens the round with a notice, and the brief says the cases went unread with each reason given", async () => {
    const w = await world();
    pod.hold = true;
    push(w, "The brief says b", { "src/brief.ts": "export const brief = 'b';\n" });
    const started = new Promise<void>((resolve) => (pod.started = resolve));
    onTestFinished(() => void (pod.started = null));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    onTestFinished(() => void vi.useRealTimers());
    const nothing = async () => null;
    const pending = askVerify((await db.getProduct(w.product.id))!, (await db.getTodo(w.todo.id))!, w.doSession.id, { repo: "app", branch: "a", proof: "p", uncovered: [{ case: "ops-files", why: "never reached" }] }, nothing, nothing);
    await started;
    await vi.advanceTimersByTimeAsync(EVAL_CASES_BEFORE_ROUND_MS);
    const asked = await pending;
    if (typeof asked === "string") throw new Error(asked);
    expect(asked.notice).toBe("afk's regeneration of the eval suite at your head gave no answer within 6 minutes, so this round opened with no eval case read and its pod was stopped. Give your Verify each `run_eval` run of a case whose briefing your change touches (rule 1.2.1).");
    expect(pod.stopped).toEqual(["past its bound before the round"]);
    vi.useRealTimers();
    // The stopped pod's record is written as its run unwinds, beside the round's opening.
    const lines = await vi.waitFor(async () => {
      const said = (await briefOf(asked.verification))!.findings.evalCases;
      expect(said).toContain("couldn't regenerate");
      return said!;
    });
    expect(lines).toContain("afk couldn't regenerate the eval suite at this head (its pod stopped with no list of cases), so no case was read: read rule 1.2.1 against the change by hand");
    expect(lines).toContain('- ops-files: the Do says it doesn\'t cover the change: "never reached"');
  });
});
