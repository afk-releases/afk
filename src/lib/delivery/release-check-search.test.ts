import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { CheckPlace } from "../check-place";
import type { CheckRun } from "../domain/chrome-status";

/*
 * The search for the landing that broke a red release run (AFK-11882): the
 * bisection over a scripted range, and the search itself over a repo whose
 * probes run in a stand-in place, recorded as `listed`, naming the culprit
 * on the incident and on its own todo.
 */

/** Whichever place a product is given here, keyed by its id; the real one otherwise. */
const places = vi.hoisted(() => ({ of: new Map<string, unknown>() }));
vi.mock("../check-place", async (actual) => {
  const real = await actual<typeof import("../check-place")>();
  return { ...real, placeFor: (p: { id: string } | null) => ((p && places.of.get(p.id)) as ReturnType<typeof real.placeFor> | undefined) ?? real.placeFor(p as never) };
});

const db = { ...(await import("../store/bound/products")), ...(await import("../store/bound/landings")), ...(await import("../store/bound/release-runs")), ...(await import("../store/bound/todo-writes")) };
const { prepareBare, bareRepoPath } = await import("../git-remote");
const { recorded } = await import("../check-place");
const { bisect, probeResult } = await import("./release-check-bisect");
const { newFiles, searchRed } = await import("./release-check-search");
const { tellIncident } = await import("./release-check-incident");
const { checkJudged } = await import("./release-check");
const { BY_HUMAN } = await import("../domain/todos");

type Probe = "fails" | "passes" | "lost" | null;

/** A scripted range: `results` answers each probe at a commit in turn, the last answer repeating. */
function scripted(results: Record<string, Probe[]>) {
  const asked: string[] = [];
  const probe = async (sha: string) => {
    asked.push(sha);
    const r = results[sha];
    return r.length > 1 ? r.shift()! : r[0];
  };
  return { asked, probe };
}

const P = (n: number) => ({ ref: `AFK-${n}`, sha: `c${n}` });
const BASE = { ref: null, sha: "c0" };

describe("the bisection (AFK-11882)", () => {
  it("names the first landing whose run fails where the one before passes, probing the red commit first and confirming both", async () => {
    const points = [1, 2, 3, 4, 5, 6, 7].map(P);
    const s = scripted(Object.fromEntries(points.map((p, i) => [p.sha, [i >= 4 ? "fails" : "passes"]])));
    expect(await bisect(BASE, points, s.probe)).toEqual({ kind: "culprit", at: P(5), before: P(4) });
    expect(s.asked[0]).toBe("c7");
    // Halving: 7 landings take three probes to the edge, then one more of each side.
    expect(s.asked).toEqual(["c7", "c3", "c5", "c4", "c5", "c4"]);
  });

  it("names the first landing, with the passed release commit as the place before it", async () => {
    const points = [1, 2, 3].map(P);
    const s = scripted({ c0: ["passes"], c1: ["fails"], c2: ["fails"], c3: ["fails"] });
    expect(await bisect(BASE, points, s.probe)).toEqual({ kind: "culprit", at: P(1), before: BASE });
  });

  it("names no landing where the files pass alone at the red commit", async () => {
    const s = scripted({ c1: ["passes"], c2: ["passes"] });
    const found = await bisect(BASE, [P(1), P(2)], s.probe);
    expect(found).toEqual({ kind: "none", why: "they pass when run alone at c2, so they fail only beside the rest of the whole run, or flaked" });
    expect(s.asked).toEqual(["c2"]);
  });

  it("names no landing where a second run flips", async () => {
    const s = scripted({ c0: ["passes"], c1: ["passes"], c2: ["fails", "passes"], c3: ["fails"] });
    expect(await bisect(BASE, [P(1), P(2), P(3)], s.probe)).toEqual({ kind: "none", why: "a second run of them at c2 gave another result than the first, so they flake" });
  });

  it("names no landing where every landing passes and a commit no landing landed fails", async () => {
    const s = scripted({ c1: ["passes"], c2: ["passes"], c9: ["fails"] });
    expect(await bisect(BASE, [P(1), P(2), { ref: null, sha: "c9" }], s.probe)).toEqual({ kind: "none", why: "every landing's own run of them passes, and c9, which no landing landed, fails them" });
  });

  it("gives up on a probe the line lost, and stops where the incident closed", async () => {
    expect(await bisect(BASE, [P(1), P(2)], scripted({ c2: ["lost"] }).probe)).toEqual({ kind: "none", why: "the line lost 3 probes of them at c2, so afk couldn't finish the search" });
    expect(await bisect(BASE, [P(1), P(2)], scripted({ c2: ["fails"], c1: [null] }).probe)).toEqual({ kind: "stopped" });
  });

  it("reads a probe's run for the files: a failure of other files passes them, and a failure with no report fails them", () => {
    expect(probeResult("failed", ["a"], ["a", "b"])).toBe("fails");
    expect(probeResult("failed", ["c"], ["a"])).toBe("passes");
    expect(probeResult("failed", null, ["a"])).toBe("fails");
    expect(probeResult("passed", null, ["a"])).toBe("passes");
    expect(probeResult("interrupted", null, ["a"])).toBe("lost");
    expect(probeResult("skipped", [], ["a"])).toBe("lost");
  });

  it("searches only the files the incident's earlier red runs didn't fail", () => {
    const run = (files: string[]) => ({ failedFiles: files }) as CheckRun;
    expect(newFiles(run(["a", "b", "c"]), [run(["a"]), run(["c"])])).toEqual(["b"]);
    expect(newFiles(run(["a"]), [])).toEqual(["a"]);
  });
});

const AUTHOR = ["-c", "user.email=s@afk.invalid", "-c", "user.name=session"];
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
const CHECKS = `image: node:24\nchecks:\n  suite:\n    run: echo suite\n    report: test-results/vitest.json\n`;
const GATE = { repo: "app", check: "suite" };

/** A vitest-json-report in which `failing` fail and every other listed file passes. */
const report = (files: readonly string[], failing: readonly string[]) =>
  JSON.stringify({
    fileTimes: "whole",
    testResults: files.map((f) => ({ name: `/work/${f}`, startTime: 0, endTime: 10, assertionResults: [{ ancestorTitles: [], title: "t", status: failing.includes(f) ? "failed" : "passed", failureMessages: failing.includes(f) ? ["no"] : [] }] })),
  });

/**
 * A product whose repo lands `n` landings after a release commit, each by
 * its own todo; `breaks` says at which commits the stand-in place fails
 * src/a.test.ts, or the file its report names as `named`. Each probe the
 * place runs is noted with its kind and list.
 */
async function world(n: number, breaks: (index: number) => boolean, opts: { addsAt?: number; named?: string } = {}) {
  const p = await db.createProduct(`search ${Math.random().toString(36).slice(2)}`);
  const repo = await db.createProductRepo(p.id, "app");
  mkdirSync(path.join(repo.localPath, ".afk"), { recursive: true });
  mkdirSync(path.join(repo.localPath, "src"), { recursive: true });
  git(repo.localPath, "init", "-q", "-b", "main");
  writeFileSync(path.join(repo.localPath, ".afk/checks.yaml"), CHECKS);
  if (opts.addsAt === undefined) writeFileSync(path.join(repo.localPath, "src/a.test.ts"), "0");
  git(repo.localPath, "add", ".");
  git(repo.localPath, ...AUTHOR, "commit", "-qm", "The release commit");
  const product = (await db.getProduct(p.id))!;
  const bare = bareRepoPath(product.slug, "app");
  await prepareBare(bare, repo.localPath);
  const shas = [git(repo.localPath, "rev-parse", "HEAD")];
  const todos = [];
  for (let i = 1; i <= n; i++) {
    writeFileSync(path.join(repo.localPath, i === opts.addsAt ? "src/a.test.ts" : "f.txt"), String(i));
    git(repo.localPath, "add", ".");
    git(repo.localPath, ...AUTHOR, "commit", "-qm", `Landing ${i}`);
    const sha = git(repo.localPath, "rev-parse", "HEAD");
    const todo = await db.createTodo(p.id, `Landing ${i}`, BY_HUMAN);
    const l = await db.createLanding({ productId: p.id, repoName: "app", sessionId: "do", ref: todo.ref, branch: "b", headSha: sha });
    await db.updateLanding(l.id, { state: "landed", landedSha: sha });
    shas.push(sha);
    todos.push(todo);
  }
  git(bare, "fetch", "-q", repo.localPath, "+main:main");
  const probes: string[] = [];
  places.of.set(product.id, {
    where: "cell",
    run: async (ctx, _file, checks) => {
      const i = shas.indexOf(ctx.sha);
      probes.push(`${i}:${ctx.changed?.join(",") ?? "none"}`);
      const failing = breaks(i) ? [opts.named ?? "src/a.test.ts"] : [];
      return Promise.all(checks.map((c) => recorded(ctx, c, async () => ({ name: c.name, state: failing.length ? ("failed" as const) : ("passed" as const), output: "", report: { text: report(ctx.changed ?? [], failing) } }))));
    },
  } as Partial<CheckPlace> as CheckPlace);
  return { product, shas, todos, probes };
}

/** A release run at `sha`, ended `state` with `failed` its failing files, and its incident told where red. */
async function releaseRun(w: Awaited<ReturnType<typeof world>>, sha: string, state: "passed" | "failed", failed: string[] = []) {
  const run = await db.startCheckRun({ productId: w.product.id, repoName: "app", landingId: null, name: "suite", trigger: "release", sha });
  await db.finishCheckRun(run.id, state, "");
  if (state === "failed") await db.recordReleaseFailures(run.id, failed);
  const [row] = (await db.releaseRunsAt(w.product.id, "app", "suite", [sha])).filter((r) => r.id === run.id);
  if (state === "passed") return row;
  await tellIncident(w.product, GATE, row, []);
  return (await db.releaseRunsAt(w.product.id, "app", "suite", [sha])).find((r) => r.id === run.id)!;
}

const bodyOf = async (ref: string) => (await db.getTodo(ref))!.body;

describe("searching a red release run (AFK-11882)", () => {
  it("names the landing that broke it on the incident and on its own todo, its probes listed and never read by the gate", async () => {
    const w = await world(5, (i) => i >= 3);
    await releaseRun(w, w.shas[0], "passed");
    const red = await releaseRun(w, w.shas[5], "failed", ["src/a.test.ts"]);
    await searchRed(w.product, GATE, red);
    const culprit = w.todos[2];
    expect(await bodyOf(red.incident!)).toContain(`\n\nBroken by ${culprit.ref}, landed as ${w.shas[3].slice(0, 7)}: its own run of the failing test files fails, and the landing before it passes`);
    expect(await bodyOf(culprit.ref)).toContain(`Its landing ${w.shas[3].slice(0, 7)} broke whole suite at release (${red.incident})`);
    // Each probe was handed the failing file alone, and recorded as listed against the red run.
    expect(w.probes.every((p) => p.endsWith(":src/a.test.ts"))).toBe(true);
    const probes = await db.releaseProbesOf(w.product.id, GATE, red.id);
    expect(probes.map((r) => r.trigger)).toEqual(probes.map(() => "listed"));
    expect(probes.length).toBe(w.probes.length);
    // A passing probe never meets the gate: the gate reads no run at the commit before the culprit.
    const passed = probes.find((r) => r.sha === w.shas[2] && r.state === "passed");
    expect(passed).toBeDefined();
    expect(checkJudged(GATE, [w.shas[2]], await db.releaseRunsAt(w.product.id, "app", "suite", [w.shas[2]])).item.met).toBe(false);
    expect((await db.releaseRunsAt(w.product.id, "app", "suite", [red.sha]))[0].searchedAt).not.toBeNull();
  });

  it("probes a test file the range added only from the landing that added it", async () => {
    const w = await world(4, (i) => i >= 2, { addsAt: 2 });
    await releaseRun(w, w.shas[0], "passed");
    const red = await releaseRun(w, w.shas[4], "failed", ["src/a.test.ts"]);
    await searchRed(w.product, GATE, red);
    expect(await bodyOf(red.incident!)).toContain(`Broken by ${w.todos[1].ref}, landed as ${w.shas[2].slice(0, 7)}`);
    // No probe ran where the file wasn't there.
    expect(w.probes.some((p) => p.startsWith("0:") || p.startsWith("1:"))).toBe(false);
  });

  it("hands every probe a failing file the red commit's tree lacks, as a report naming no repo path", async () => {
    const w = await world(3, (i) => i >= 2, { named: "menu/lists the dishes" });
    await releaseRun(w, w.shas[0], "passed");
    const red = await releaseRun(w, w.shas[3], "failed", ["menu/lists the dishes"]);
    await searchRed(w.product, GATE, red);
    expect(await bodyOf(red.incident!)).toContain(`Broken by ${w.todos[1].ref}, landed as ${w.shas[2].slice(0, 7)}`);
    expect(w.probes.map((p) => p.split(":")[0]).sort()).toEqual(["1", "1", "2", "2", "3"]);
  });

  it("says no single landing fails them, naming the range, where they pass alone at the red commit", async () => {
    const w = await world(2, () => false);
    await releaseRun(w, w.shas[0], "passed");
    const red = await releaseRun(w, w.shas[2], "failed", ["src/a.test.ts"]);
    await searchRed(w.product, GATE, red);
    const body = await bodyOf(red.incident!);
    expect(body).toContain(
      `No single landing fails these tests alone: they pass when run alone at ${w.shas[2].slice(0, 7)}, so they fail only beside the rest of the whole run, or flaked. The range searched: ${w.shas[0].slice(0, 7)} to ${w.shas[2].slice(0, 7)}, landings ${w.todos.map((t) => t.ref).join(", ")}.`,
    );
  });

  it("searches nothing where the run named no failing file, and says so", async () => {
    const w = await world(2, () => true);
    await releaseRun(w, w.shas[0], "passed");
    const red = await releaseRun(w, w.shas[2], "failed", []);
    await searchRed(w.product, GATE, red);
    expect(w.probes).toEqual([]);
    expect(await bodyOf(red.incident!)).toContain("No single landing fails these tests alone: the run named no failing test file, so afk couldn't probe the landings");
  });

  it("reads back the probes a search cut off already ran, and stops once the incident closed", async () => {
    const w = await world(5, (i) => i >= 3);
    await releaseRun(w, w.shas[0], "passed");
    const red = await releaseRun(w, w.shas[5], "failed", ["src/a.test.ts"]);
    // An earlier life probed the red commit and the middle, then the hub restarted.
    for (const i of [5, 2]) {
      const p = await db.startCheckRun({ productId: w.product.id, repoName: "app", landingId: null, name: "suite", trigger: "listed", sha: w.shas[i] });
      await db.finishCheckRun(p.id, i >= 3 ? "failed" : "passed", "");
      await db.markReleaseProbe(p.id, red.id, i >= 3 ? ["src/a.test.ts"] : []);
    }
    await searchRed(w.product, GATE, red);
    expect(w.probes.map((p) => Number(p.split(":")[0]))).toEqual([3, 3, 2]);
    expect(await bodyOf(red.incident!)).toContain(`Broken by ${w.todos[2].ref}`);

    const closed = await world(3, (i) => i >= 1);
    await releaseRun(closed, closed.shas[0], "passed");
    const red2 = await releaseRun(closed, closed.shas[3], "failed", ["src/a.test.ts"]);
    await db.setTodoState(null, (await db.getTodo(red2.incident!))!.id, "closed", "done");
    await searchRed(closed.product, GATE, red2);
    expect(closed.probes).toEqual([]);
    expect((await db.releaseRunsAt(closed.product.id, "app", "suite", [red2.sha]))[0].searchedAt).not.toBeNull();
  });

  it("searches a later red run for its new failing files alone, from the red run before it", async () => {
    const w = await world(4, (i) => i >= 3);
    await releaseRun(w, w.shas[0], "passed");
    const first = await releaseRun(w, w.shas[2], "failed", ["src/b.test.ts"]);
    await db.markReleaseSearched(first.id);
    const again = await releaseRun(w, w.shas[4], "failed", ["src/b.test.ts", "src/a.test.ts"]);
    expect(again.incident).toBe(first.incident);
    await searchRed(w.product, GATE, again);
    // From the first red run, where a.test.ts passed whole: landings 3 and 4 alone; both fail it, so 3 broke it, the red run before it passing.
    expect(w.probes.every((p) => p.endsWith(":src/a.test.ts"))).toBe(true);
    expect(await bodyOf(first.incident!)).toContain(`For the test files first failing at ${w.shas[4].slice(0, 7)}: Broken by ${w.todos[2].ref}`);
  });
});
