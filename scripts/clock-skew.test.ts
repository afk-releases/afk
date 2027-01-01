import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { parseShardTimes } from "../src/test-shards.mts";
import { describe, expect, it, vi } from "vitest";
import { AHEAD, allBut, bombSaid, choose, fetchTools, knownGroups, GUARDRAILS_CONFIG, leftOutWhy, NETWORK_EXIT, inTurn, needsHelm, OTHER_TIMES_FILE, placeOf, placeRun, PROJECTS, unreadOf, nearestOf, ZONES, zonesOf, splitInto, importersOf, isHelper, judge, KNOWN_FILE, knownKey, move as runMove, namePattern, NEAR, outcomesOf, parseChanged, parseKnown, testKey, type Outcomes } from "./clock-skew.mts";

const outcomes = (entries: [string, "passed" | "failed"][]): Outcomes => new Map(entries);

describe("clock-skew's choice of files (AFK-3207)", () => {
  it("reads the lander's list one path a line, an empty file as no paths", () => {
    expect(parseChanged("a.ts\nsrc/b.test.ts\n")).toEqual(["a.ts", "src/b.test.ts"]);
    expect(parseChanged("")).toEqual([]);
  });

  it("takes a fixture, a -testing or -stub module and a test- module as helpers, and nothing of the product", () => {
    for (const f of ["cell-agent/kube-api.fixture.ts", "src/lib/lander-testing.ts", "src/lib/kiro-stub.ts", "src/lib/store/test-store.ts", "src/test-global-pglite.ts", "src/lib/thread-hold.guard.ts"]) expect(isHelper(f), f).toBe(true);
    for (const f of ["src/lib/lander.ts", "src/lib/lander.test.ts", "src/lib/test-report.test.ts", "src/test-shard-times.json", "docs/test-notes.md"]) expect(isHelper(f), f).toBe(false);
  });

  it("finds the test files that import a changed helper, directly or through another helper, never through a product module", () => {
    const modules = new Map([
      ["src/lib/a-testing.ts", `export const a = 1;`],
      ["src/lib/b-testing.ts", `import { a } from "./a-testing";`],
      ["src/lib/product.ts", `import { a } from "./a-testing.ts";`],
      ["src/lib/one.test.ts", `import { a } from "@/lib/a-testing";`],
      ["src/lib/deep/two.test.ts", `vi.mock("../b-testing.ts", () => ({}));`],
      ["src/lib/three.test.ts", `import { p } from "./product";`],
      ["src/lib/four.test.ts", `const m = await import("./other-testing");`],
    ]);
    expect(importersOf(["src/lib/a-testing.ts"], modules)).toEqual(["src/lib/deep/two.test.ts", "src/lib/one.test.ts"]);
  });

  it("caps the files at 90 s of the times past the first, counts a file the times don't name at their median, and says what it leaves out", () => {
    const times = { "a.test.ts": 120, "b.test.ts": 50, "c.test.ts": 30, "d.test.ts": 10, "e.test.ts": 60 };
    expect(choose(["a.test.ts", "b.test.ts"], [], times).run).toEqual(["a.test.ts"]);
    const chosen = choose(["b.test.ts", "c.test.ts", "e.test.ts", "new.test.ts", "d.test.ts"], [], times);
    // The median of 10, 30, 50, 60 and 120 is 50, past the 10 s left after b and c.
    expect(chosen.run).toEqual(["b.test.ts", "c.test.ts", "d.test.ts"]);
    expect(chosen.leftOut.map((l) => l.file)).toEqual(["e.test.ts", "new.test.ts"]);
    expect(chosen.leftOut[0].why).toContain("past the cap");
  });

  it("leaves store/pool.test.ts out, since it fails on the kept pool", () => {
    const chosen = choose(["src/lib/store/pool.test.ts", "a.test.ts"], [], { "a.test.ts": 1 });
    expect(chosen.run).toEqual(["a.test.ts"]);
    expect(chosen.leftOut[0].file).toBe("src/lib/store/pool.test.ts");
  });

  it("leaves a Postgres-only test out, naming the compaction project, since the check runs on PGlite (AFK-11142)", () => {
    const chosen = choose(["src/lib/store/event-compaction.postgres.test.ts", "a.test.ts"], [], { "a.test.ts": 1 });
    expect(chosen.run).toEqual(["a.test.ts"]);
    expect(chosen.leftOut).toEqual([{ file: "src/lib/store/event-compaction.postgres.test.ts", why: expect.stringContaining("only on Postgres, in the compaction project") }]);
  });

  it("caps the other projects' files by their checks' times, which the committed file holds (AFK-11142)", () => {
    const other = parseShardTimes(readFileSync(new URL(`../${OTHER_TIMES_FILE}`, import.meta.url), "utf8"), OTHER_TIMES_FILE);
    expect(other["src/lib/seed-tier.test.ts"]).toBeGreaterThan(10);
    expect(other["cell-agent/cell-fence.kube.test.ts"]).toBeGreaterThan(1);
    // A file the app's times don't name is counted at its own check's time, not the median.
    const chosen = choose(["a.test.ts", "src/lib/seed-tier.test.ts"], [], { ...{ "a.test.ts": 80, "b.test.ts": 1, "c.test.ts": 1 }, ...other }, 90);
    expect(chosen.run).toEqual(["a.test.ts"]);
    expect(chosen.leftOut[0].file).toBe("src/lib/seed-tier.test.ts");
  });

  it("runs a changed test once where a helper's importers name it too", () => {
    expect(choose(["a.test.ts"], ["a.test.ts", "b.test.ts"], { "a.test.ts": 1, "b.test.ts": 1 }).run).toEqual(["a.test.ts", "b.test.ts"]);
  });
});

describe("clock-skew's verdict (AFK-3207)", () => {
  const key = testKey("src/lib/x.test.ts", ["route budgets"], "holds the ceiling");
  const failed = outcomes([[key, "failed"]]);
  const passed = outcomes([[key, "passed"]]);
  const move = (ahead: Outcomes, back: Outcomes, near: Outcomes, again: Outcomes) => ({ words: AHEAD[0].words, ahead, back, near, again });

  it("reads vitest's json report by file and test, a file that failed with no test failing as one failed key, and a file that passed as one passed key", () => {
    const report = {
      testResults: [
        { name: "/w/src/lib/x.test.ts", status: "failed", assertionResults: [{ ancestorTitles: ["route budgets"], title: "holds the ceiling", status: "failed" }, { ancestorTitles: [], title: "skipped", status: "skipped" }] },
        { name: "/w/src/lib/y.test.ts", status: "failed", message: "import failed", assertionResults: [] },
        { name: "/w/src/lib/z.test.ts", status: "failed", message: "beforeAll failed", assertionResults: [{ ancestorTitles: ["grows"], title: "after the hook", status: "skipped" }] },
        { name: "/w/src/lib/ok.test.ts", status: "passed", assertionResults: [{ ancestorTitles: [], title: "holds", status: "passed" }] },
      ],
    };
    expect([...outcomesOf(report, "/w")]).toEqual([
      [key, "failed"],
      ["src/lib/x.test.ts > skipped", "skipped"],
      ["src/lib/y.test.ts", "failed"],
      ["src/lib/z.test.ts", "failed"],
      ["src/lib/z.test.ts > grows > after the hook", "skipped"],
      ["src/lib/ok.test.ts", "passed"],
      ["src/lib/ok.test.ts > holds", "passed"],
    ]);
  });

  it("fails a test that fails ahead twice and passes an hour ahead and moved back, naming the move and the fixed instant", () => {
    const v = judge([move(failed, passed, passed, failed)], new Map(), [], new Set(["src/lib/x.test.ts"]));
    expect(v.bombs).toEqual([{ key, at: "36 hours ahead" }]);
    expect(v.named).toEqual([]);
    expect(bombSaid(v.bombs[0])).toContain("a fixed instant");
  });

  it("fails a test that fails 400 days ahead and back and passes an hour ahead, saying it passes only around now (AFK-15330)", () => {
    const v = judge([{ ...move(failed, failed, passed, failed), words: AHEAD[1].words }], new Map(), [], new Set(["src/lib/x.test.ts"]));
    expect(v.bombs).toEqual([{ key, at: "400 days ahead", present: true }]);
    expect(v.named).toEqual([]);
    expect(bombSaid(v.bombs[0])).toContain("passes only around now");
  });

  it("names rather than fails a test that passed when run again ahead, a flake", () => {
    const v = judge([move(failed, new Map(), passed, passed)], new Map(), [], new Set());
    expect(v.bombs).toEqual([]);
    expect(v.named[0].why).toContain("flake");
  });

  it("names rather than fails a test that fails an hour ahead too, whichever way it fails moved back, as a clock the move can't reach", () => {
    for (const back of [failed, passed, new Map()]) {
      const v = judge([move(failed, back, failed, failed)], new Map(), [], new Set());
      expect(v.bombs).toEqual([]);
      expect(v.named[0].why).toContain("an hour ahead too");
    }
  });

  it("fails a test that one move finds a bomb though the other names it", () => {
    const v = judge([move(failed, new Map(), failed, new Map()), { ...move(failed, passed, passed, failed), words: AHEAD[1].words }], new Map(), [], new Set());
    expect(v.bombs).toEqual([{ key, at: "400 days ahead" }]);
    expect(v.named).toEqual([]);
  });

  it("judges a test once where it fails at both moves", () => {
    const v = judge([move(failed, passed, passed, failed), { ...move(failed, passed, passed, failed), words: AHEAD[1].words }], new Map(), [], new Set());
    expect(v.bombs).toEqual([{ key, at: "36 hours ahead" }]);
  });

  it("names a known test that fails in its own run, and fails an entry whose test is gone or passes at its nearest move", () => {
    const known = [
      { file: "src/lib/x.test.ts", test: "route budgets > holds the ceiling", at: ["400d"], why: "a child's date" },
      { file: "src/lib/x.test.ts", test: "gone", at: ["36h", "400d"], why: "renamed since" },
      { file: "src/lib/z.test.ts", test: "not run", at: ["36h"], why: "its file didn't run" },
    ];
    const failing = judge([move(new Map(), new Map(), new Map(), new Map())], failed, known, new Set(["src/lib/x.test.ts"]));
    expect(failing.bombs).toEqual([]);
    expect(failing.named).toEqual([{ key, why: "known 400 days ahead: a child's date" }]);
    expect(failing.stale.map((s) => s.key)).toEqual(["src/lib/x.test.ts > gone"]);
    const passing = judge([move(new Map(), new Map(), new Map(), new Map())], passed, known.slice(0, 1), new Set(["src/lib/x.test.ts"]));
    expect(passing.stale).toEqual([{ key: knownKey(known[0]), why: expect.stringContaining('passes 400 days ahead now: take "400d" out') }]);
  });

  it("runs a known test at the nearest move its entry names", () => {
    expect(nearestOf({ file: "a", test: "t", at: ["400d", "36h"], why: "w" })!.words).toBe("36 hours ahead");
    expect(nearestOf({ file: "a", test: "t", at: ["400d"], why: "w" })!.words).toBe("400 days ahead");
  });

  // AFK-10668: the zone moved alone, the clock unmoved.
  const zone = (ahead: Outcomes, back: Outcomes, again: Outcomes) => ({ words: ZONES[1].words, ahead, back, again, zone: true as const });

  it("fails a test that fails in a zone twice and passes in the pod's zone, naming the zone", () => {
    const v = judge([move(new Map(), new Map(), new Map(), new Map()), zone(failed, passed, failed)], new Map(), [], new Set());
    expect(v.bombs).toEqual([{ key, at: "in Pacific/Honolulu", zone: true }]);
    expect(v.named).toEqual([]);
  });

  it("names rather than fails a test that fails in the pod's zone too, or passes in the zone again", () => {
    const every = judge([zone(failed, failed, new Map())], new Map(), [], new Set());
    expect(every.bombs).toEqual([]);
    expect(every.named[0].why).toContain("fails in every zone");
    const flake = judge([zone(failed, passed, passed)], new Map(), [], new Set());
    expect(flake.bombs).toEqual([]);
    expect(flake.named[0].why).toContain("flake rather than the zone");
  });

  it("reads a known entry at each zone it names and its nearest move, excusing nothing at another zone", () => {
    const zoned = { file: "src/lib/x.test.ts", test: "route budgets > holds the ceiling", at: ["honolulu"], why: "a child's zone" };
    expect(nearestOf(zoned)).toBeUndefined();
    expect(zonesOf(zoned).map((z) => z.id)).toEqual(["honolulu"]);
    const failing = judge([], new Map(), [zoned], new Set(["src/lib/x.test.ts"]), new Map([["honolulu", failed]]));
    expect(failing.named).toEqual([{ key, why: "known in Pacific/Honolulu: a child's zone" }]);
    expect(failing.stale).toEqual([]);
    const passing = judge([], new Map(), [zoned], new Set(["src/lib/x.test.ts"]), new Map([["honolulu", passed]]));
    expect(passing.stale).toEqual([{ key, why: expect.stringContaining('passes in Pacific/Honolulu now: take "honolulu" out') }]);
    // A move and a zone: each read at its own condition.
    const both = { ...zoned, at: ["36h", "chatham"] };
    const half = judge([], failed, [both], new Set(["src/lib/x.test.ts"]), new Map([["chatham", passed]]));
    expect(half.stale).toEqual([{ key, why: expect.stringContaining('take "chatham" out') }]);
    expect(half.named).toHaveLength(1);
  });

  // AFK-15330: each test by the clock it passes at, run through the check's own steps over a stand-in for vitest.
  it("runs a move's steps an hour ahead, ahead again and moved back, each over what the last left, so a test tied to this year is failed and one on a child's clock named", async () => {
    const file = "src/lib/x.test.ts";
    const DAY = 86_400_000;
    const passesAt: Record<string, (ms: number) => boolean> = {
      holds: () => true,
      "this year": (ms) => Math.abs(ms) < 300 * DAY,
      "a fuse": (ms) => ms < 300 * DAY,
      "a child's clock": (ms) => ms === 0,
    };
    const asks: { ms: number; ran: string[] }[] = [];
    const ran = await runMove(
      async (ask) => {
        const titles = Object.keys(passesAt).filter((t) => !ask.pattern || new RegExp(ask.pattern).test(t));
        asks.push({ ms: ask.ms, ran: titles });
        return new Map(titles.map((t) => [testKey(file, [], t), passesAt[t](ask.ms) ? "passed" : "failed"]));
      },
      [file],
      AHEAD[1],
      [],
    );
    expect(asks).toEqual([
      { ms: 400 * DAY, ran: ["holds", "this year", "a fuse", "a child's clock"] },
      { ms: NEAR.ms, ran: ["this year", "a fuse", "a child's clock"] },
      { ms: 400 * DAY, ran: ["this year", "a fuse"] },
      { ms: -400 * DAY, ran: ["this year", "a fuse"] },
    ]);
    const v = judge([ran], new Map(), [], new Set([file]));
    expect(v.bombs).toEqual([{ key: `${file} > this year`, at: "400 days ahead", present: true }, { key: `${file} > a fuse`, at: "400 days ahead" }]);
    expect(v.named.map((n) => n.key)).toEqual([`${file} > a child's clock`]);
  });

  it("runs nothing moved back for a flake, which passes when run again ahead", async () => {
    const key = testKey("src/lib/x.test.ts", [], "flakes");
    const asked: number[] = [];
    const ran = await runMove(async (ask) => (asked.push(ask.ms), new Map([[key, asked.length === 1 ? "failed" : "passed"]])), ["src/lib/x.test.ts"], AHEAD[0], []);
    expect(asked).toEqual([AHEAD[0].ms, NEAR.ms, AHEAD[0].ms]);
    expect(judge([ran], new Map(), [], new Set()).named[0].why).toContain("flake");
  });

  it("deals the known tests into at most three runs of near equal size, in order", () => {
    expect(splitInto([1, 2, 3, 4, 5, 6, 7], 3)).toEqual([[1, 2], [3, 4], [5, 6, 7]]);
    expect(splitInto([1], 3)).toEqual([[1]]);
    expect(splitInto([], 3)).toEqual([]);
  });

  it("deals the known tests by file, so no file's tests run in two processes at once (AFK-11142)", () => {
    const k = (file: string, test: string) => ({ file, test, at: ["400d"], why: "a child's clock" });
    const seed = [k("seed.test.ts", "a"), k("seed.test.ts", "b"), k("seed.test.ts", "c")];
    expect(knownGroups(seed, 3)).toEqual([["seed.test.ts > a", "seed.test.ts > b", "seed.test.ts > c"]]);
    const two = [k("kiro.test.ts", "a"), k("kiro.test.ts", "b"), ...seed, k("x.test.ts", "d")];
    expect(knownGroups(two, 6)).toEqual([["kiro.test.ts > a", "kiro.test.ts > b"], ["seed.test.ts > a", "seed.test.ts > b", "seed.test.ts > c"], ["x.test.ts > d"]]);
    expect(knownGroups([], 6)).toEqual([]);
  });

  it("leaves the known tests out of a move by their whole names", () => {
    const pattern = new RegExp(allBut([key]));
    expect(pattern.test("route budgets holds the ceiling")).toBe(false);
    expect(pattern.test("route budgets holds the ceiling twice")).toBe(true);
    expect(pattern.test("another")).toBe(true);
  });

  it("matches the failed tests by their describes and title, as vitest's -t reads them, with regex characters escaped", () => {
    const pattern = namePattern([key, testKey("src/lib/y.test.ts", [], "costs $1 (a turn)?"), key]);
    expect(pattern).toBe("route budgets holds the ceiling|costs \\$1 \\(a turn\\)\\?");
    expect(new RegExp(pattern).test("costs $1 (a turn)?")).toBe(true);
  });

  it("holds the committed list to its shape: each entry with its file, its test and why", () => {
    const known = parseKnown(readFileSync(new URL(`../${KNOWN_FILE}`, import.meta.url), "utf8"));
    for (const k of known) expect(k.why.length, knownKey(k)).toBeGreaterThan(20);
    expect(() => parseKnown(`{"known":[{"file":"a.test.ts","test":"t","at":["36h"]}]}`)).toThrow(/why/);
    expect(() => parseKnown(`{"known":[{"file":"a.test.ts","test":"t","at":["8d"],"why":"a child's clock"}]}`)).toThrow(/moves/);
    expect(parseKnown(`{"known":[{"file":"a.test.ts","test":"t","at":["chatham"],"why":"a child's zone"}]}`)).toHaveLength(1);
  });
});

describe("where clock-skew runs each file (AFK-11142)", () => {
  it("runs a guardrail guard through its own config, a kube file in kube, and every other file in the root config's projects", () => {
    expect(placeOf("src/lib/guardrails/imports.test.ts")).toBe("guardrails");
    expect(placeOf("cell-agent/sandbox.kube.test.ts")).toBe("kube");
    for (const f of ["src/lib/lander.test.ts", "mac-agent/agent.test.ts", "src/lib/agent-prose.test.ts", "src/lib/eval-suite.test.ts", "cell-agent/keeps.test.ts", "src/lib/guardrails/manifest.test.ts"]) expect(placeOf(f), f).toBe("projects");
    expect(PROJECTS).toEqual(["app", "mac", "guards", "copies", "charts"]);
  });

  it("runs or names every project vitest.config.mts declares, so a project added there can't go unread unseen", () => {
    const source = readFileSync(new URL("../vitest.config.mts", import.meta.url), "utf8");
    const names = [...source.matchAll(/\bname: "([\w-]+)"/g)].map((m) => m[1]);
    expect(names).toEqual(expect.arrayContaining([...PROJECTS, "kube", "compaction", "browser"]));
    for (const name of names) expect([...PROJECTS, "kube", "compaction", "browser"], `clock-skew neither runs nor names the ${name} project`).toContain(name);
    // compaction's files, which run only on Postgres, are each left out by name.
    const compaction = /COMPACTION_TESTS = onPostgres \? \[([^\]]*)\]/.exec(source)![1].match(/"[^"]+"/g)!.map((f) => JSON.parse(f) as string);
    expect(compaction.length).toBeGreaterThan(0);
    for (const f of compaction) expect(leftOutWhy(f), f).toMatch(/only on Postgres/);
    // browser's files, which need a browser the check's image lacks, are left out by their name (AFK-14407).
    expect(leftOutWhy("src/lib/a11y-check.browser.test.ts")).toMatch(/drives a browser/);
    expect(leftOutWhy("src/lib/board-calendar.dom.test.ts")).toBeNull();
  });

  it("fetches helm only for a chart test", () => {
    expect(needsHelm("cell-agent/keeps.test.ts")).toBe(true);
    expect(needsHelm("src/lib/delivery/hub-home-snapshots-chart.test.ts")).toBe(true);
    expect(needsHelm("cell-agent/agent.test.ts")).toBe(false);
  });

  it("runs each place as its check runs it: helm first on the PATH with chart-tools.test.ts strict, the guardrail config, kube's server", () => {
    const env: NodeJS.ProcessEnv = { NODE_ENV: "test", PATH: "/usr/bin" };
    expect(placeRun("projects", {}, env)).toEqual({ args: ["--project", "app", "--project", "mac", "--project", "guards", "--project", "copies", "--project", "charts"], env });
    expect(placeRun("projects", { helm: "/cache/helm" }, env).env).toEqual({ ...env, PATH: "/cache/helm/bin:/usr/bin", AFK_CHARTS_CHECK: "1" });
    expect(placeRun("guardrails", { helm: "/cache/helm" }, env)).toEqual({ args: ["--config", GUARDRAILS_CONFIG], env });
    expect(placeRun("kube", { kubeApi: "/cache/kube-api" }, env)).toEqual({ args: ["--project", "kube"], env: { ...env, PATH: "/cache/kube-api/bin:/usr/bin", AFK_KUBE_API: "/cache/kube-api" } });
  });

  it("loads the moved clock into the guardrail guards' config only where the clock is moved", async () => {
    vi.stubEnv("AFK_CLOCK_SHIFT_MS", "129600000");
    vi.resetModules();
    const moved = (await import("./clock-skew-guardrails.config.mts")).default;
    expect(moved.test.setupFiles).toEqual(["./src/test-moved-clock.ts"]);
    expect(moved.test.include).toContain("src/lib/guardrails/imports.test.ts");
    vi.stubEnv("AFK_CLOCK_SHIFT_MS", undefined);
    vi.resetModules();
    expect((await import("./clock-skew-guardrails.config.mts")).default.test.setupFiles).toEqual([]);
    vi.unstubAllEnvs();
  });

  it("runs the kube runs one at a time, each after the one before has ended, however it ended", async () => {
    const turn = { tail: Promise.resolve() as Promise<unknown> };
    const order: string[] = [];
    let release!: () => void;
    const first = inTurn(turn, () => new Promise<void>((done) => (release = done)).then(() => void order.push("first")));
    const failing = inTurn(turn, async () => {
      order.push("second");
      throw new Error("a run that failed");
    });
    const third = inTurn(turn, async () => void order.push("third"));
    await Promise.resolve();
    expect(order).toEqual([]);
    release();
    await first;
    await expect(failing).rejects.toThrow("a run that failed");
    await third;
    expect(order).toEqual(["first", "second", "third"]);
  });

  it("ends the check with the network's exit where a fetch's was, fails it on any other fault, and sets each tool it fetched", () => {
    const root = mkdtempSync(path.join(tmpdir(), "clock-skew-fetch-"));
    try {
      mkdirSync(path.join(root, "scripts"));
      const scripts = (helm: number, kube: number) => {
        writeFileSync(path.join(root, "scripts/helm-bin.sh"), `exit ${helm}\n`);
        writeFileSync(path.join(root, "scripts/kube-api.sh"), `exit ${kube}\n`);
      };
      const at = () => ({ root, scratch: root, kubeTurn: { tail: Promise.resolve() } }) as Parameters<typeof fetchTools>[0];
      const charts = ["cell-agent/keeps.test.ts"];
      const kube = ["cell-agent/sandbox.kube.test.ts"];
      scripts(NETWORK_EXIT, 0);
      expect(fetchTools(at(), charts)).toBe(NETWORK_EXIT);
      scripts(0, NETWORK_EXIT);
      expect(fetchTools(at(), kube)).toBe(NETWORK_EXIT);
      scripts(0, 3);
      expect(() => fetchTools(at(), kube)).toThrow("scripts/kube-api.sh exited 3");
      scripts(3, 3);
      const none = at();
      expect(fetchTools(none, ["src/lib/lander.test.ts"])).toBeNull();
      expect(none.helm ?? none.kubeApi).toBeUndefined();
      scripts(0, 0);
      const both = at();
      expect(fetchTools(both, [...charts, ...kube])).toBeNull();
      expect(both.helm).toMatch(/\/helm$/);
      expect(both.kubeApi).toMatch(/\/kube-api$/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("names a chosen file no run read, and one whose every test skipped, as unread", () => {
    const ran = new Map([
      ["a.test.ts > reads", "passed"],
      ["b.test.ts > renders", "skipped"],
      ["b.test.ts > renders twice", "skipped"],
      ["c.test.ts > skips one", "skipped"],
      ["c.test.ts > fails one", "failed"],
    ] as const) as Outcomes;
    const unread = unreadOf(["a.test.ts", "b.test.ts", "c.test.ts", "d.test.ts"], [ran, new Map()]);
    expect(unread.map((u) => u.file)).toEqual(["b.test.ts", "d.test.ts"]);
    expect(unread[0].why).toBe("every test in it skipped");
    expect(unread[1].why).toMatch(/ran in none of the projects this check runs/);
  });
});
