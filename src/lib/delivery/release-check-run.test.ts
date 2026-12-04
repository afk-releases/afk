import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { CheckOutcome, CheckPlace } from "../check-place";
import type { CheckRun } from "../domain/chrome-status";

/*
 * The release gate's runs (AFK-11878): a whole run of a check at a commit,
 * recorded as kind `release` with no landing, run in a stand-in place; a
 * run the line lost runs again up to three times, then the tech lead is
 * told once; a red run's report gives its failing files, and its incident
 * is filed in the plan's words, a later red run adding a Seen again line.
 */

/** Whichever place a product is given here, keyed by its id; the real one otherwise. */
const places = vi.hoisted(() => ({ of: new Map<string, unknown>() }));
vi.mock("../check-place", async (actual) => {
  const real = await actual<typeof import("../check-place")>();
  return { ...real, placeFor: (p: { id: string } | null) => ((p && places.of.get(p.id)) as ReturnType<typeof real.placeFor> | undefined) ?? real.placeFor(p as never) };
});

const db = { ...(await import("../store/bound/products")), ...(await import("../store/bound/landings")), ...(await import("../store/bound/release-runs")) };
const { prepareBare, bareRepoPath } = await import("../git-remote");
const { connection } = await import("../store/bound/connection");
const { recorded } = await import("../check-place");
const { runKind } = await import("../check-place/shared");
const { failedFiles, settleSkips, startReleaseRun, wholeChecks } = await import("./release-check-run");
const { parseChecks } = await import("../checks");
const { commitState } = await import("./release-check");
const { tellIncident } = await import("./release-check-incident");
const { startSearch } = await import("./release-check-search");
const { commitLine } = await import("./release-check-lines");
const { requestNote, withRequestNote } = await import("../request-note");
const { currentCall, viaCommand } = await import("../call-via");
const { spawnCaller } = await import("../spawn-holds");
const { updateTodo } = await import("../store/bound/todo-writes");

const AUTHOR = ["-c", "user.email=s@afk.invalid", "-c", "user.name=session"];
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

const CHECKS = `image: node:24\nchecks:\n  suite:\n    run: echo suite\n    report: test-results/vitest.json\n`;

/** `suite` needing `build`, which runs first. */
const NEEDS = `image: node:24\nchecks:\n  build:\n    run: echo build\n  suite:\n    run: echo suite\n    needs: [build]\n`;

/** A product with one repo whose checks file declares `suite` (or `checks`), landed on its bare; `land` commits another file and returns its sha. */
async function world(outcomes: (n: number, name: string) => Omit<CheckOutcome, "name">, checks = CHECKS) {
  const p = await db.createProduct(`release ${Math.random().toString(36).slice(2)}`);
  const repo = await db.createProductRepo(p.id, "app");
  mkdirSync(path.join(repo.localPath, ".afk"), { recursive: true });
  git(repo.localPath, "init", "-q", "-b", "main");
  writeFileSync(path.join(repo.localPath, ".afk/checks.yaml"), checks);
  git(repo.localPath, "add", ".");
  git(repo.localPath, ...AUTHOR, "commit", "-qm", "The checks");
  const product = (await db.getProduct(p.id))!;
  const bare = bareRepoPath(product.slug, "app");
  await prepareBare(bare, repo.localPath);
  const land = (n: number) => {
    writeFileSync(path.join(repo.localPath, "f.txt"), String(n));
    git(repo.localPath, "add", ".");
    git(repo.localPath, ...AUTHOR, "commit", "-qm", `Change ${n}`);
    git(bare, "fetch", "-q", repo.localPath, "+main:main");
    return git(repo.localPath, "rev-parse", "HEAD");
  };
  let n = 0;
  const kinds: string[] = [];
  const place = {
    where: "cell",
    run: async (ctx, _file, checks) => {
      kinds.push(`${ctx.trigger}:${ctx.landingId}:${ctx.changed ?? "none"}:${checks.map((c) => `${c.name}/${c.shards ?? "whole"}`).join(",")}`);
      return Promise.all(checks.map((c) => recorded(ctx, c, async () => ({ name: c.name, ...outcomes(++n, c.name) }))));
    },
  } as Partial<CheckPlace> as CheckPlace;
  places.of.set(product.id, place);
  const told: { runs: string[] }[] = [];
  const refreshed: string[] = [];
  const w = {
    refresh: async (id: string) => void refreshed.push(id),
    tellLost: async (_p: unknown, _g: unknown, _sha: string, lost: CheckRun[]) => void told.push({ runs: lost.map((r) => r.id) }),
    search: startSearch,
  };
  return { product, land, kinds, told, refreshed, w };
}

const GATE = { repo: "app", check: "suite" };

/** Whether a red run's incident is filed: its ref written, past the claim's `pending`. */
const told = (r: CheckRun | undefined): boolean => r?.incident != null && r.incident !== "pending";

async function until<T>(read: () => Promise<T>, done: (v: T) => boolean): Promise<T> {
  for (let i = 0; i < 200; i++) {
    const v = await read();
    if (done(v)) return v;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error("never settled");
}

/** A vitest-json-report of two files, one with two failing tests. */
const REPORT = JSON.stringify({
  fileTimes: "whole",
  testResults: [
    { name: "/work/src/a.test.ts", startTime: 0, endTime: 1200, assertionResults: [{ ancestorTitles: ["a"], title: "adds", status: "failed", failureMessages: ["expected 2 to be 3\n  at a.test.ts:4"] }, { ancestorTitles: ["a"], title: "takes", status: "failed", failureMessages: ["boom"] }] },
    { name: "/work/src/b.test.ts", startTime: 0, endTime: 300, assertionResults: [{ ancestorTitles: ["b"], title: "reads", status: "passed", failureMessages: [] }] },
  ],
});

describe("a release run (AFK-11878)", () => {
  it("runs the check whole at the commit, recorded as kind release with no landing and no changed-paths list", async () => {
    const w = await world(() => ({ state: "passed", output: "ok" }));
    const sha = w.land(1);
    expect(startReleaseRun(w.product, GATE, sha, w.w)).toBe(true);
    // A second ask while it runs starts nothing.
    expect(startReleaseRun(w.product, GATE, sha, w.w)).toBe(false);
    const runs = await until(() => db.releaseRunsAt(w.product.id, "app", "suite", [sha]), (r) => r.length === 1 && r[0].state === "passed");
    expect(runs[0]).toMatchObject({ trigger: "release", landingId: null, sha });
    expect(w.kinds).toEqual(["release:null:none:suite/whole"]);
    await until(async () => w.refreshed, (r) => r.length === 1);
  });

  it("runs again what the line lost, filing nothing, and tells the tech lead once after the third", async () => {
    const w = await world(() => ({ state: "interrupted", output: "the pod was evicted" }));
    const sha = w.land(1);
    startReleaseRun(w.product, GATE, sha, w.w);
    const runs = await until(() => db.releaseRunsAt(w.product.id, "app", "suite", [sha]), (r) => r.length === 3 && r.every((x) => x.state === "interrupted"));
    await until(async () => w.told, (t) => t.length === 1);
    expect(w.told[0].runs.sort()).toEqual(runs.map((r) => r.id).sort());
    expect((await db.listOpenTodosForProduct(w.product.id)).length).toBe(0);
    // Asked again past the bound by hand, it runs, and nobody is told twice.
    startReleaseRun(w.product, GATE, sha, w.w);
    await until(() => db.releaseRunsAt(w.product.id, "app", "suite", [sha]), (r) => r.length === 4 && r.every((x) => x.state === "interrupted"));
    await new Promise((r) => setTimeout(r, 100));
    expect(w.told).toHaveLength(1);
  });

  it("keeps a red run's failing files, files its incident in the plan's words, and adds Seen again for a later red run", async () => {
    const w = await world(() => ({ state: "failed", output: "Test Files  1 failed | 1 passed (2)", report: { text: REPORT } }));
    const first = w.land(1);
    startReleaseRun(w.product, GATE, first, w.w);
    const [red] = await until(() => db.releaseRunsAt(w.product.id, "app", "suite", [first]), (r) => told(r[0]));
    expect(red.failedFiles).toEqual(["src/a.test.ts"]);
    // Its report's file times, kept against it as a whole run's.
    const times = (await connection.db.prepare("SELECT files::text AS files, whole FROM test_file_times WHERE check_run_id = ?").get(red.id)) as { files: string; whole: boolean };
    expect({ files: JSON.parse(times.files), whole: times.whole }).toEqual({ files: { "src/a.test.ts": 1200, "src/b.test.ts": 300 }, whole: true });
    const [incident] = await db.listOpenTodosForProduct(w.product.id);
    expect(incident.title).toBe(`Fix whole suite failing at app ${first.slice(0, 7)} in 1 test file`);
    expect(red.incident).toBe(incident.ref);
    expect(incident.incident).toBe(`whole suite failed at app ${first.slice(0, 7)} in 1 test file, so the production steps it gates hold`);
    const body = (await db.getTodo(incident.id))!.body;
    expect(body).toContain(`ran the whole suite of app at ${first}, with no changed-paths list`);
    expect(body).toContain("- src/a.test.ts › a › adds: expected 2 to be 3");
    expect(body).toContain("Test Files  1 failed | 1 passed (2)");
    expect(body).toContain("**The newest release commit whose whole suite passed:** none afk read before this one.");
    // Its search for the landing that broke it (AFK-11882) ends with no range, since no release commit passed before.
    await until(async () => (await db.getTodo(incident.id))!.body, (b) => b.includes("No single landing fails these tests alone: afk read no earlier release commit at which it passed whole"));

    const second = w.land(2);
    startReleaseRun(w.product, GATE, second, w.w);
    const [again] = await until(() => db.releaseRunsAt(w.product.id, "app", "suite", [second]), (r) => told(r[0]));
    expect(again.incident).toBe(incident.ref);
    expect(await db.listOpenTodosForProduct(w.product.id)).toHaveLength(1);
    expect((await db.getTodo(incident.id))!.body).toMatch(new RegExp(`\\n\\nSeen again \\d{4}-\\d\\d-\\d\\d \\d\\d:\\d\\d UTC at ${second.slice(0, 7)}: 1 test file; landings since: none read$`));
  });

  it("adds a later red run's Seen again line to its incident after anyone retitles it, filing no second one (AFK-12383)", async () => {
    const w = await world(() => ({ state: "failed", output: "red", report: { text: REPORT } }));
    const first = w.land(1);
    startReleaseRun(w.product, GATE, first, w.w);
    await until(() => db.releaseRunsAt(w.product.id, "app", "suite", [first]), (r) => told(r[0]));
    const [incident] = await db.listOpenTodosForProduct(w.product.id);
    await until(async () => (await db.getTodo(incident.id))!.body, (b) => b.includes("No single landing fails these tests alone"));
    await updateTodo(null, incident.id, { title: "Mend the suite on app" });

    const second = w.land(2);
    startReleaseRun(w.product, GATE, second, w.w);
    const [again] = await until(() => db.releaseRunsAt(w.product.id, "app", "suite", [second]), (r) => told(r[0]));
    expect({ incident: again.incident, open: (await db.listOpenTodosForProduct(w.product.id)).map((t) => t.ref) }).toEqual({ incident: incident.ref, open: [incident.ref] });
    expect((await db.getTodo(incident.id))!.body).toMatch(new RegExp(`\\n\\nSeen again \\d{4}-\\d\\d-\\d\\d \\d\\d:\\d\\d UTC at ${second.slice(0, 7)}: 1 test file; landings since: none read$`));
  });

  it("leaves the output's tail out of the incident where the check printed nothing", async () => {
    const w = await world(() => ({ state: "failed", output: "", report: { text: REPORT } }));
    startReleaseRun(w.product, GATE, w.land(1), w.w);
    await until(() => db.listOpenTodosForProduct(w.product.id), (t) => t.length === 1);
    const [incident] = await db.listOpenTodosForProduct(w.product.id);
    const body = (await db.getTodo(incident.id))!.body;
    expect(body).toContain("**The failing tests:**");
    expect(body).not.toContain("The tail of its output");
  });

  it("tells a red run once when its own end and the sweep both reach it", async () => {
    const w = await world(() => ({ state: "passed", output: "ok" }));
    const sha = w.land(1);
    const run = await db.startCheckRun({ productId: w.product.id, repoName: "app", landingId: null, name: "suite", trigger: "release", sha });
    await db.finishCheckRun(run.id, "failed", "red");
    const [red] = await db.releaseRunsAt(w.product.id, "app", "suite", [sha]);
    const told = await Promise.all([tellIncident(w.product, GATE, red, []), tellIncident(w.product, GATE, red, [])]);
    const open = await db.listOpenTodosForProduct(w.product.id);
    expect({ told: told.filter(Boolean).length, open: open.length, body: (await db.getTodo(open[0].id))!.body.includes("\n\nSeen again ") }).toEqual({ told: 1, open: 1, body: false });
    expect(await db.untoldRedReleaseRuns(w.product.id, "app", "suite")).toEqual([]);
  });

  it("holds a run skipped for a need that failed as red: no rerun, one incident naming it, and the line says so", async () => {
    const w = await world((_n, name) => (name === "build" ? { state: "failed", output: "build broke" } : { state: "skipped", output: "skipped: build, which it needs, failed" }), NEEDS);
    const sha = w.land(1);
    startReleaseRun(w.product, GATE, sha, w.w);
    const [run] = await until(() => db.releaseRunsAt(w.product.id, "app", "suite", [sha]), (r) => told(r[0]));
    await until(async () => w.refreshed, (r) => r.length === 1);
    await new Promise((r) => setTimeout(r, 150));
    const [incident] = await db.listOpenTodosForProduct(w.product.id);
    expect({ runs: (await db.releaseRunsAt(w.product.id, "app", "suite", [sha])).length, kinds: w.kinds.length, told: w.told.length, state: run.state }).toEqual({ runs: 1, kinds: 1, told: 0, state: "skipped" });
    expect(incident.title).toBe(`Fix whole suite failing at app ${sha.slice(0, 7)} (a check it needs failed)`);
    expect(commitLine(GATE, sha, commitState([run]))).toBe(`Whole suite was skipped at app ${sha.slice(0, 7)}: a check it needs failed (${incident.ref})`);
  });

  it("reads a run skipped for a need the line lost as lost: it runs again, files nothing, and tells the tech lead the need after the third", async () => {
    const w = await world((_n, name) => (name === "build" ? { state: "timed_out", output: "build ran past its time" } : { state: "skipped", output: "skipped: build, which it needs, timed out" }), NEEDS);
    const sha = w.land(1);
    startReleaseRun(w.product, GATE, sha, w.w);
    const runs = await until(() => db.releaseRunsAt(w.product.id, "app", "suite", [sha]), (r) => r.length === 3 && r.every((x) => x.state === "timed_out"));
    await until(async () => w.told, (t) => t.length === 1);
    expect({ kinds: w.kinds.length, open: (await db.listOpenTodosForProduct(w.product.id)).length, last: runs[0].output!.split("\n").at(-1) }).toEqual({
      kinds: 3,
      open: 0,
      last: "[afk] skipped as build, which it needs, timed out: the line lost it",
    });
  });

  it("reads a skip a restart left undecided as lost: the sweep records it interrupted and files nothing", async () => {
    const w = await world(() => ({ state: "passed", output: "ok" }));
    const sha = w.land(1);
    const row = await db.startCheckRun({ productId: w.product.id, repoName: "app", landingId: null, name: "suite", trigger: "release", sha });
    await db.finishCheckRun(row.id, "skipped", "skipped: build, which it needs, didn't pass");
    expect(commitState(await db.releaseRunsAt(w.product.id, "app", "suite", [sha])).kind).toBe("running");
    expect(await db.untoldRedReleaseRuns(w.product.id, "app", "suite")).toEqual([]);
    expect(await settleSkips(w.product, GATE)).toBe(1);
    const [run] = await db.releaseRunsAt(w.product.id, "app", "suite", [sha]);
    expect({ state: run.state, kind: commitState([run]).kind, open: (await db.listOpenTodosForProduct(w.product.id)).length, last: run.output!.split("\n").at(-1) }).toEqual({
      state: "interrupted",
      kind: "lost",
      open: 0,
      last: "[afk] skipped, and afk restarted before it read why a check it needs didn't pass: the line lost it",
    });
  });

  it("records a gated check its place never reported as an error the line lost, which runs again", async () => {
    const w = await world(() => ({ state: "passed", output: "ok" }));
    let asked = 0;
    places.of.set(w.product.id, { where: "cell", run: async () => (asked++, []) } as Partial<CheckPlace> as CheckPlace);
    const sha = w.land(1);
    startReleaseRun(w.product, GATE, sha, w.w);
    const runs = await until(() => db.releaseRunsAt(w.product.id, "app", "suite", [sha]), (r) => r.length === 3);
    await until(async () => w.told, (t) => t.length === 1);
    expect({ states: runs.map((r) => r.state), output: runs[0].output, asked, open: (await db.listOpenTodosForProduct(w.product.id)).length }).toEqual({
      states: ["error", "error", "error"],
      output: "suite never ran: its place reported no outcome of it or of what it needs",
      asked: 3,
      open: 0,
    });
  });

  it("runs outside the call that started it: no request note, no command's mark, its processes the release gate's", async () => {
    const w = await world(() => ({ state: "passed", output: "ok" }));
    const seen: unknown[] = [];
    places.of.set(w.product.id, {
      where: "cell",
      run: async (ctx, _file, checks) => {
        seen.push(requestNote()?.id ?? null, currentCall() ?? null, spawnCaller());
        return Promise.all(checks.map((c) => recorded(ctx, c, async () => ({ name: c.name, state: "passed" as const, output: "ok" }))));
      },
    } as Partial<CheckPlace> as CheckPlace);
    const sha = w.land(1);
    withRequestNote({ id: "door-release", statements: 0, bytes: null }, () => viaCommand(() => startReleaseRun(w.product, GATE, sha, w.w)));
    await until(async () => w.refreshed, (r) => r.length === 1);
    expect(seen).toEqual([null, null, "release gate"]);
  });

  it("records a check its commit doesn't declare as its run's error, and a listed run as listed", async () => {
    const w = await world(() => ({ state: "passed", output: "ok" }));
    const sha = w.land(1);
    startReleaseRun(w.product, { repo: "app", check: "guards" }, sha, w.w);
    const [run] = await until(() => db.releaseRunsAt(w.product.id, "app", "guards", [sha]), (r) => r[0]?.state === "error");
    expect(run.output).toBe(`app's .afk/checks.yaml at ${sha.slice(0, 7)} declares no check guards`);
    expect(runKind({ trigger: "schedule", landingId: null, changed: ["src/a.ts"] })).toBe("listed");
    expect(runKind({ trigger: "release", landingId: null, changed: [] })).toBe("release");
    expect(runKind({ trigger: "land", landingId: "l1", changed: ["src/a.ts"] })).toBe("land");
  });
});

describe("what a release run runs (AFK-11878)", () => {
  it("is the check and what it needs, in the file's order, each unsharded", () => {
    const file = parseChecks(`image: node:24\nchecks:\n  build:\n    run: echo b\n  suite:\n    run: echo s\n    needs: [build]\n    shards: 4\n  guards:\n    run: echo g\n`);
    expect(wholeChecks(file, "suite")?.map((c) => [c.name, c.shards])).toEqual([
      ["build", null],
      ["suite", null],
    ]);
    expect(wholeChecks(file, "nope")).toBeNull();
  });

  it("reads the failing files of a report once each", () => {
    expect(
      failedFiles([
        { file: "a", name: "1", state: "failed", message: null },
        { file: "a", name: "2", state: "failed", message: null },
        { file: "b", name: "3", state: "passed", message: null },
        { file: null, name: "4", state: "failed", message: null },
      ]),
    ).toEqual(["a"]);
  });
});
