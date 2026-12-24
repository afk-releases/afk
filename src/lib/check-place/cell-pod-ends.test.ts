import { gzipSync } from "node:zlib";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { parseChecks } from "../checks";
import type { CheckContext } from "./shared";

/**
 * How each check of a shared pod (AFK-5293) ends where the pod's answer is
 * other than a clean bundle: a pod a restarted server left running (AFK-4042),
 * live output naming a later member, an ask that throws, members the pod never
 * ended (passed but silent, stopped, out of room, failed on the network),
 * bundle rows that skip, time out or carry nothing back (AFK-10240), and a pod
 * lost to the line once or twice (AFK-4200). The cell, the store and the
 * adoption registry are stubbed; each answer is the cell's word as given.
 */

type Answer = Record<string, any> | Error | ((args: Record<string, any>, said: (o: string) => void) => Promise<Record<string, any>>);
const cell = vi.hoisted(() => ({ asked: [] as Record<string, any>[], answers: [] as unknown[] }));
const rows = vi.hoisted(() => ({
  n: 0,
  names: new Map<string, string>(),
  finished: [] as { id: string; name: string; state: string; output: string; endedAt: string | null }[],
  clock: [] as [string, string][],
  live: [] as [string, string][],
  steps: [] as [string, unknown, number | null][],
  readings: [] as [string, unknown][],
}));
const adopt = vi.hoisted(() => ({ left: new Map<string, Record<string, string>>(), stopped: [] as unknown[][] }));

vi.mock("../store/bound/clients", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../store/bound/clients")>()),
  getClient: async (id: string) => ({ id, name: "Acme", cellId: "cell-1" }),
}));
vi.mock("../store/bound/landings", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../store/bound/landings")>()),
  startCheckRun: async (o: { name: string }) => {
    const id = `RUN${++rows.n}-0123456789`;
    rows.names.set(id, o.name);
    return { id };
  },
  checkRunOutput: async (id: string, output: string) => void rows.live.push([rows.names.get(id)!, output]),
  markCheckSelection: async () => {},
  waitCheckRun: async () => {},
  restartCheckRunClock: async (id: string, at: string) => void rows.clock.push([rows.names.get(id)!, at]),
  recordCheckRunSteps: async (id: string, steps: unknown, beforeMs: number | null) => void rows.steps.push([rows.names.get(id)!, steps, beforeMs]),
  recordCheckReadings: async (id: string, kept: unknown) => void rows.readings.push([rows.names.get(id)!, kept]),
  finishCheckRun: async (id: string, state: string, output: string, _reused: string | null, endedAt: string | null) =>
    void rows.finished.push({ id, name: rows.names.get(id) ?? id, state, output, endedAt: endedAt ?? null }),
}));
vi.mock("../gateway/token", () => ({ runGateway: (o: { runId: string }) => ({ id: o.runId, token: "afkgw1.t" }) }));
vi.mock("../cells/coordinator", () => ({
  checkInCell: async (_cellId: string, args: Record<string, any>, _ms: number, said: (o: string) => void) => {
    cell.asked.push(args);
    const next = (cell.answers.shift() ?? { setup: null, check: { code: 0, reason: "Completed", output: "ok" }, error: null }) as Answer;
    if (next instanceof Error) throw next;
    return typeof next === "function" ? await next(args, said) : next;
  },
  askCell: async (_cellId: string, task: { action: string }) => (task.action === "check-stop" ? { removed: true } : { published: 0, discarded: 0 }),
}));
vi.mock("./cell-adopt", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./cell-adopt")>()),
  takeAdoptable: (_landing: string | null, name: string) => {
    const left = adopt.left.get(name) ?? null;
    adopt.left.delete(name);
    return left;
  },
  stopPods: (...args: unknown[]) => void adopt.stopped.push(args),
}));
// No git child: the candidate's tree hash and its archive are the cell's business, not these cases'.
vi.mock("../run-command", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../run-command")>()),
  git: async () => {
    throw new Error("no git here");
  },
}));
vi.mock("../cells/checks", async (importOriginal) => {
  const real = await importOriginal<typeof import("../cells/checks")>();
  return { ...real, offerCheckTree: (cellId: string, gitDir: string, sha: string, ttlMs?: number) => real.offerTree(cellId, gitDir, sha, ttlMs) };
});
vi.stubEnv("AFK_CHECK_PROGRESS_MS", "0");
vi.stubEnv("AFK_LANDER_NETWORK_RETRY_MS", "0");
vi.stubEnv("AFK_CHECK_ROOM_POLL_MS", "1");
vi.stubEnv("AFK_CELL_RUNNER_IMAGE", "afk/runner:abc123");

const { cellPlace } = await import("./cell");

const ctx = {
  product: { id: "p-1", slug: "fixture", name: "Fixture", clientId: "c-1", repos: [] },
  repo: { name: "fixture" },
  clone: "/tmp/clone",
  bare: "/tmp/bare",
  sha: "a".repeat(40),
  mainSha: "b".repeat(40),
  landingId: "land-1",
  sessionId: null,
  trigger: "land",
  shell: {},
} as unknown as CheckContext;

const pair = parseChecks(`image: node:24
checks:
  types: { run: tsc, pod: quick }
  guards: { run: pnpm guards, pod: quick }
`);

const at = (s: number) => `2026-11-09T00:00:${String(s).padStart(2, "0")}Z`;
const b64 = (s: string) => Buffer.from(s).toString("base64");
/** A pod's bundle (podScript's), as its report: `[index, code, started, ended, output, report|null]` per row. */
const bundle = (...members: [number, string, string, string, string, string | null][]) => ({
  gzip: gzipSync(["afk-pod 1", ...members.map(([i, c, s, e, out, rep]) => `${i} ${c} ${s} ${e} ${b64(out)} ${rep === null ? "-" : b64(rep)}`)].join("\n") + "\n").toString("base64"),
});
const answered = (output: string, extra: Record<string, unknown> = {}) => ({ setup: null, check: { code: 0, reason: "Completed", output }, error: null, ...extra });
const times = { podAt: at(0), steps: [{ name: "setup", startedAt: at(1), endedAt: at(2) }, { name: "check", startedAt: at(3), endedAt: at(9) }] };
const removed = (output: string) => ({ setup: null, check: { code: null, reason: null, output }, error: "the check's pod was removed before it finished", podEnd: { reason: "deleted" } });
const finished = (name: string) => rows.finished.filter((r) => r.name === name);

beforeEach(() => {
  Object.assign(cell, { asked: [], answers: [] });
  Object.assign(rows, { n: 0, finished: [], clock: [], live: [], steps: [], readings: [] });
  rows.names.clear();
  adopt.left.clear();
  adopt.stopped = [];
});

describe("a shared pod a restarted server left running (AFK-4042)", () => {
  it("stops its pod and ends its row lost, and the pod runs again whole", async () => {
    adopt.left.set("guards", { id: "OLDRUN-0123456789", name: "guards", startedAt: at(0), cellId: "cell-1", clientId: "c-1" });
    const outcomes = await cellPlace.run(ctx, pair, pair.checks);
    expect(adopt.stopped).toEqual([["cell-1", "c-1", "OLDRUN-0123456789", at(0)]]);
    expect(rows.finished[0]).toMatchObject({
      id: "OLDRUN-0123456789",
      state: "interrupted",
      output: "[afk] afk restarted while this check ran in pod quick, which runs again whole, so its pod was stopped",
    });
    expect(cell.asked).toHaveLength(1);
    expect(outcomes).toHaveLength(2);
  });
});

describe("a shared pod's live output (AFK-5293)", () => {
  it("goes on the row of the member it shows running, starting its clock where it names a start", async () => {
    const trio = parseChecks(`image: node:24
checks:
  types: { run: tsc, pod: quick }
  guards: { run: pnpm guards, pod: quick }
  suite: { run: pnpm test, pod: quick }
`);
    const tick = () => new Promise((r) => setTimeout(r, 5));
    cell.answers.push(async (_args: unknown, said: (o: string) => void) => {
      const head = [`[afk-pod] 0 started ${at(10)}`, "tsc ok", `[afk-pod] 0 ended 0 ${at(11)}`];
      // Before any member starts: the first row's.
      said("installing");
      await tick();
      // A member past the pod's count: the first row's too.
      said(`[afk-pod] 7 started ${at(11)}\nstray`);
      await tick();
      // A start with no stamp the pod's clock writes: its row has the output, and no clock from it.
      said([...head, "[afk-pod] 1 started soon", "guarding"].join("\n"));
      await tick();
      said([...head, "[afk-pod] 1 started soon", "guarding", `[afk-pod] 1 ended 0 ${at(12)}`, `[afk-pod] 2 started ${at(12)}`, "testing"].join("\n"));
      await tick();
      return answered("done", { report: bundle([0, "0", at(10), at(11), "tsc ok\n", null], [1, "0", at(13), at(14), "guarding\n", null], [2, "0", at(15), at(16), "testing\n", null]) });
    });
    const outcomes = await cellPlace.run(ctx, trio, trio.checks);
    expect(outcomes.map((o) => o.state)).toEqual(["passed", "passed", "passed"]);
    expect(rows.live).toContainEqual(["types", "installing"]);
    expect(rows.live).toContainEqual(["types", `[afk-pod] 7 started ${at(11)}\nstray`]);
    expect(rows.live).toContainEqual(["guards", "guarding"]);
    expect(rows.live).toContainEqual(["suite", "testing"]);
    // guards' clock is its bundle's start, the live mark naming none; suite's is the live mark's, before its bundle's.
    expect(rows.clock).toEqual(expect.arrayContaining([["guards", at(13)], ["suite", at(12)]]));
    expect(rows.clock.filter(([n]) => n === "suite")).toEqual([["suite", at(12)]]);
  });
});

describe("a shared pod's members it never ended (AFK-5293)", () => {
  it("ends every member an error where the ask itself threw, the first with its words", async () => {
    cell.answers.push(new Error("the cell's agent refused the ask: bad args"));
    const outcomes = await cellPlace.run(ctx, pair, pair.checks);
    expect(outcomes.map((o) => [o.name, o.state])).toEqual([["types", "error"], ["guards", "error"]]);
    expect(outcomes[0].output).toBe("the cell's agent refused the ask: bad args");
    expect(outcomes[1].output).toBe("[afk] ran in pod quick, after types\n[afk] pod quick ended before guards did (error): its output is on types's row");
  });

  it("ends each an error where the pod passed but said nothing of it, keeping the pod's steps on each row", async () => {
    cell.answers.push(answered("all fine", { times }));
    const outcomes = await cellPlace.run(ctx, pair, pair.checks);
    expect(outcomes.map((o) => [o.state, o.output])).toEqual([
      ["error", "[afk] pod quick passed but said nothing of types"],
      ["error", "[afk] pod quick passed but said nothing of guards"],
    ]);
    // A member with no end of its own keeps the pod's steps as they came; the first row alone its time before the command.
    expect(rows.steps.map(([n, s, ms]) => [n, (s as typeof times).steps, ms])).toEqual([
      ["types", times.steps, 3_000],
      ["guards", times.steps, null],
    ]);
  });

  it("ends a later member stopped, saying why, where the landing stopped the pod", async () => {
    const stops = new AbortController();
    cell.answers.push(async (_args: unknown, said: (o: string) => void) => {
      said([`[afk-pod] 0 started ${at(10)}`, "tsc ok", `[afk-pod] 0 ended 0 ${at(11)}`, `[afk-pod] 1 started ${at(11)}`, "guarding"].join("\n"));
      return await new Promise<never>(() => {});
    });
    const ran = cellPlace.run({ ...ctx, stops }, pair, pair.checks);
    await vi.waitFor(() => expect(cell.asked).toHaveLength(1));
    stops.abort("acme's landing was withdrawn");
    const outcomes = await ran;
    expect(outcomes.map((o) => [o.name, o.state])).toEqual([["types", "passed"], ["guards", "stopped"]]);
    expect(outcomes[1].output).toBe("[afk] ran in pod quick, after types\n[afk] stopped: acme's landing was withdrawn, so the landing fails whatever this check would have said");
  });

  it("carries room on every member where no node took the pod", async () => {
    cell.answers.push({ setup: null, check: null, error: "no node took the check's pod: 0/1 nodes are available: 1 Insufficient memory." });
    const outcomes = await cellPlace.run(ctx, pair, pair.checks);
    expect(outcomes.map((o) => [o.state, o.room])).toEqual([["error", true], ["error", true]]);
    expect(outcomes[0].output).toContain("[afk] no node in its cell had room for its pod before its deadline");
  });

  it("carries the network's line on the first member alone where setup failed on it twice", async () => {
    const net = { setup: { code: 1, reason: "Error", output: "getaddrinfo ENOTFOUND registry.npmjs.org" }, check: null, error: null };
    cell.answers.push(net, net);
    const outcomes = await cellPlace.run(ctx, pair, pair.checks);
    expect(cell.asked).toHaveLength(2);
    expect(outcomes.map((o) => [o.state, o.network])).toEqual([
      ["failed", "getaddrinfo ENOTFOUND registry.npmjs.org"],
      ["failed", undefined],
    ]);
  });
});

describe("a shared pod's bundle rows (AFK-5293, AFK-10240)", () => {
  it("names the member that skipped one or falls back, its own timeout, and what came back of reports and readings", async () => {
    const seven = parseChecks(`image: node:24
checks:
  types: { run: tsc, pod: quick }
  guards: { run: pnpm guards, pod: quick, timeout: 90 }
  grade: { run: pnpm grade, pod: quick, readings: out/readings.json }
  suite: { run: pnpm test, pod: quick, report: out/report.json }
  score: { run: pnpm score, pod: quick, readings: out/score.json }
  lint: { run: pnpm lint, pod: quick, report: out/lint.json }
  e2e: { run: pnpm e2e, pod: quick }
`);
    cell.answers.push(
      answered("pod output", {
        report: bundle(
          [0, "k9", at(10), at(10), "", null],
          [1, "t", at(10), at(11), "slow\n", null],
          [2, "0", at(11), at(12), "graded\n", null],
          [3, "0", at(12), at(13), "tested\n", null],
          [4, "0", at(13), at(14), "scored\n", "not a carry"],
          [5, "0", at(14), at(15), "linted\n", '{"lint":0}'],
          [6, "s", at(15), at(15), "", null],
        ),
      }),
    );
    const outcomes = await cellPlace.run(ctx, seven, seven.checks);
    expect(outcomes.map((o) => [o.name, o.state])).toEqual([["types", "skipped"], ["guards", "timed_out"], ["grade", "passed"], ["suite", "passed"], ["score", "passed"], ["lint", "passed"], ["e2e", "stopped"]]);
    expect(outcomes[4].readings).toEqual({ missing: "its readings came back in a carry afk can't read" });
    expect(outcomes[5].report).toEqual({ text: '{"lint":0}' });
    expect(outcomes[6].output).toContain("[afk] stopped: a check before it in pod quick didn't pass");
    expect(outcomes[0].output).toContain("[afk] skipped: a check before it didn't pass, before it in pod quick");
    expect(outcomes[1].output).toContain("[afk] timed out after 90s, its own timeout in pod quick");
    expect(outcomes[2].readings).toEqual({ missing: "the check's pod handed back no carry of it (pod quick carried nothing of grade back)" });
    expect(rows.readings.map(([n]) => n)).toEqual(["grade", "score"]);
    expect(outcomes[3].report).toEqual({ missing: "pod quick carried no report at out/report.json back" });
  });
});

describe("a shared pod its cell first had no room for (AFK-4041)", () => {
  it("starts the first member's clock at the ask its cell admitted", async () => {
    cell.answers.push(new Error('pods "afk-check-x" is forbidden: exceeded quota: checks, requested: memory=3Gi'), answered("ok", { report: bundle([0, "0", at(10), at(11), "", null], [1, "0", at(11), at(12), "", null]) }));
    const outcomes = await cellPlace.run(ctx, pair, pair.checks);
    expect(outcomes.map((o) => o.state)).toEqual(["passed", "passed"]);
    expect(cell.asked).toHaveLength(2);
    expect(rows.clock.filter(([n]) => n === "types")).toEqual([["types", expect.stringMatching(/Z$/)]]);
  });
});

describe("a shared pod lost to the line (AFK-4200)", () => {
  it("runs again whole once and keeps that run's ends where the line leaves it be", async () => {
    const said = [`[afk-pod] 0 started ${at(10)}`, "tsc ok", `[afk-pod] 0 ended 0 ${at(11)}`, `[afk-pod] 1 started ${at(11)}`, "guarding"].join("\n");
    cell.answers.push(removed(said), answered("ok", { report: bundle([0, "0", at(20), at(21), "tsc ok\n", null], [1, "0", at(21), at(22), "guarded\n", null]) }));
    const outcomes = await cellPlace.run(ctx, pair, pair.checks);
    expect(outcomes.map((o) => o.state)).toEqual(["passed", "passed"]);
    expect(rows.finished.map((r) => r.state)).toEqual(["interrupted", "interrupted", "passed", "passed"]);
    expect(outcomes[1].output).toContain("[afk] run again: its last run was lost to the line");
  });

  it("keeps a member's own failure and ends only the members it never ended lost, not run again", async () => {
    const trio = parseChecks(`image: node:24
checks:
  types: { run: tsc, pod: quick }
  guards: { run: pnpm guards, pod: quick }
  suite: { run: pnpm test, pod: quick }
`);
    cell.answers.push(removed([`[afk-pod] 0 started ${at(10)}`, "tsc broke", `[afk-pod] 0 ended 1 ${at(11)}`, `[afk-pod] 1 started ${at(11)}`, "guarding"].join("\n")));
    const outcomes = await cellPlace.run(ctx, trio, trio.checks);
    expect(cell.asked).toHaveLength(1);
    expect(outcomes.map((o) => [o.name, o.state])).toEqual([["types", "failed"], ["guards", "interrupted"], ["suite", "interrupted"]]);
    expect(outcomes[0].output).not.toContain("lost to the line");
    for (const o of outcomes.slice(1)) {
      expect(o.output).toMatch(/\[afk\] lost to the line: its pod was removed before it finished \(a node drained, or deleted under it\)$/);
      expect(o.output).not.toContain("so it runs again");
    }
    expect(finished("guards")[0].state).toBe("interrupted");
  });

  it("runs again whole once, and ends the members lost twice where the line ends it again", async () => {
    const said = [`[afk-pod] 0 started ${at(10)}`, "tsc ok", `[afk-pod] 0 ended 0 ${at(11)}`, `[afk-pod] 1 started ${at(11)}`, "guarding"].join("\n");
    cell.answers.push(removed(said), { ...removed(said), podEnd: { reason: "node_lost" } });
    const outcomes = await cellPlace.run(ctx, pair, pair.checks);
    expect(cell.asked).toHaveLength(2);
    expect(rows.n).toBe(4);
    // The first run's rows: lost, the one it ended saying it runs again with its pod.
    expect(finished("types")[0].output).toContain(", so it runs again with pod quick");
    expect(finished("guards")[0].output).not.toContain("so it runs again");
    expect(outcomes.map((o) => o.state)).toEqual(["interrupted", "interrupted"]);
    for (const o of outcomes) {
      expect(o.output).toContain("[afk] run again: its last run was lost to the line, as its pod was removed before it finished");
      expect(o.output).toContain("lost to the line a second time, so the landing fails: first its pod was removed before it finished (a node drained, or deleted under it); then its pod was lost with its node");
      expect(o.lineLost).toBeUndefined();
    }
  });
});
