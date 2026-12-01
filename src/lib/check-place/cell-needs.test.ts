import { describe, expect, it, vi } from "vitest";
import { parseChecks } from "../checks";
import type { CheckArgs } from "../cells/types";
import type { CheckContext } from "./shared";

/**
 * A check that needs others in a cell (AFK-4127): its row is made at once,
 * saying what it waits for, and its clock starts once they pass; where one
 * didn't, it ends `skipped` naming it, and its cell is never asked. What a
 * need keeps goes to its pod as `outputs`, under the run's own group, which
 * the hub has its cell discard as the run ends, whatever the end. The cell
 * and the store are stubbed.
 */

const cell = vi.hoisted(() => ({ asked: [] as CheckArgs[], ends: {} as Record<string, { code: number; outputs?: { sent: boolean; note: string | null } | "none" }>, settled: [] as unknown[] }));
const rows = vi.hoisted(() => ({ n: 0, names: new Map<string, string>(), waiting: [] as [string, string][], clock: [] as string[], finished: new Map<string, { state: string; output: string }>() }));

vi.mock("../store/bound/clients", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../store/bound/clients")>()),
  getClient: async (id: string) => ({ id, name: "Personal", cellId: "cell-1" }),
}));
vi.mock("../store/bound/landings", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../store/bound/landings")>()),
  startCheckRun: async (o: { name: string }) => {
    const id = `run-${++rows.n}-abcdef12345`;
    rows.names.set(id, o.name);
    return { id };
  },
  checkRunOutput: async () => {},
  waitCheckRun: async (id: string, note: string) => void rows.waiting.push([rows.names.get(id)!, note]),
  restartCheckRunClock: async (id: string) => void rows.clock.push(rows.names.get(id)!),
  finishCheckRun: async (id: string, state: string, output: string) => void rows.finished.set(rows.names.get(id)!, { state, output }),
}));
vi.mock("../gateway/token", () => ({ runGateway: (o: { runId: string }) => ({ id: o.runId, token: "afkgw1.t" }) }));
vi.mock("../cells/coordinator", () => ({
  checkInCell: async (_cell: string, args: CheckArgs) => {
    cell.asked.push(args);
    const name = args.outputs?.check ?? "?";
    const end = cell.ends[name] ?? { code: 0 };
    await new Promise((r) => setTimeout(r, 10));
    return {
      setup: null,
      check: { code: end.code, reason: end.code === 0 ? "Completed" : "Error", output: `${name} said ${end.code}` },
      error: null,
      ...(end.outputs === "none" ? {} : { outputs: end.outputs ?? { sent: end.code === 0 && (args.outputs?.keep.length ?? 0) > 0, note: null } }),
    };
  },
  askCell: async (_cell: string, ask: unknown) => {
    cell.settled.push(ask);
    return { published: 0, discarded: 1 };
  },
}));
vi.stubEnv("AFK_CHECK_PROGRESS_MS", "0");

const { cellPlace } = await import("./cell");


const file = parseChecks(`image: node:24
checks:
  build:
    run: pnpm build
    keep: [.next/standalone]
  test:
    run: pnpm test
    needs: [build]
`);

const ctx = {
  product: { id: "p-1", slug: "trip", name: "Trip", clientId: "c-1", repos: [] },
  repo: { name: "trip" },
  clone: "/tmp/clone",
  bare: "/tmp/bare",
  sha: "a".repeat(40),
  mainSha: "b".repeat(40),
  landingId: "land-1",
  sessionId: null,
  trigger: "land",
  shell: {},
} as unknown as CheckContext;

function reset(ends: typeof cell.ends = {}) {
  Object.assign(cell, { asked: [], ends, settled: [] });
  Object.assign(rows, { n: 0, waiting: [], clock: [] });
  rows.names.clear();
  rows.finished.clear();
}

describe("a check that needs others, in a cell (AFK-4127)", () => {
  it("waits for build, saying so on its row, then runs with what build kept, and the run's keeps go as it ends", async () => {
    reset();
    const outcomes = await cellPlace.run(ctx, file, file.checks);
    expect(outcomes.map((o) => [o.name, o.state])).toEqual([
      ["build", "passed"],
      ["test", "passed"],
    ]);
    expect(rows.waiting).toEqual([["test", "[afk] waiting for build"]]);
    expect(rows.clock).toEqual(["test"]);
    // test was asked only once build had ended.
    expect(cell.asked.map((a) => a.outputs?.check)).toEqual(["build", "test"]);
    const build = cell.asked[0].outputs!;
    const test = cell.asked[1].outputs!;
    expect(build).toMatchObject({ product: "trip", repo: "trip", check: "build", keep: [".next/standalone"], needs: [] });
    expect(test).toMatchObject({ check: "test", keep: [], needs: [{ check: "build", paths: [".next/standalone"] }] });
    expect(test.group).toBe(build.group);
    // What build kept is discarded with its run, never published.
    expect(cell.settled).toEqual([{ action: "check-keep", args: { clientId: "c-1", landing: build.group, publish: false } }]);
  });

  it("gives each run of the checks a group of its own, so one run never reads another's", async () => {
    reset();
    await cellPlace.run(ctx, file, file.checks);
    const first = cell.asked[0].outputs!.group;
    reset();
    await cellPlace.run(ctx, file, file.checks);
    expect(cell.asked[0].outputs!.group).not.toBe(first);
  });

  it("skips test where build failed, naming it, and never asks its cell", async () => {
    reset({ build: { code: 1 } });
    const outcomes = await cellPlace.run(ctx, file, file.checks);
    expect(outcomes.find((o) => o.name === "test")).toMatchObject({ state: "skipped", output: "[afk] skipped: build failed" });
    expect(rows.finished.get("test")).toEqual({ state: "skipped", output: "[afk] skipped: build failed" });
    expect(cell.asked.some((a) => a.outputs?.check === "test")).toBe(false);
    // build's group is settled as its run ends, whether or not it sent anything (AFK-4586).
    expect(cell.settled).toEqual([{ action: "check-keep", args: { clientId: "c-1", landing: cell.asked[0].outputs!.group, publish: false } }]);
  });

  it("fails build where it passed but what it keeps never reached its agent, so test is skipped", async () => {
    reset({ build: { code: 0, outputs: { sent: false, note: "the check made none of the paths its keep: names, so nothing is sent" } } });
    const outcomes = await cellPlace.run(ctx, file, file.checks);
    expect(outcomes[0].state).toBe("error");
    expect(outcomes[0].output).toContain("[afk] the check passed, but what it keeps (.next/standalone) never reached its cell's agent: the check made none of the paths");
    expect(outcomes[1]).toMatchObject({ state: "skipped", output: "[afk] skipped: build could not run" });
  });

  it("fails build on an agent from before, which keeps nothing for test", async () => {
    reset({ build: { code: 0, outputs: "none" } });
    const outcomes = await cellPlace.run(ctx, file, file.checks);
    expect(outcomes[0].output).toContain("its cell's agent is older than the afk-cell that keeps a check's paths");
    expect(outcomes[1].state).toBe("skipped");
  });
});
