/**
 * Landings checked together (AFK-648): landings checked on main plus those
 * ahead of them, a train in a cell that takes landings by room, main moving
 * under a landing's checks, and a landing behind a candidate that changes the
 * checks file.
 *
 * One of the lander's test files, split from one by subject (AFK-4132, and
 * from lander-landing.test.ts by AFK-5727). The stand-ins every one of them
 * opens with, and their shared world, are in lander-stand-ins.ts and
 * lander-testing.ts.
 */
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import * as storeTodoWrites from "./store/bound/todo-writes";
import * as storeLandings from "./store/bound/landings";
import * as storeJourneys from "./store/bound/journeys";
import { recorded, type CheckPlace } from "./check-place";
import type { PodRoom, TrainSeat } from "./train-room";
import { DOCS_BRANCH, DOCS_REF, holdLanding, landingsWaitingForRoom, requestLanding } from "./lander";
import { pacedIn, reportSessions } from "./cells/sessions";
import { landingSaid } from "./landing-wait";
import { fakePlace, theirRuns, landingReport, git, commit, world, push, land } from "./lander-testing";
// Its sandbox sets AFK_HOME, which ./repo-path and ./git-remote read at
// module load, so it is evaluated in vi.hoisted, ahead of every import.
const { sandbox } = await vi.hoisted(async () => await import("./lander-stand-ins"));

// Each case runs real git, dozens of processes, so a starved host takes it
// past the suite's 15 s (AFK-2468). In a cell pod at 2 CPUs beside eight busy
// loops, one run at 15 s timed out five cases at 15.07 to 15.16 s; two runs at
// 60 s passed whole, with 5 and 14 cases past 15 s, the slowest at 34 and 51 s.
vi.setConfig({ testTimeout: 60_000 });

// The stand-ins, lander-stand-ins.ts says what each is for. Every
// lander-*.test.ts file opens with the same seven, so each of its cases runs
// over the stand-ins it always had. vitest takes a vi.mock in any module, so a
// shared module imported first could hold them, as cells/sessions.fixture.ts
// holds its file's (AFK-9566).
vi.mock("./git-of-record", async (actual) => (await import("./lander-stand-ins")).gitOfRecordStandIn(await actual()));
vi.mock("./connections/app-routes", async (actual) => (await import("./lander-stand-ins")).appRoutesStandIn(await actual()));
vi.mock("./connections/land-routes", async (actual) => (await import("./lander-stand-ins")).gitHostsStandIn(await actual()));
vi.mock("./mac-service/session-jobs", async (actual) => (await import("./lander-stand-ins")).macJobsStandIn(await actual()));
vi.mock("./check-place", async (actual) => (await import("./lander-stand-ins")).checkPlaceStandIn(await actual()));
vi.mock("./shell-env", async () => (await import("./lander-stand-ins")).shellEnvStandIn());
vi.mock("node:child_process", async (actual) => (await import("./exec-relay-testing")).execFileStandIn(await actual()));
// A case may hold the write of one landing's end until it lets go, to join another in the gap before it (AFK-10892).
const endGate = vi.hoisted(() => ({ hold: null as null | { id: string; reached: () => void; held: Promise<void> } }));
vi.mock("./store/bound/landings", async (actual) => {
  const real = await actual<typeof import("./store/bound/landings")>();
  return {
    ...real,
    updateLanding: async (...args: Parameters<typeof real.updateLanding>) => {
      const gate = endGate.hold;
      if (gate?.id === args[0] && args[1].state === "failed") {
        endGate.hold = null;
        gate.reached();
        await gate.held;
      }
      return await real.updateLanding(...args);
    },
  };
});

/**
 * A place whose checks of main's file each hold until the case lets that
 * landing's run go, the lander's own (run on a tree of their own) passing at once:
 * `runs` is every run of each landing, with the commit it checked and the
 * main it was checked on, in the order they began, and `fails` the
 * landings whose checks fail.
 */
function train() {
  const runs: { id: string; sha: string; on: string; checks: string[]; changed?: string[]; release: () => void }[] = [];
  const fails = new Set<string>();
  /** The landings whose check hands back gen/out.txt, which it regenerates: `gen`'s only, where the file has one. */
  const handsBack = new Set<string>();
  /** The report each check by name reads, on every landing's run of it. */
  const reports = new Map<string, string>();
  /**
   * Where each landing's pods stand as its cell says (AFK-4435), placed
   * unless the case says otherwise; `silent` is an agent that says nothing.
   */
  const rooms = new Map<string, PodRoom | "silent">();
  /** Each landing's seat on its train, once its checks begin. */
  const seats = new Map<string, TrainSeat>();
  /** Whether its cell's agent said it has a checks pool (AFK-5387), as Dev Squad's does. */
  const pool = { said: true };
  /** What each run begun tells: the waits of `begun`, each looking again (AFK-14724). */
  const heard = new Set<() => void>();
  const began = (run: (typeof runs)[number]) => {
    runs.push(run);
    for (const look of [...heard]) look();
  };
  const place: CheckPlace = {
    ...fakePlace(),
    where: "cell",
    byRoom: async () => (pool.said ? "cell-1" : null),
    run: async (ctx, _file, checks) => {
      const mine = ctx.landingId && !ctx.tree;
      let release!: () => void;
      const held = new Promise<void>((r) => (release = r));
      if (mine && ctx.train) {
        seats.set(ctx.landingId!, ctx.train);
        ctx.train.checking(checks.map((c) => c.name));
        const room = rooms.get(ctx.landingId!) ?? "placed";
        for (const c of checks) ctx.train.pod(c.name, room === "silent" ? "asked" : room);
      }
      if (mine) began({ id: ctx.landingId!, sha: ctx.sha, on: ctx.mainSha, checks: checks.map((c) => c.name), changed: ctx.changed, release });
      if (mine) await held;
      if (mine) for (const c of checks) ctx.train?.pod(c.name, "ended");
      return await Promise.all(
        checks.map((c) =>
          recorded(ctx, c.name, async () => {
            const back = mine && handsBack.has(ctx.landingId!) && (c.name === "gen" || !checks.some((k) => k.name === "gen")) ? mkdtempSync(path.join(sandbox.home, "handback-")) : null;
            if (back) {
              mkdirSync(path.join(back, "files", "gen"), { recursive: true });
              writeFileSync(path.join(back, "files", "gen", "out.txt"), "regenerated\n");
            }
            const report = reports.get(c.name);
            return { name: c.name, state: mine && fails.has(ctx.landingId!) ? ("failed" as const) : ("passed" as const), output: "ran nowhere", ...(back ? { handedBack: back } : {}), ...(report ? { report: { text: report } } : {}) };
          }),
        ),
      );
    },
  };
  const runsOf = (id: string) => runs.filter((r) => r.id === id);
  /**
   * Until `n` runs of the landing have begun, told by the run as it begins
   * rather than polled, whose 50 ms turns cost the file about 1.4 s (AFK-14724).
   */
  const begun = async (id: string, n = 1) =>
    await new Promise<void>((resolve, reject) => {
      const look = () => {
        if (runsOf(id).length < n) return;
        heard.delete(look);
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        heard.delete(look);
        reject(new Error(`${runsOf(id).length} of ${n} runs of ${id} began in 30 s`));
      }, 30_000);
      heard.add(look);
      look();
    });
  return { runs, runsOf, fails, handsBack, reports, rooms, seats, pool, begun, place };
}

/** A landing of its own todo, off main, changing `file`, confirmed. */
async function queued(w: Awaited<ReturnType<typeof world>>, title: string, file = `${title.replace(/\W+/g, "-")}.txt`) {
  const todo = await storeTodoWrites.createTodo(w.product.id, title, { creator: "human" });
  git(w.work, "fetch", "-q", "origin");
  git(w.work, "checkout", "-q", "-B", todo.ref, "origin/main");
  commit(w.work, file, `${title}\n`, title);
  push(w.bare, w.work, todo.ref, "work");
  const req = { productId: w.product.id, repoName: "app", sessionId: null, ref: todo.ref, todoRef: todo.ref, branch: "work" };
  const first = await requestLanding(req);
  if (!("preview" in first)) throw new Error("the first call should only preview");
  const second = await requestLanding({ ...req, confirm: { what: title, paths: first.preview.paths, diff: first.preview.diff } });
  if (!("landing" in second)) throw new Error("the confirming call should land");
  return second.landing.id;
}

/** The held train place and a landing queued on it, for the train's cases. */
const trainKit = () => ({ train, queued });

describe("landings checked on main plus those ahead of them (AFK-2437)", () => {

  const checksFile = (depth: number) => `depth: ${depth}\nimage: alpine:3\nchecks:\n  ok: echo fine\n`;
  const subjects = (w: { repo: { localPath: string } }, n: number) => git(w.repo.localPath, "log", "--format=%s", `-${n}`).split("\n").reverse();

  it("checks three on overlapping runs, each on main plus those ahead, and lands them in order, each as checked", async () => {
    const t = train();
    const w = await world({ ".afk/checks.yaml": checksFile(3) }, t.place);
    const start = git(w.repo.localPath, "rev-parse", "HEAD");
    const [a, b, c] = [await queued(w, "One"), await queued(w, "Two"), await queued(w, "Three")];
    // All three are checked at once, none yet landed.
    for (const id of [a, b, c]) await t.begun(id);
    expect(git(w.repo.localPath, "rev-parse", "HEAD")).toBe(start);
    // Each on main plus the candidates ahead of it.
    expect(t.runsOf(a)[0].on).toBe(start);
    expect(t.runsOf(b)[0].on).toBe(t.runsOf(a)[0].sha);
    expect(t.runsOf(c)[0].on).toBe(t.runsOf(b)[0].sha);
    // Each is handed its own change's paths alone, never those of the landings ahead (AFK-3257).
    expect([a, b, c].map((id) => t.runsOf(id)[0].changed)).toEqual([["One.txt"], ["Two.txt"], ["Three.txt"]]);

    // Let the last go first: it still waits for those ahead, and main moves in order.
    t.runsOf(c)[0].release();
    t.runsOf(b)[0].release();
    await vi.waitFor(async () => expect((await storeLandings.getLanding(c))?.step).toBe("waiting for the landings ahead of it to land as it was checked on them"), { timeout: 30_000 });
    expect(git(w.repo.localPath, "rev-parse", "HEAD")).toBe(start);
    t.runsOf(a)[0].release();
    const done = await Promise.all([a, b, c].map(async (id) => (await holdLanding(id, 60_000))!));
    expect(done.map((l) => l.state)).toEqual(["landed", "landed", "landed"]);
    expect(subjects(w, 3)).toEqual(["One", "Two", "Three"]);
    // Each landed commit is the one its checks ran on, once each.
    for (const [i, l] of done.entries()) {
      expect(t.runsOf(l.id)).toHaveLength(1);
      expect(l.landedSha).toBe(t.runsOf(l.id)[0].sha);
      expect(l.result?.checkedOn).toEqual({ main: t.runsOf(l.id)[0].on, ahead: i === 0 ? null : done[i - 1].id, sha: t.runsOf(l.id)[0].sha });
    }
    expect(git(w.repo.localPath, "rev-parse", "HEAD")).toBe(done[2].landedSha);
  });

  it("checks the ones behind a failure again without it, and lands them", async () => {
    const t = train();
    const w = await world({ ".afk/checks.yaml": checksFile(3) }, t.place);
    const [a, b, c] = [await queued(w, "One"), await queued(w, "Two"), await queued(w, "Three")];
    t.fails.add(b);
    for (const id of [a, b, c]) await t.begun(id);
    // The second fails while the first is still checked: the third, checked on it, is checked again without it.
    t.runsOf(b)[0].release();
    t.runsOf(c)[0].release();
    await t.begun(c, 2);
    expect(t.runsOf(c)[1].on).toBe(t.runsOf(a)[0].sha);
    t.runsOf(a)[0].release();
    t.runsOf(c)[1].release();
    const [da, db_, dc] = await Promise.all([a, b, c].map(async (id) => (await holdLanding(id, 60_000))!));
    expect([da.state, db_.state, dc.state]).toEqual(["landed", "failed", "landed"]);
    expect(db_.result?.error).toMatch(/^ok failed/);
    expect(subjects(w, 2)).toEqual(["One", "Three"]);
    expect(dc.landedSha).toBe(t.runsOf(c)[1].sha);
    // The second was checked once: the first landed as it was checked on, so its failure stands.
    expect(t.runsOf(b)).toHaveLength(1);
    expect(t.runsOf(c)).toHaveLength(2);
  });

  it("lists the runs of an attempt checked on a landing that failed ahead apart, naming it (AFK-6351)", async () => {
    const t = train();
    const w = await world({ ".afk/checks.yaml": checksFile(3) }, t.place);
    const [a, b, c] = [await queued(w, "One"), await queued(w, "Two"), await queued(w, "Three")];
    // The first fails, and the third's first check, run on a candidate carrying it, fails with it.
    t.fails.add(a);
    t.fails.add(c);
    for (const id of [a, b, c]) await t.begun(id);
    expect(t.runsOf(c)[0].on).toBe(t.runsOf(b)[0].sha);
    t.runsOf(a)[0].release();
    expect((await holdLanding(a, 60_000))?.state).toBe("failed");
    t.runsOf(b)[0].release();
    t.runsOf(c)[0].release();
    await t.begun(c, 2);
    t.fails.delete(c);
    await t.begun(b, 2);
    t.runsOf(b)[1].release();
    t.runsOf(c)[1].release();
    expect((await holdLanding(b, 60_000))?.state).toBe("landed");
    const done = (await holdLanding(c, 60_000))!;
    expect(done.state).toBe("landed");
    expect(done.landedSha).toBe(t.runsOf(c)[1].sha);
    const row = (await storeLandings.getLanding(c))!;
    const first = (await storeLandings.getLanding(a))!.ref;
    const report = await landingReport(row);
    const line = `checked first on ${first}'s landing, which failed, then again without it`;
    expect(report.checks).toEqual([{ name: "ok", state: "passed", ms: expect.any(Number) }]);
    expect(report.checkedBefore).toEqual([{ checked: line, checks: [{ name: "ok", state: "failed", ms: expect.any(Number), output: "ran nowhere" }] }]);
    expect(report.checkedOn).toMatchObject({ sha: t.runsOf(c)[1].sha });
    expect(report).not.toHaveProperty("checkedAgain");
    // What its parked Do hears carries the line, and the earlier runs without their output.
    const said = landingSaid(row.ref, row, "landed", report);
    expect(said).toContain(`It was ${line}`);
    expect(said).toContain(JSON.stringify({ checked: line, checks: [{ name: "ok", state: "failed" }] }));
  });

  it("checks one joining after a failure ahead on no base carrying it, waiting for the next candidate instead (AFK-5821)", async () => {
    const t = train();
    const w = await world({ ".afk/checks.yaml": checksFile(3) }, t.place);
    const start = git(w.repo.localPath, "rev-parse", "HEAD");
    const [a, b] = [await queued(w, "One"), await queued(w, "Two")];
    t.fails.add(a);
    for (const id of [a, b]) await t.begun(id);
    expect(t.runsOf(b)[0].on).toBe(t.runsOf(a)[0].sha);
    // The first fails while the second's checks still run on its candidate, and only then does the third join.
    t.runsOf(a)[0].release();
    expect((await holdLanding(a, 60_000))?.state).toBe("failed");
    const c = await queued(w, "Three");
    await new Promise((r) => setTimeout(r, 300));
    expect(t.runsOf(c)).toHaveLength(0);
    // The second is checked again on main, and the third on that candidate, once.
    t.runsOf(b)[0].release();
    await t.begun(b, 2);
    expect(t.runsOf(b)[1].on).toBe(start);
    await t.begun(c);
    expect(t.runsOf(c)[0].on).toBe(t.runsOf(b)[1].sha);
    t.runsOf(b)[1].release();
    t.runsOf(c)[0].release();
    const [db_, dc] = await Promise.all([b, c].map(async (id) => (await holdLanding(id, 60_000))!));
    expect([db_.state, dc.state]).toEqual(["landed", "landed"]);
    expect(t.runsOf(c)).toHaveLength(1);
    expect(subjects(w, 2)).toEqual(["Two", "Three"]);
    expect(git(w.repo.localPath, "log", "--format=%s").split("\n")).not.toContain("One");
  });

  it("reads a failure ahead down the chain, so one joining behind two checked on it waits too (AFK-5821)", async () => {
    const t = train();
    const w = await world({ ".afk/checks.yaml": checksFile(4) }, t.place);
    const [a, b, c] = [await queued(w, "One"), await queued(w, "Two"), await queued(w, "Three")];
    t.fails.add(a);
    for (const id of [a, b, c]) await t.begun(id);
    expect(t.runsOf(c)[0].on).toBe(t.runsOf(b)[0].sha);
    // The first fails while the second and third still check: the third's base carries it only through the second's.
    t.runsOf(a)[0].release();
    expect((await holdLanding(a, 60_000))?.state).toBe("failed");
    const d = await queued(w, "Four");
    await new Promise((r) => setTimeout(r, 300));
    expect(t.runsOf(d)).toHaveLength(0);
    t.runsOf(b)[0].release();
    t.runsOf(c)[0].release();
    await t.begun(c, 2);
    await t.begun(d);
    expect(t.runsOf(d)[0].on).toBe(t.runsOf(c)[1].sha);
    await t.begun(b, 2);
    for (const r of [t.runsOf(b)[1], t.runsOf(c)[1], t.runsOf(d)[0]]) r.release();
    const done = await Promise.all([b, c, d].map(async (id) => (await holdLanding(id, 60_000))!));
    expect(done.map((l) => l.state)).toEqual(["landed", "landed", "landed"]);
    expect(t.runsOf(d)).toHaveLength(1);
    expect(subjects(w, 3)).toEqual(["Two", "Three", "Four"]);
  });

  it("checks one joining after a failure on main, before its end is written, on main, never on its candidate (AFK-10892)", async () => {
    const t = train();
    const w = await world({ ".afk/checks.yaml": checksFile(3) }, t.place);
    const start = git(w.repo.localPath, "rev-parse", "HEAD");
    const a = await queued(w, "One");
    t.fails.add(a);
    await t.begun(a);
    // Its checks end failed, and its end is held unwritten, its pods already ended.
    let reached!: () => void;
    const atEnd = new Promise<void>((r) => (reached = r));
    let letGo!: () => void;
    endGate.hold = { id: a, reached, held: new Promise<void>((r) => (letGo = r)) };
    t.runsOf(a)[0].release();
    await atEnd;
    const b = await queued(w, "Two");
    await t.begun(b);
    expect(t.runsOf(b)[0].on).toBe(start);
    letGo();
    t.runsOf(b)[0].release();
    expect((await holdLanding(a, 60_000))?.state).toBe("failed");
    const done = (await holdLanding(b, 60_000))!;
    expect(done.state).toBe("landed");
    expect(t.runsOf(b)).toHaveLength(1);
    expect(subjects(w, 1)).toEqual(["Two"]);
  });

  it("checks those behind a failed first landing again on main, never landing its commits", async () => {
    const t = train();
    const w = await world({ ".afk/checks.yaml": checksFile(2) }, t.place);
    const start = git(w.repo.localPath, "rev-parse", "HEAD");
    const [a, b] = [await queued(w, "One"), await queued(w, "Two")];
    t.fails.add(a);
    for (const id of [a, b]) await t.begun(id);
    // The second passes on the first's candidate, which never lands.
    t.runsOf(b)[0].release();
    t.runsOf(a)[0].release();
    await t.begun(b, 2);
    expect(t.runsOf(b)[1].on).toBe(start);
    t.runsOf(b)[1].release();
    expect((await holdLanding(a, 60_000))?.state).toBe("failed");
    const done = (await holdLanding(b, 60_000))!;
    expect(done.state).toBe("landed");
    expect(subjects(w, 1)).toEqual(["Two"]);
    expect(git(w.repo.localPath, "log", "--format=%s").split("\n")).not.toContain("One");
    expect(git(w.repo.localPath, "rev-parse", "HEAD^")).toBe(start);
  });

  it("holds a conflict met on a landing ahead until that one lands, and checks again where it doesn't", async () => {
    const t = train();
    const w = await world({ ".afk/checks.yaml": checksFile(2) }, t.place);
    const start = git(w.repo.localPath, "rev-parse", "HEAD");
    const a = await queued(w, "One", "same.txt");
    await t.begun(a);
    t.fails.add(a);
    // Off main it applies, but not on the first's candidate, which changes the same file.
    const b = await queued(w, "Two", "same.txt");
    await new Promise((r) => setTimeout(r, 300));
    expect((await storeLandings.getLanding(b))?.state).toBe("running");
    t.runsOf(a)[0].release();
    expect((await holdLanding(a, 60_000))?.state).toBe("failed");
    await t.begun(b);
    expect(t.runsOf(b)[0].on).toBe(start);
    t.runsOf(b)[0].release();
    expect((await holdLanding(b, 60_000))?.state).toBe("landed");
    expect(readFileSync(path.join(w.repo.localPath, "same.txt"), "utf8")).toBe("Two\n");
  });

  it("checks the one behind again on what the one ahead landed, where its checks handed a commit back", async () => {
    const t = train();
    const w = await world({ "gen/out.txt": "stale\n", ".afk/checks.yaml": "depth: 2\nimage: alpine:3\nchecks:\n  gen: { run: regenerate, hands_back: [gen] }\n" }, t.place);
    const [a, b] = [await queued(w, "One"), await queued(w, "Two")];
    t.handsBack.add(a);
    for (const id of [a, b]) await t.begun(id);
    expect(t.runsOf(b)[0].on).toBe(t.runsOf(a)[0].sha);
    t.runsOf(b)[0].release();
    t.runsOf(a)[0].release();
    const first = (await holdLanding(a, 60_000))!;
    expect(first.state).toBe("landed");
    expect(first.landedSha).not.toBe(t.runsOf(a)[0].sha);
    await t.begun(b, 2);
    expect(t.runsOf(b)[1].on).toBe(first.landedSha);
    t.runsOf(b)[1].release();
    const second = (await holdLanding(b, 60_000))!;
    expect(second.state).toBe("landed");
    expect(git(w.repo.localPath, "rev-parse", "HEAD^")).toBe(first.landedSha);
    expect(readFileSync(path.join(w.repo.localPath, "gen/out.txt"), "utf8")).toBe("regenerated\n");
  });

  describe("behind a candidate that gains what its checks handed back (AFK-7991)", () => {
    const withGen = "depth: 2\nimage: alpine:3\nchecks:\n  gen: { run: regenerate, hands_back: [gen] }\n  ok: echo fine\n  after: { run: read gen, needs: [gen] }\n";

    it("runs again only the checks the commit names and those that need them, keeping the rest as reused", async () => {
      const t = train();
      const w = await world({ "gen/out.txt": "stale\n", ".afk/checks.yaml": withGen }, t.place);
      const [a, b] = [await queued(w, "One"), await queued(w, "Two")];
      t.handsBack.add(a);
      for (const id of [a, b]) await t.begun(id);
      expect(t.runsOf(b)[0]).toMatchObject({ on: t.runsOf(a)[0].sha, checks: ["gen", "ok", "after"] });
      t.runsOf(b)[0].release();
      t.runsOf(a)[0].release();
      const first = (await holdLanding(a, 60_000))!;
      expect(first.state).toBe("landed");
      expect(first.landedSha).not.toBe(t.runsOf(a)[0].sha);
      // Checked again on what the first landed, it runs gen and what needs it, and nothing else.
      await t.begun(b, 2);
      expect(t.runsOf(b)[1]).toMatchObject({ on: first.landedSha, checks: ["gen", "after"] });
      t.runsOf(b)[1].release();
      const second = (await holdLanding(b, 60_000))!;
      expect(second.state).toBe("landed");
      expect(second.landedSha).toBe(t.runsOf(b)[1].sha);
      expect(git(w.repo.localPath, "rev-parse", "HEAD^")).toBe(first.landedSha);
      expect(readFileSync(path.join(w.repo.localPath, "gen/out.txt"), "utf8")).toBe("regenerated\n");
      // ok ran once, on its first candidate, and its second row is that pass, reused.
      const oks = (await theirRuns(b)).filter((r) => r.name === "ok");
      expect(oks.map((r) => ({ state: r.state, sha: r.sha, reusedFrom: r.reusedFrom }))).toEqual([
        { state: "passed", sha: t.runsOf(b)[0].sha, reusedFrom: null },
        { state: "passed", sha: t.runsOf(b)[1].sha, reusedFrom: t.runsOf(b)[0].sha },
      ]);
      expect((await theirRuns(b)).filter((r) => r.name === "gen" && !r.reusedFrom)).toHaveLength(2);
    });

    it("keeps a complete journey's fast check with the report it read, so the journey reads as passed", async () => {
      const t = train();
      t.reports.set("e2e", JSON.stringify({
        suites: [{ title: "pay.spec.ts", file: "pay.spec.ts", specs: [{ title: "a guest pays", file: "pay.spec.ts", tests: [{ projectName: "chromium", status: "expected", results: [{ status: "passed" }] }] }], suites: [] }],
      }));
      const w = await world({ "gen/out.txt": "stale\n", ".afk/checks.yaml": "depth: 2\nimage: alpine:3\nchecks:\n  gen: { run: regenerate, hands_back: [gen] }\n  e2e: { run: npx playwright test, report: test-results/e2e.json }\n" }, t.place);
      // A journey whose test passed as it was declared, and so is complete.
      const pays = await storeJourneys.addJourney({ productId: w.product.id, title: "A guest pays", roles: ["Guest"], why: "Money." });
      const todo = await storeTodoWrites.createTodo(w.product.id, "Declare", { creator: "human" });
      git(w.work, "fetch", "-q", "origin");
      git(w.work, "checkout", "-q", "-B", todo.ref, "origin/main");
      commit(w.work, "e2e/pay.spec.ts", "test('a guest pays')\n", "The test");
      commit(w.work, ".afk/journeys.yaml", `journeys:\n  ${pays.ref}:\n    test: { file: e2e/pay.spec.ts, name: a guest pays }\n    fast: e2e\n    slow: npx playwright test e2e/pay.spec.ts\n    surfaces: [{ kind: browser, name: Desk }]\n`, "Declare the journey");
      push(w.bare, w.work, todo.ref, "work");
      const req = { productId: w.product.id, repoName: "app", sessionId: null, ref: todo.ref, todoRef: todo.ref, branch: "work" };
      const preview = await requestLanding(req);
      if (!("preview" in preview)) throw new Error("the first call should only preview");
      const declared = await requestLanding({ ...req, confirm: { what: "Declare", paths: preview.preview.paths, diff: preview.preview.diff } });
      if (!("landing" in declared)) throw new Error("the confirming call should land");
      await t.begun(declared.landing.id);
      t.runsOf(declared.landing.id)[0].release();
      expect((await holdLanding(declared.landing.id, 60_000))?.state).toBe("landed");
      expect((await storeJourneys.getJourney(pays.ref))!.state).toBe("complete");

      const [a, b] = [await queued(w, "One"), await queued(w, "Two")];
      t.handsBack.add(a);
      for (const id of [a, b]) await t.begun(id);
      t.runsOf(b)[0].release();
      t.runsOf(a)[0].release();
      expect((await holdLanding(a, 60_000))?.state).toBe("landed");
      await t.begun(b, 2);
      expect(t.runsOf(b)[1].checks).toEqual(["gen"]);
      t.runsOf(b)[1].release();
      const second = (await holdLanding(b, 60_000))!;
      expect(second.state).toBe("landed");
      expect(second.result!.journeys).toEqual([{ ref: pays.ref, check: "e2e", result: "passed", why: null }]);
      expect((await theirRuns(b)).filter((r) => r.name === "e2e").map((r) => r.reusedFrom)).toEqual([null, t.runsOf(b)[0].sha]);
    });

    it("keeps them for every landing behind, each checked on the one ahead of it", async () => {
      const t = train();
      const w = await world({ "gen/out.txt": "stale\n", ".afk/checks.yaml": withGen.replace("depth: 2", "depth: 3") }, t.place);
      const [a, b, c] = [await queued(w, "One"), await queued(w, "Two"), await queued(w, "Three")];
      t.handsBack.add(a);
      for (const id of [a, b, c]) await t.begun(id);
      expect(t.runsOf(c)[0].on).toBe(t.runsOf(b)[0].sha);
      t.runsOf(c)[0].release();
      t.runsOf(b)[0].release();
      t.runsOf(a)[0].release();
      await t.begun(b, 2);
      await t.begun(c, 2);
      // The third, checked on the second's first candidate, waits for its second and runs again on it alone.
      expect(t.runsOf(c)[1]).toMatchObject({ on: t.runsOf(b)[1].sha, checks: ["gen", "after"] });
      expect(t.runsOf(b)[1].checks).toEqual(["gen", "after"]);
      t.runsOf(b)[1].release();
      t.runsOf(c)[1].release();
      const done = await Promise.all([a, b, c].map(async (id) => (await holdLanding(id, 60_000))!));
      expect(done.map((l) => l.state)).toEqual(["landed", "landed", "landed"]);
      expect(subjects(w, 4)).toEqual(["One", expect.stringMatching(/^What gen handed back is regenerated/), "Two", "Three"]);
      for (const id of [b, c]) expect(t.runsOf(id)).toHaveLength(2);
      for (const id of [b, c]) expect((await theirRuns(id)).filter((r) => r.name === "ok").map((r) => r.reusedFrom)).toEqual([null, t.runsOf(id)[0].sha]);
    });

    it("checks everything again where it failed on the first candidate", async () => {
      const t = train();
      const w = await world({ "gen/out.txt": "stale\n", ".afk/checks.yaml": withGen }, t.place);
      const [a, b] = [await queued(w, "One"), await queued(w, "Two")];
      t.handsBack.add(a);
      t.fails.add(b);
      for (const id of [a, b]) await t.begun(id);
      t.runsOf(b)[0].release();
      t.runsOf(a)[0].release();
      expect((await holdLanding(a, 60_000))?.state).toBe("landed");
      await t.begun(b, 2);
      expect(t.runsOf(b)[1].checks).toEqual(["gen", "ok", "after"]);
      t.runsOf(b)[1].release();
      expect((await holdLanding(b, 60_000))?.state).toBe("failed");
    });

    it("checks everything again where the one ahead never lands", async () => {
      const t = train();
      const w = await world({ "gen/out.txt": "stale\n", ".afk/checks.yaml": withGen }, t.place);
      const [a, b] = [await queued(w, "One"), await queued(w, "Two")];
      t.handsBack.add(a);
      for (const id of [a, b]) await t.begun(id);
      t.runsOf(b)[0].release();
      // The first fails instead, handing nothing back: the second is checked again on main, all of it.
      t.fails.add(a);
      t.runsOf(a)[0].release();
      expect((await holdLanding(a, 60_000))?.state).toBe("failed");
      await t.begun(b, 2);
      expect(t.runsOf(b)[1].checks).toEqual(["gen", "ok", "after"]);
      t.runsOf(b)[1].release();
      expect((await holdLanding(b, 60_000))?.state).toBe("landed");
    });
  });

  it.each([
    ["at depth 1", 1, "cell"],
  ] as const)("checks one landing at a time %s, as before", async (_, depth, where) => {
    const t = train();
    const w = await world({ ".afk/checks.yaml": checksFile(depth) }, { ...t.place, where });
    const [a, b] = [await queued(w, "One"), await queued(w, "Two")];
    await t.begun(a);
    await new Promise((r) => setTimeout(r, 300));
    expect(t.runsOf(b)).toHaveLength(0);
    expect((await storeLandings.getLanding(b))?.state).toBe("queued");
    t.runsOf(a)[0].release();
    expect((await holdLanding(a, 60_000))?.state).toBe("landed");
    await t.begun(b);
    expect(t.runsOf(b)[0].on).toBe((await storeLandings.getLanding(a))?.landedSha);
    t.runsOf(b)[0].release();
    expect((await holdLanding(b, 60_000))?.result?.checkedOn).toMatchObject({ ahead: null });
  });
});

describe("a train in a cell that takes landings by room (AFK-4435)", () => {
  /** The same held place as the train's above, its checks file declaring no depth. */
  async function byRoom(rooms: Record<string, PodRoom | "silent"> = {}, file = "image: alpine:3\nchecks:\n  ok: echo fine\n", pool = true) {
    const { train, queued } = trainKit();
    const t = train();
    t.pool.said = pool;
    const w = await world({ ".afk/checks.yaml": file }, t.place);
    return { t, w, queued: async (title: string) => {
      const id = await queued(w, title);
      if (rooms[title]) t.rooms.set(id, rooms[title]);
      return id;
    } };
  }
  /** That `id` is still queued a moment on, its checks never begun. */
  const stillQueued = async (t: { runsOf: (id: string) => unknown[] }, id: string) => {
    await new Promise((r) => setTimeout(r, 300));
    expect(t.runsOf(id)).toHaveLength(0);
    expect((await storeLandings.getLanding(id))?.state).toBe("queued");
  };

  it("adds landings while every pod on the train is placed, with no depth declared", async () => {
    const { t, queued } = await byRoom();
    const ids = [await queued("One"), await queued("Two"), await queued("Three")];
    for (const id of ids) await t.begun(id);
    for (const id of ids) t.runsOf(id)[0].release();
    for (const id of ids) expect((await holdLanding(id, 60_000))?.state).toBe("landed");
  });

  it("adds a ninth landing while every pod on the train is placed, with no ceiling but room (AFK-8991)", async () => {
    const { t, queued } = await byRoom();
    const ids: string[] = [];
    for (let i = 1; i <= 9; i++) ids.push(await queued(`Car ${i}`));
    // All nine are checked at once: none waits for the eight ahead to land.
    for (const id of ids) await t.begun(id);
    for (const id of ids) t.runsOf(id)[0].release();
    for (const id of ids) expect((await holdLanding(id, 60_000))?.state).toBe("landed");
  });

  it.each([
    ["a pod Pending on the checks pool for room it can't make", "room"],
    ["a check the checks quota refuses", "quota"],
    ["a pod whose cell hasn't said where it stands", "asked"],
  ] as const)("adds none behind %s, and takes the next once it ends", async (_, room) => {
    const { t, queued } = await byRoom({ One: room });
    const a = await queued("One");
    await t.begun(a);
    const b = await queued("Two");
    await stillQueued(t, b);
    t.runsOf(a)[0].release();
    expect((await holdLanding(a, 60_000))?.state).toBe("landed");
    await t.begun(b);
    t.runsOf(b)[0].release();
    expect((await holdLanding(b, 60_000))?.state).toBe("landed");
  });

  it("adds one behind a pod waiting for a node the autoscaler is making: that is no want of room", async () => {
    const { t, queued } = await byRoom({ One: "node" });
    const [a, b] = [await queued("One"), await queued("Two")];
    for (const id of [a, b]) await t.begun(id);
    for (const id of [a, b]) t.runsOf(id)[0].release();
    for (const id of [a, b]) expect((await holdLanding(id, 60_000))?.state).toBe("landed");
  });

  it("adds none while the head has fallen back to the cell's pool, though its pods are placed there", async () => {
    const { t, queued } = await byRoom();
    const a = await queued("One");
    await t.begun(a);
    t.seats.get(a)!.fellBack();
    const b = await queued("Two");
    await stillQueued(t, b);
    t.runsOf(a)[0].release();
    expect((await holdLanding(a, 60_000))?.state).toBe("landed");
    await t.begun(b);
    t.runsOf(b)[0].release();
    expect((await holdLanding(b, 60_000))?.state).toBe("landed");
  });

  it("keeps the train one landing deep where its cell's agent says nothing of where a pod stands", async () => {
    const { t, queued } = await byRoom({ One: "silent", Two: "silent" });
    const [a, b] = [await queued("One"), await queued("Two")];
    await t.begun(a);
    await stillQueued(t, b);
    t.runsOf(a)[0].release();
    expect((await holdLanding(a, 60_000))?.state).toBe("landed");
    await t.begun(b);
    t.runsOf(b)[0].release();
    expect((await holdLanding(b, 60_000))?.state).toBe("landed");
  });

  it("holds the train to a declared depth, though its pods have room", async () => {
    const { t, queued } = await byRoom({}, "depth: 2\nimage: alpine:3\nchecks:\n  ok: echo fine\n");
    const [a, b] = [await queued("One"), await queued("Two")];
    for (const id of [a, b]) await t.begun(id);
    const c = await queued("Three");
    await stillQueued(t, c);
    t.runsOf(a)[0].release();
    expect((await holdLanding(a, 60_000))?.state).toBe("landed");
    await t.begun(c);
    for (const id of [b, c]) t.runsOf(id)[0].release();
    for (const id of [b, c]) expect((await holdLanding(id, 60_000))?.state).toBe("landed");
  });

  it("takes one landing at a time in a cell whose agent says it has no checks pool, its pods placed and no depth declared (AFK-5387)", async () => {
    const { t, queued } = await byRoom({}, undefined, false);
    const [a, b] = [await queued("One"), await queued("Two")];
    await t.begun(a);
    await stillQueued(t, b);
    t.runsOf(a)[0].release();
    expect((await holdLanding(a, 60_000))?.state).toBe("landed");
    await t.begun(b);
    t.runsOf(b)[0].release();
    expect((await holdLanding(b, 60_000))?.state).toBe("landed");
  });

  it("takes as many as a declared depth in a cell with no checks pool, though a pod waits for room (AFK-5387)", async () => {
    const { t, queued } = await byRoom({ One: "room" }, "depth: 2\nimage: alpine:3\nchecks:\n  ok: echo fine\n", false);
    const [a, b] = [await queued("One"), await queued("Two")];
    for (const id of [a, b]) await t.begun(id);
    const c = await queued("Three");
    await stillQueued(t, c);
    t.runsOf(a)[0].release();
    expect((await holdLanding(a, 60_000))?.state).toBe("landed");
    await t.begun(c);
    for (const id of [b, c]) t.runsOf(id)[0].release();
    for (const id of [b, c]) expect((await holdLanding(id, 60_000))?.state).toBe("landed");
  });

  /** The landings of these ids the lander says wait for room, each with its cell (AFK-7973). */
  const waitingOf = (...ids: string[]) => new Map([...landingsWaitingForRoom()].filter(([id]) => ids.includes(id)));
  const ONE_DEEP = "depth: 1\nimage: alpine:3\nchecks:\n  ok: echo fine\n";

  it("says a new Do in its cell waits behind each landing, from queued until its pods are placed (AFK-7973)", async () => {
    const { t, queued } = await byRoom({ One: "room" });
    const a = await queued("One");
    await t.begun(a);
    const b = await queued("Two");
    await stillQueued(t, b);
    // The head's pod waits for room, and the one behind waits its turn: both hold new Dos.
    expect(waitingOf(a, b)).toEqual(new Map([[a, "cell-1"], [b, "cell-1"]]));
    t.runsOf(a)[0].release();
    expect((await holdLanding(a, 60_000))?.state).toBe("landed");
    await t.begun(b);
    // Its pods placed, it holds nothing more.
    expect(waitingOf(a, b)).toEqual(new Map());
    t.runsOf(b)[0].release();
    expect((await holdLanding(b, 60_000))?.state).toBe("landed");
  });

  it("keeps the next landing waiting for room in the gap after the head's pods are placed and before its own are asked (AFK-7973)", async () => {
    // 17 Nov 2026: AFK-6813's suite pod placed at 20:07:27, AFK-6596's Pending at 20:13:36, and 11 new Dos started between.
    const { t, queued } = await byRoom({}, ONE_DEEP);
    const a = await queued("One");
    await t.begun(a);
    const b = await queued("Two");
    await stillQueued(t, b);
    expect(waitingOf(a, b)).toEqual(new Map([[b, "cell-1"]]));
    t.runsOf(a)[0].release();
    expect((await holdLanding(a, 60_000))?.state).toBe("landed");
    await t.begun(b);
    t.runsOf(b)[0].release();
    expect((await holdLanding(b, 60_000))?.state).toBe("landed");
    expect(waitingOf(a, b)).toEqual(new Map());
  });

  it("says no landing waits for room while its train waits only for a node its pool is adding (AFK-7973)", async () => {
    const { t, queued } = await byRoom({ One: "node" }, ONE_DEEP);
    const a = await queued("One");
    await t.begun(a);
    const b = await queued("Two");
    await stillQueued(t, b);
    expect(waitingOf(a, b)).toEqual(new Map());
    // The node comes: the one queued behind holds again at once.
    t.seats.get(a)!.pod("ok", "placed");
    expect(waitingOf(a, b)).toEqual(new Map([[b, "cell-1"]]));
    t.runsOf(a)[0].release();
    expect((await holdLanding(a, 60_000))?.state).toBe("landed");
    await t.begun(b);
    t.runsOf(b)[0].release();
    expect((await holdLanding(b, 60_000))?.state).toBe("landed");
  });

  it("says no landing waits for room in a cell with no checks pool (AFK-7973)", async () => {
    const { t, queued } = await byRoom({ One: "room" }, undefined, false);
    const a = await queued("One");
    await t.begun(a);
    const b = await queued("Two");
    await stillQueued(t, b);
    expect(waitingOf(a, b)).toEqual(new Map());
    t.runsOf(a)[0].release();
    expect((await holdLanding(a, 60_000))?.state).toBe("landed");
    await t.begun(b);
    t.runsOf(b)[0].release();
    expect((await holdLanding(b, 60_000))?.state).toBe("landed");
  });

  /** The docs export's landing, as the lander's sweep asks it (AFK-1463): a change under docs/store/ alone. */
  const docsQueued = async (w: Awaited<ReturnType<typeof world>>) => {
    git(w.work, "fetch", "-q", "origin");
    git(w.work, "checkout", "-q", "-B", "docs-export", "origin/main");
    commit(w.work, "docs/store/README.md", "re-exported\n", "docs/store re-exported from the store");
    push(w.bare, w.work, DOCS_REF, DOCS_BRANCH);
    const req = { productId: w.product.id, repoName: "app", sessionId: null, ref: DOCS_REF, todoRef: null, branch: DOCS_BRANCH };
    const first = await requestLanding(req);
    if (!("preview" in first)) throw new Error("the first call should only preview");
    const second = await requestLanding({ ...req, confirm: { what: "docs/store/ re-exported from the store", paths: first.preview.paths, diff: first.preview.diff } });
    if (!("landing" in second)) throw new Error("the confirming call should land");
    return second.landing.id;
  };

  it("says the docs export, which puts no pod on the checks pool, waits for no room while it waits its turn (AFK-8178)", async () => {
    // 18 Nov 2026: one asked at 06:39:55 waited until 07:11:55, holding every new Do in Dev Squad's cell.
    const { t, w, queued } = await byRoom({ One: "room" }, ONE_DEEP);
    const a = await queued("One");
    await t.begun(a);
    const d = await docsQueued(w);
    await new Promise((r) => setTimeout(r, 300));
    expect((await storeLandings.getLanding(d))?.state).toBe("queued");
    expect(waitingOf(a, d)).toEqual(new Map([[a, "cell-1"]]));
    t.runsOf(a)[0].release();
    expect((await holdLanding(a, 60_000))?.state).toBe("landed");
    expect((await holdLanding(d, 60_000))?.state).toBe("landed");
    // It ran none of main's checks, and its end owes no new Do.
    expect(t.runsOf(d)).toHaveLength(0);
    expect(waitingOf(a, d)).toEqual(new Map());
  });

  it("owes its cell one new Do for each landing that lands while others wait for room there, and none for the docs export (AFK-8178)", async () => {
    // Nothing but these landings waits for room in the cell.
    reportSessions("cell-1", { budget: { memoryBytes: 64 * 1024 ** 3, reserveBytes: 0 }, server: "", sandboxes: [] });
    // Two's and Three's pods wait for room on the checks pool, so each holds new Dos until it lands.
    const { t, w, queued } = await byRoom({ Two: "room", Three: "room" }, ONE_DEEP);
    const [a, b] = [await queued("One"), await queued("Two")];
    await t.begun(a);
    await stillQueued(t, b);
    expect(pacedIn("cell-1")).toBe(0);
    t.runsOf(a)[0].release();
    expect((await holdLanding(a, 60_000))?.state).toBe("landed");
    // Two still waits for room as the head lands: the cell owes a new Do.
    expect(pacedIn("cell-1")).toBe(1);
    await t.begun(b);
    expect(pacedIn("cell-1")).toBe(1);
    const d = await docsQueued(w);
    const c = await queued("Three");
    t.runsOf(b)[0].release();
    expect((await holdLanding(b, 60_000))?.state).toBe("landed");
    // At most one is owed (AFK-8991): no start is banked for a Do not yet there.
    expect(pacedIn("cell-1")).toBe(1);
    await t.begun(c);
    expect((await holdLanding(d, 60_000))?.state).toBe("landed");
    expect(pacedIn("cell-1")).toBe(1);
    t.runsOf(c)[0].release();
    expect((await holdLanding(c, 60_000))?.state).toBe("landed");
    // None waits once the last lands: nothing is owed.
    expect(pacedIn("cell-1")).toBe(0);
  });

  it("owes its cell nothing for a landing that fails or meets a conflict while others wait for room there: 22 Nov's ends (AFK-9291)", async () => {
    reportSessions("cell-1", { budget: { memoryBytes: 64 * 1024 ** 3, reserveBytes: 0 }, server: "", sandboxes: [] });
    const { t, w, queued: inLine } = await byRoom({ Two: "room", Four: "room" }, ONE_DEEP);
    // One fails its checks; Clash changes the file Two adds, so it meets a conflict once Two lands.
    const a = await inLine("One");
    t.fails.add(a);
    await t.begun(a);
    const [b, c, d] = [await inLine("Two"), await queued(w, "Clash", "Two.txt"), await inLine("Four")];
    t.runsOf(a)[0].release();
    expect((await holdLanding(a, 60_000))?.state).toBe("failed");
    // Three still wait for room, but a failure drains none of them.
    expect(pacedIn("cell-1")).toBe(0);
    await t.begun(b);
    t.runsOf(b)[0].release();
    expect((await holdLanding(b, 60_000))?.state).toBe("landed");
    expect(pacedIn("cell-1")).toBe(1);
    expect((await holdLanding(c, 60_000))?.state).toBe("conflict");
    expect(pacedIn("cell-1")).toBe(1);
    await t.begun(d);
    t.runsOf(d)[0].release();
    expect((await holdLanding(d, 60_000))?.state).toBe("landed");
    expect(pacedIn("cell-1")).toBe(0);
  });

  it("stamps when each landing became the head, and tells its seat", async () => {
    const { t, queued } = await byRoom();
    const [a, b] = [await queued("One"), await queued("Two")];
    for (const id of [a, b]) await t.begun(id);
    const [sa, sb] = [t.seats.get(a)!, t.seats.get(b)!];
    expect(sa.headAt()).not.toBeNull();
    expect(sb.headAt()).toBeNull();
    expect([sa.place(), sb.place()]).toEqual([0, 1]);
    const heard: number[] = [];
    sb.onHead((at) => heard.push(at));
    t.runsOf(a)[0].release();
    expect((await holdLanding(a, 60_000))?.state).toBe("landed");
    await vi.waitFor(() => expect(heard).toHaveLength(1), { timeout: 30_000 });
    expect(sb.headAt()).toBe(heard[0]);
    t.runsOf(b)[0].release();
    expect((await holdLanding(b, 60_000))?.state).toBe("landed");
  });
});

describe("main moving under a landing's checks", () => {
  // A landing by hand on the checkout, while the checks run.
  const moveMain = (w: { repo: { localPath: string } }, n: number) => commit(w.repo.localPath, `hand-${n}.txt`, `${n}\n`, `by hand ${n}`);

  it("rebases and checks again when main moves while its checks run, and lands on top of it", async () => {
    let moved = 0;
    const place = fakePlace({ during: (_ctx, check) => void (check === "ok" && moved === 0 && moveMain(w, ++moved)) });
    const w = await world({ ".afk/checks.yaml": "image: alpine:3\nchecks:\n  ok: echo fine\n" }, place);
    git(w.work, "pull", "-q");
    commit(w.work, "b.txt", "b\n", "B");
    push(w.bare, w.work, "AFK-1101", "moved");
    const done = await land(w.product.id, "AFK-1101", "moved");
    expect(done.state).toBe("landed");
    expect(place.asked.filter((c) => c === "ok")).toHaveLength(2);
    expect(git(w.repo.localPath, "log", "--format=%s", "-3").split("\n")).toEqual(["B", "by hand 1", "add .afk/checks.yaml"]);
  });

  describe("the kill switch thrown while a landing's checks run (AFK-2037)", () => {
    // The check itself throws the switch, so the read before the fast-forward
    // is the first to see it, and nothing races a sleep.
    async function thrownDuringChecks() {
      const { recordKillSwitch } = await import("./kill-switch");
      onTestFinished(async () => void (await recordKillSwitch({ act: "release", person: null, personName: "ops on call", why: "drill over" })));
      const place = fakePlace({ during: async (_ctx, check) => void (check === "ok" && (await recordKillSwitch({ act: "engage", person: null, personName: "ops on call", why: "a drill" }))) });
      const w = await world({ ".afk/checks.yaml": "image: alpine:3\nchecks:\n  ok: echo fine\n" }, place);
      git(w.work, "pull", "-q");
      commit(w.work, "b.txt", "b\n", "B");
      return { w, place };
    }

    it("stops a session's landing before main moves, keeping its branch to land again", async () => {
      const { killSwitchRefusal } = await import("./kill-switch");
      const { w, place } = await thrownDuringChecks();
      push(w.bare, w.work, "AFK-2037", "thrown");
      const before = git(w.repo.localPath, "rev-parse", "HEAD");
      const done = await land(w.product.id, "AFK-2037", "thrown");
      expect(place.asked).toContain("ok");
      expect(done.state).toBe("failed");
      expect(done.result?.error).toBe(await killSwitchRefusal("This landing"));
      expect(git(w.repo.localPath, "rev-parse", "HEAD")).toBe(before);
      expect(git(w.bare, "rev-parse", "refs/heads/main")).toBe(before);
      expect(git(w.bare, "for-each-ref", "--format=%(refname)", "refs/heads/s/")).toBe("refs/heads/s/AFK-2037/thrown");
    });

    it("still lands a person's own landing, so the fix can be installed", async () => {
      const { w } = await thrownDuringChecks();
      push(w.bare, w.work, "AFK-2037", "person");
      const req = { productId: w.product.id, repoName: "app", sessionId: null, ref: "AFK-2037", todoRef: "AFK-2037", branch: "person" };
      const first = await requestLanding(req);
      if (!("preview" in first)) throw new Error("the first call should only preview");
      const second = await requestLanding({ ...req, confirm: { what: "person", ...first.preview } });
      if (!("landing" in second)) throw new Error("the confirming call should land");
      const done = (await holdLanding(second.landing.id, 60_000))!;
      expect(done.result?.error ?? null).toBeNull();
      expect(done.state).toBe("landed");
      expect(git(w.repo.localPath, "log", "--format=%s", "-1")).toBe("B");
    });
  });

  it("gives up once main has moved under every attempt, landing nothing", async () => {
    let moved = 0;
    const w = await world({ ".afk/checks.yaml": "image: alpine:3\nchecks:\n  ok: echo fine\n" }, fakePlace({ during: (_ctx, check) => void (check === "ok" && moveMain(w, ++moved)) }));
    git(w.work, "pull", "-q");
    commit(w.work, "b.txt", "b\n", "B");
    push(w.bare, w.work, "AFK-1101", "racing");
    const done = await land(w.product.id, "AFK-1101", "racing");
    expect(done.state).toBe("failed");
    expect(done.result?.error).toMatch(/^main kept moving under the landing/);
    expect(moved).toBe(3);
    expect(git(w.repo.localPath, "log", "--format=%s", "-1")).toBe("by hand 3");
  });

  it("refuses, in words, to move a workspace checkout left on another branch, and main stays main (AFK-9926)", async () => {
    const w = await world({ ".afk/checks.yaml": "image: alpine:3\nchecks:\n  ok: echo fine\n" });
    git(w.work, "pull", "-q");
    commit(w.work, "b.txt", "b\n", "B");
    push(w.bare, w.work, "AFK-9926", "off-main");
    const before = git(w.repo.localPath, "rev-parse", "main");
    git(w.repo.localPath, "checkout", "-q", "-b", "side");
    const done = await land(w.product.id, "AFK-9926", "off-main");
    expect(done.state).toBe("failed");
    expect(done.result?.error).toBe("the workspace checkout is not on main, so the lander will not move it");
    expect(git(w.bare, "symbolic-ref", "HEAD")).toBe("refs/heads/main");
    expect(git(w.repo.localPath, "rev-parse", "main")).toBe(before);
    expect(git(w.bare, "rev-parse", "refs/heads/main")).toBe(before);
  });
});

describe("a landing behind a candidate that changes the checks file (AFK-9937)", () => {
  // Far enough apart that each change rebases over the other.
  const CHECKS = ["depth: 3", "image: alpine:3", "checks:", "  ok: echo fine", "  pad1: echo 1", "  pad2: echo 2", "  pad3: echo 3", "  pad4: echo 4", "  last: echo last", ""].join("\n");

  it("is checked with that candidate's file as its base", async () => {
    const t = train();
    const w = await world({ ".afk/checks.yaml": CHECKS }, t.place);
    const storeSettings = await import("./store/bound/settings");
    const storeDocs = await import("./store/bound/docs");
    const { holdKey, judgeGuardrail } = await import("./guardrails/hold");
    const { SECURITY_STANDARD_TITLE } = await import("./domain/sessions");
    await storeSettings.setSetting(holdKey(w.product.id), "on");
    onTestFinished(async () => {
      await storeSettings.deleteSetting(holdKey(w.product.id));
    });
    await storeDocs.setDocAccepted((await storeDocs.createDoc({ productId: w.product.id, roleJob: "security_lead" }, SECURITY_STANDARD_TITLE, "## The fence\n")).id, true);
    // Each change to the checks file is approved before it queues, by a landing held on it first, so neither waits on a verdict in the train.
    const branch = async (ref: string, text: string) => {
      git(w.work, "fetch", "-q", "origin");
      git(w.work, "checkout", "-q", "-B", ref, "origin/main");
      commit(w.work, ".afk/checks.yaml", text, ref);
      push(w.bare, w.work, ref, "work");
      const held = await land(w.product.id, ref, "work");
      expect(held.state).toBe("held");
      const hold = (held.result as { guardrail: { hold: string } }).guardrail.hold;
      expect(await judgeGuardrail(w.product.id, "judge", hold, { verdict: "approve", rule: "The fence", why: "A floor of main's checks still runs." })).toMatchObject({ outcome: "approved" });
    };
    // The one ahead adds `fresh` at the top; the one behind drops `last` at the bottom.
    await branch("AFK-1", CHECKS.replace("  ok: echo fine\n", "  ok: echo fine\n  fresh: echo fresh\n"));
    await branch("AFK-2", CHECKS.replace("  last: echo last\n", ""));
    const confirm = async (ref: string) => {
      const req = { productId: w.product.id, repoName: "app", sessionId: null, ref, todoRef: ref, branch: "work" };
      const first = await requestLanding(req);
      if (!("preview" in first)) throw new Error("the first call should only preview");
      const second = await requestLanding({ ...req, confirm: { what: ref, paths: first.preview.paths, diff: first.preview.diff } });
      if (!("landing" in second)) throw new Error("the confirming call should land");
      return second.landing.id;
    };
    const a = await confirm("AFK-1");
    await t.begun(a);
    const b = await confirm("AFK-2");
    // Its branch's checks and its floor, each a run of its own, on the candidate ahead.
    await t.begun(b, 2);
    const [own, floor] = [t.runsOf(b).find((r) => !r.checks.includes("last.main"))!, t.runsOf(b).find((r) => r.checks.includes("last.main"))!];
    expect(own.on).toBe(t.runsOf(a)[0].sha);
    expect(own.checks).toEqual(["ok", "fresh", "pad1", "pad2", "pad3", "pad4"]);
    expect(floor.checks).toEqual(["last.main"]);
    for (const r of [...t.runsOf(a), ...t.runsOf(b)]) r.release();
    const [da, db] = await Promise.all([a, b].map(async (id) => (await holdLanding(id, 60_000))!));
    expect([da.state, db.state]).toEqual(["landed", "landed"]);
    // Against the candidate, `fresh` is no addition of its own.
    expect(da.result?.checksFile).toEqual({ added: ["fresh"], changed: [], dropped: [] });
    expect(db.result?.checksFile).toEqual({ added: [], changed: [], dropped: ["last"] });
  });
});
