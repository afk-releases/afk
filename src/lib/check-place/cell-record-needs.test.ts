import { describe, expect, it, vi } from "vitest";
import { parseChecks, type Check } from "../checks";
import type { CheckArgs } from "../cells/types";
import { podReplayCheck } from "../journey-replay";
import { slowCheck, terminalCheck } from "../journey-kit";
import { stillCheck } from "../still-take";
import type { JourneyCopy, JourneyDeclaration } from "../journeys-spec";
import type { CheckContext, RecordMounts } from "./shared";

/**
 * A journey's replay, its recording and a still of a check that needs
 * others (AFK-4419): each goes through the place's `record`, which runs the
 * check's needs first, and theirs, as a landing runs a need but with no row,
 * and hands what they keep to the record pod as `outputs`, under a group of
 * the run's own that its cell discards as the run ends. Where a need doesn't
 * pass, the run ends `skipped`, naming it and quoting its output, and the
 * record pod is never asked for. The cell and the store are stubbed.
 */

const cell = vi.hoisted(() => ({ asked: [] as CheckArgs[], ends: {} as Record<string, { code: number }>, settled: [] as unknown[] }));
/** Which check a pod runs, by its command: a record run's command is its check's, changed. */
const nameOf = vi.hoisted(() => (a: { run: string }) => ["pool", "build", "lint", "e2e"].find((n) => a.run.includes(`pnpm ${n}`)) ?? "?");
const rows = vi.hoisted(() => ({ started: [] as string[], steps: [] as string[] }));

vi.mock("../store/bound/clients", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../store/bound/clients")>()),
  getClient: async (id: string) => ({ id, name: "Personal", cellId: "cell-1" }),
}));
vi.mock("../store/bound/landings", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../store/bound/landings")>()),
  startCheckRun: async (o: { name: string }) => {
    rows.started.push(o.name);
    return { id: `run-${rows.started.length}-abcdef12345` };
  },
  checkRunOutput: async () => {},
  waitCheckRun: async () => {},
  restartCheckRunClock: async () => {},
  finishCheckRun: async () => {},
  recordCheckRunSteps: async (id: string) => void rows.steps.push(id),
}));
vi.mock("../gateway/token", () => ({ runGateway: (o: { runId: string }) => ({ id: o.runId, token: "afkgw1.t" }) }));
vi.mock("../cells/coordinator", () => ({
  checkInCell: async (_cell: string, args: CheckArgs) => {
    cell.asked.push(args);
    const name = nameOf(args);
    const end = cell.ends[name] ?? { code: 0 };
    await new Promise((r) => setTimeout(r, 10));
    return {
      setup: null,
      check: { code: end.code, reason: end.code === 0 ? "Completed" : "Error", output: `${name} said ${end.code}` },
      error: null,
      outputs: { sent: end.code === 0 && (args.outputs?.keep.length ?? 0) > 0, note: null },
    };
  },
  askCell: async (_cell: string, ask: unknown) => {
    cell.settled.push(ask);
    return { published: 0, discarded: 1 };
  },
}));
vi.stubEnv("AFK_CHECK_PROGRESS_MS", "0");
vi.stubEnv("AFK_CELL_RUNNER_IMAGE", "afk-runner:test");
vi.stubEnv("AFK_CELL_TOOLCHAIN", "{}");

const { cellPlace } = await import("./cell");

// build needs pool, which comes after it in the file; e2e needs build; lint is nobody's need.
const file = parseChecks(`image: node:24
checks:
  build:
    run: pnpm build
    needs: [pool]
    keep: [.next/standalone]
  pool:
    run: pnpm pool
    keep: [.pglite]
  lint:
    run: pnpm lint
  e2e:
    run: pnpm e2e
    needs: [build]
`);
const e2e = file.checks.find((c) => c.name === "e2e")!;

const ctx = {
  product: { id: "p-1", slug: "trip", name: "Trip", clientId: "c-1", repos: [] },
  repo: { name: "trip" },
  clone: "/tmp/clone",
  bare: "/tmp/bare",
  sha: "a".repeat(40),
  mainSha: "a".repeat(40),
  landingId: null,
  sessionId: null,
  trigger: "schedule",
  shell: {},
} as unknown as CheckContext;

const test = { file: "e2e/trip.spec.ts", name: "books a trip" };
const decl = { fast: "e2e", slow: "pnpm e2e:slow", test } as unknown as JourneyDeclaration;
const copy = { run: "pnpm start", health: "/health", memoryBytes: null, cpuMillis: null } as unknown as JourneyCopy;

/** The three record runs, each as its caller hands it to the place. */
const runs: { name: string; check: Check; mounts: RecordMounts }[] = [
  { name: "a journey's replay", check: podReplayCheck(e2e, copy, "http://copy:3000", decl), mounts: { kit: null, out: "/tmp/out", test } },
  { name: "a journey's recording", check: slowCheck(e2e, decl), mounts: { kit: "/tmp/kit", out: "/tmp/out", test } },
  { name: "a still", check: stillCheck(e2e, test), mounts: { kit: null, out: "/tmp/out", test, attachment: "booked" } },
];

function reset(ends: typeof cell.ends = {}) {
  Object.assign(cell, { asked: [], ends, settled: [] });
  Object.assign(rows, { started: [], steps: [] });
}

describe.each(runs)("$name of a check that needs others, in a cell (AFK-4419)", ({ check, mounts }) => {
  it("keeps its check's needs as its caller hands it over", () => {
    expect(check.needs).toEqual(["build"]);
  });

  it("runs its needs first, and theirs, then its own pod with what they kept, and no row for any", async () => {
    reset();
    const outcome = await cellPlace.record(ctx, file, check, mounts);
    // pool before build, which needs it; lint, which nothing needs, never.
    expect(cell.asked.map((a) => nameOf(a))).toEqual(["pool", "build", "e2e"]);
    const [pool, build, own] = cell.asked.map((a) => a.outputs!);
    expect(build).toMatchObject({ check: "build", keep: [".next/standalone"], needs: [{ check: "pool", paths: [".pglite"] }] });
    expect(own).toMatchObject({ check: "e2e", keep: [], needs: [{ check: "build", paths: [".next/standalone"] }] });
    expect(new Set([pool.group, build.group, own.group]).size).toBe(1);
    // Its own result alone comes back, never its needs' passes.
    expect(outcome.output).not.toContain("pool said");
    expect(outcome.output).not.toContain("build said");
    expect(outcome.output).toContain("e2e said 0");
    // No check_runs row is made or written for a need or the record run.
    expect(rows).toEqual({ started: [], steps: [] });
    // What the needs kept is discarded with the run, never published.
    expect(cell.settled).toEqual([{ action: "check-keep", args: { clientId: "c-1", landing: pool.group, publish: false } }]);
  });

  it("ends skipped where a need failed, naming it and quoting its output, and never asks for its own pod", async () => {
    reset({ build: { code: 1 } });
    const outcome = await cellPlace.record(ctx, file, check, mounts);
    expect(outcome.state).toBe("skipped");
    expect(outcome.output.split("\n")[0]).toBe("[afk] skipped: build failed");
    expect(outcome.output).toContain("build said 1");
    expect(mounts.attachment ? outcome.still : outcome.result).toBeNull();
    expect(cell.asked.map((a) => nameOf(a))).toEqual(["pool", "build"]);
  });

  it("names a need of a need that failed, and runs nothing after it", async () => {
    reset({ pool: { code: 1 } });
    const outcome = await cellPlace.record(ctx, file, check, mounts);
    expect(outcome.state).toBe("skipped");
    expect(outcome.output.split("\n")[0]).toBe("[afk] skipped: pool failed");
    expect(cell.asked.map((a) => nameOf(a))).toEqual(["pool"]);
  });
});

describe("a record run's needs (AFK-4419)", () => {
  it("runs a need as a landing's run of it does, so what changes there (reuse by key, AFK-4128) changes here", async () => {
    const pool = file.checks.find((c) => c.name === "pool")!;
    const build = file.checks.find((c) => c.name === "build")!;
    reset();
    await cellPlace.run(ctx, file, [pool, build]);
    const ran = cell.asked.find((a) => nameOf(a) === "build")!;
    reset();
    await cellPlace.record(ctx, file, e2e, runs[0].mounts);
    const needed = cell.asked.find((a) => nameOf(a) === "build")!;
    // Only what names the run differs: its id, its pod, its gateway, its tree's and its changed paths' offers (AFK-3257), and its group.
    const same = (a: CheckArgs) => ({ ...a, runId: null, name: null, gateway: null, tree: null, changed: null, outputs: { ...a.outputs, group: null } });
    expect(same(needed)).toEqual(same(ran));
  });

  it("runs a check that needs nothing as before, with no outputs", async () => {
    reset();
    await cellPlace.record(ctx, file, file.checks.find((c) => c.name === "lint")!, runs[0].mounts);
    expect(cell.asked.map((a) => [nameOf(a), a.outputs])).toEqual([["lint", undefined]]);
    expect(cell.settled).toEqual([]);
  });

  it("keeps a terminal journey's needs too", () => {
    expect(terminalCheck(e2e, decl).needs).toEqual(["build"]);
  });
});
