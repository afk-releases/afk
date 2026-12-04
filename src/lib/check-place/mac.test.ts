import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Check } from "../checks";
import { parseChecks } from "../checks";
import type { MacJob } from "../mac-service/types";
import type { CheckContext } from "./shared";

/**
 * A Mac check from the lander's side (AFK-1858): what a journey check asks
 * the Mac service for, and how its report comes back. The Mac service and
 * git are stubbed; mac-agent/pipeline.test.ts holds the agent's side.
 */

const submitted: { kind: string; request: Record<string, unknown>; opts?: Record<string, unknown> }[] = [];
let ended: Partial<MacJob> = {};
const fetched: string[] = [];
let reportBytes: string | null = '{"suites":[]}';
// What a hold comes back with: the job, null at its timeout, or never, until the landing stops it.
let hold: "job" | "timeout" | "never" = "job";
let stored: Partial<MacJob> | null = null;
// What the wait for a Mac to take the job comes back with (AFK-8842): as `hold` says, or the job as `taken` has it.
let taken: Partial<MacJob> | null = null;
const holds: { taken: number[]; ran: number[] } = { taken: [], ran: [] };
const stops: string[] = [];
const heldJob = () => ({ id: "job-1", kind: "test", log: "▸ journeys on iPhone 17", error: null, ...ended });

vi.mock("../mac-service/session-jobs", () => ({
  submitBuild: async (kind: string, _session: string, _product: string, request: Record<string, unknown>, opts?: Record<string, unknown>) => {
    submitted.push({ kind, request, ...(opts && Object.keys(opts).length ? { opts } : {}) });
    return { id: "job-1", kind: "test", state: "queued", result: null, log: null, error: null };
  },
  holdJobTaken: async (_id: string, ms: number) => {
    holds.taken.push(ms);
    return taken ? { id: "job-1", kind: "test", log: null, error: null, ...taken } : hold === "never" ? await new Promise(() => {}) : hold === "timeout" ? null : heldJob();
  },
  holdJob: async (_id: string, ms: number) => {
    holds.ran.push(ms);
    return hold === "never" ? await new Promise(() => {}) : hold === "timeout" ? null : heldJob();
  },
  stopJob: async (id: string) => void stops.push(id),
}));
vi.mock("../mac-service/files", () => ({
  fetchJobFile: async (job: MacJob, what: string) => {
    fetched.push(`${job.id} ${what}`);
    if (reportBytes === null) throw new Error("the Mac is gone");
    const bytes = new TextEncoder().encode(reportBytes);
    return { name: "r", contentType: "application/octet-stream", body: new Blob([bytes]).stream() };
  },
}));
vi.mock("../store/bound/macs", () => ({ getMacJob: async () => stored }));
vi.mock("../run-command", () => ({ git: async () => "", run: async () => "" }));

const { runMacCheck, jobReport } = await import("./mac");

const root = mkdtempSync(path.join(tmpdir(), "afk-mac-check-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const JOURNEYS = parseChecks(`checks:
  sim:
    where: mac
    mac: { kind: journey, scheme: App, project: ios/App.xcodeproj, device: iPhone 17, steps: [make] }
    run: node e2e/journeys.mjs
    report: e2e/report.json
    env: { API: "http://127.0.0.1:9" }
`).checks[0];

const ctx = (trigger: "land" | "schedule" = "land"): CheckContext =>
  ({
    product: { id: "p1", slug: "acme", name: "Acme", repos: [] },
    repo: { name: "app" },
    clone: "/c",
    bare: "/b",
    sha: "c0ffee00c0ffee00",
    mainSha: "m",
    landingId: trigger === "land" ? "landing-1" : null,
    sessionId: null,
    trigger,
    shell: {},
  }) as unknown as CheckContext;

beforeEach(() => {
  hold = "job";
  stored = null;
  taken = null;
  holds.taken.length = 0;
  holds.ran.length = 0;
  stops.length = 0;
  submitted.length = 0;
  fetched.length = 0;
  reportBytes = '{"suites":[]}';
});

describe("a journey check on the Mac service (AFK-1858)", () => {
  it("asks for a test job that runs the product's command against the simulator, with its env and report", async () => {
    ended = { state: "done", result: { report: true } };
    const out = await runMacCheck(ctx(), JOURNEYS, null);
    expect(submitted).toEqual([
      {
        kind: "test",
        request: expect.objectContaining({
          repo: "app",
          ref: "landing/landing-1",
          steps: ["make"],
          scheme: "App",
          project: "ios/App.xcodeproj",
          env: { API: "http://127.0.0.1:9" },
          journey: { run: "node e2e/journeys.mjs", device: "iPhone 17", appium: false, report: "e2e/report.json" },
        }),
        opts: { changedPaths: [] },
      },
    ]);
    expect(out).toMatchObject({ name: "sim", state: "passed", report: { text: '{"suites":[]}' } });
    expect(fetched).toEqual(["job-1 report"]);
  });

  it("reads a failed run's report too, since it names the journey that failed", async () => {
    ended = { state: "failed", result: { report: true }, error: "journeys on iPhone 17 exited 1" };
    const out = await runMacCheck(ctx(), JOURNEYS, null);
    expect(out).toMatchObject({ state: "failed", report: { text: '{"suites":[]}' } });
  });

  it("says why there is no report, in fixed words, where the run kept none or the Mac can't send it", async () => {
    ended = { state: "failed", result: {} };
    expect((await runMacCheck(ctx(), JOURNEYS, null)).report).toEqual({ missing: "the check wrote no report at e2e/report.json" });
    expect(fetched).toEqual([]);
    reportBytes = null;
    expect(await jobReport({ id: "job-1", result: { report: true } } as unknown as MacJob, "e2e/report.json")).toEqual({ missing: "its report at e2e/report.json couldn't be fetched from the Mac" });
  });

  it("asks for no report where no landing reads one", async () => {
    ended = { state: "done", result: {} };
    const out = await runMacCheck(ctx("schedule"), JOURNEYS, null);
    expect((submitted[0].request.journey as Record<string, unknown>).report).toBeUndefined();
    expect(out.report).toBeUndefined();
  });

  const record = { test: { file: "e2e/till.spec.ts", name: "a price reaches the till" }, browser: null, simulator: "Till · iPhone 17" };

  it("asks a recording's job to record and compose (AFK-1864, AFK-3651), on a ref of its own, and fetches only what it composed, passed or failed", async () => {
    ended = { state: "failed", result: { composed: true }, error: "journeys on iPhone 17 exited 1" };
    const out = await runMacCheck(ctx("schedule"), JOURNEYS, null, undefined, { record: { into: path.join(root, "never"), spec: record } });
    expect(submitted[0]).toMatchObject({ request: { ref: expect.stringMatching(/^landing\/record-c0ffee00c0ff-[0-9a-f]{8}$/) }, opts: { record } });
    expect(fetched).toEqual(["job-1 composed"]);
    // The stubbed Mac sends no bundle, so nothing came back, in fixed words.
    expect(out.output).toContain("[afk] its recording");
    expect(out.recording).toBeNull();
  });

  it("says a Mac whose agent kept the raw recording is older than the one that composes in the job", async () => {
    ended = { state: "done", result: { record: true } };
    const out = await runMacCheck(ctx("schedule"), JOURNEYS, null, undefined, { record: { into: path.join(root, "old"), spec: record } });
    expect(fetched).toEqual([]);
    expect(out.output).toContain("[afk] its Mac's agent is older than the one that composes a recording in its job (AFK-3651)");
  });

  it("records nothing for a Mac check that isn't a journey", async () => {
    ended = { state: "done", result: {} };
    const test = parseChecks("checks:\n  t: { where: mac, mac: { scheme: App } }\n").checks[0] as Check;
    const out = await runMacCheck(ctx("schedule"), test, null, undefined, { record: { into: path.join(root, "x"), spec: record } });
    expect(submitted[0].opts).toEqual({ changedPaths: [] });
    expect(fetched).toEqual([]);
    expect(out).not.toHaveProperty("recording");
  });

  it("leaves a test check as it was: xcodebuild's tests, with no journey", async () => {
    ended = { state: "done", result: {} };
    const test = parseChecks("checks:\n  t: { where: mac, mac: { scheme: App }, env: { A: b } }\n").checks[0] as Check;
    await runMacCheck(ctx(), test, null);
    expect(submitted[0]).toMatchObject({ kind: "test", request: { scheme: "App", env: { A: "b" } } });
    expect(submitted[0].request).not.toHaveProperty("journey");
  });
});

describe("a Mac check's wait for a Mac, on its run (AFK-2484)", () => {
  const T = { createdAt: "2026-11-20T10:00:00.000Z", startedAt: "2026-11-20T10:03:00.000Z" };
  const TEST = parseChecks("checks:\n  t: { where: mac, mac: { scheme: App } }\n").checks[0] as Check;
  const clocked = () => {
    const told: string[] = [];
    return { told, clock: { wait: async (since: string) => void told.push(`room since ${since}`), admitted: async (at: string) => void told.push(`runs from ${at}`) } };
  };

  it("writes the job's wait in the line as the run's wait for room, and starts its run where a Mac took it", async () => {
    ended = { state: "done", result: {}, ...T };
    const { told, clock } = clocked();
    expect((await runMacCheck(ctx(), TEST, null, undefined, { clock })).state).toBe("passed");
    expect(told).toEqual(["room since 2026-11-20T10:00:00.000Z", "runs from 2026-11-20T10:03:00.000Z"]);
  });

  it("leaves a run whose job no Mac took within its bound still waiting, as a wait for room (AFK-8842)", async () => {
    taken = { state: "queued", createdAt: T.createdAt, startedAt: null };
    const { told, clock } = clocked();
    expect(await runMacCheck(ctx(), TEST, null, undefined, { clock })).toMatchObject({ state: "error", room: true });
    expect(told).toEqual(["room since 2026-11-20T10:00:00.000Z"]);
  });

  it("starts a run stopped on the Mac where the Mac took it, and leaves one stopped in the line waiting", async () => {
    hold = "never";
    for (const [startedAt, want] of [[T.startedAt, ["room since 2026-11-20T10:00:00.000Z", "runs from 2026-11-20T10:03:00.000Z"]], [null, ["room since 2026-11-20T10:00:00.000Z"]]] as const) {
      stored = { id: "job-1", state: "running", createdAt: T.createdAt, startedAt };
      const { told, clock } = clocked();
      const stop = new AbortController();
      const out = runMacCheck(ctx(), TEST, null, stop.signal, { clock });
      setTimeout(() => stop.abort("another check failed first"), 20);
      expect((await out).state).toBe("stopped");
      expect(told).toEqual(want);
    }
  });

  it("lets a clock write that fails go, so a check that passed still passes", async () => {
    ended = { state: "done", result: {}, ...T };
    const clock = { wait: async () => Promise.reject(new Error("store down")), admitted: async () => Promise.reject(new Error("store down")) };
    expect((await runMacCheck(ctx(), TEST, null, undefined, { clock })).state).toBe("passed");
  });

  it("writes nothing without a clock, as for a run with no row", async () => {
    ended = { state: "done", result: {}, ...T };
    expect((await runMacCheck(ctx(), TEST, null)).state).toBe("passed");
  });
});

describe("a Mac check's timeout, and its job's end (AFK-8842)", () => {
  const TEST = parseChecks("checks:\n  t: { where: mac, timeout: 10m, mac: { scheme: App } }\n").checks[0] as Check;

  it("waits in the line up to its own bound, then counts the check's timeout from when a Mac took the job", async () => {
    taken = { state: "running", startedAt: new Date(Date.now() - 60_000).toISOString() };
    ended = { state: "done", result: {} };
    expect((await runMacCheck(ctx(), TEST, null)).state).toBe("passed");
    expect(holds.taken).toEqual([10 * 60_000 + 30 * 60_000]);
    expect(holds.ran).toHaveLength(1);
    expect(holds.ran[0]).toBeGreaterThan(9 * 60_000 - 2_000);
    expect(holds.ran[0]).toBeLessThanOrEqual(9 * 60_000);
    expect(stops).toEqual([]);
  });

  it("ends a job still in the line at its bound as a wait for room, never timed_out, and stops it", async () => {
    taken = { state: "queued", startedAt: null };
    const out = await runMacCheck(ctx(), TEST, null);
    expect(out).toEqual({ name: "t", state: "error", room: true, output: "[afk] no Mac took t's job within 40 minutes, so it never ran." });
    expect(holds.ran).toEqual([]);
    expect(stops).toEqual(["job-1"]);
  });

  it("stops a job still running on its Mac at the check's timeout", async () => {
    taken = { state: "running", startedAt: new Date().toISOString() };
    ended = { state: "running", result: null };
    const out = await runMacCheck(ctx(), TEST, null);
    expect(out.state).toBe("timed_out");
    expect(out.output).toContain("[afk] the Mac job was still running 600s after a Mac took it");
    expect(stops).toEqual(["job-1"]);
  });

  it("stops a job the landing stopped, once", async () => {
    hold = "never";
    const stop = new AbortController();
    const out = runMacCheck(ctx(), TEST, null, stop.signal);
    setTimeout(() => stop.abort("another check failed first"), 20);
    expect((await out).state).toBe("stopped");
    expect(stops).toEqual(["job-1"]);
  });

  it("reads a job its Mac was lost under, or one cancelled, as lost to the line, not the change's failure", async () => {
    for (const error of ["the Mac went offline", "the Mac was forgotten from the pool", "the Mac's agent restarted"]) {
      ended = { state: "failed", result: {}, error };
      const out = await runMacCheck(ctx(), TEST, null);
      expect(out.state).toBe("error");
      expect(out.output).toContain(`[afk] the Mac job ended as ${error}, so the run judged nothing`);
    }
    ended = { state: "cancelled", result: null, error: "no Mac left in the pool can take it" };
    const out = await runMacCheck(ctx(), TEST, null);
    expect(out.state).toBe("error");
    expect(out.output).toContain("[afk] the Mac job was cancelled before it ended: no Mac left in the pool can take it");
    expect(stops).toEqual([]);
  });

  it("leaves a job that ended as it ended", async () => {
    ended = { state: "failed", result: {}, error: "xcodebuild exited 65" };
    expect((await runMacCheck(ctx(), TEST, null)).state).toBe("failed");
    expect(stops).toEqual([]);
  });
});

describe("a Mac check's changed paths (AFK-3257)", () => {
  it("hands the job its landing's paths, an empty list with no landing behind the run, and none where a path holds a line break", async () => {
    ended = { state: "done", result: { report: true } };
    await runMacCheck({ ...ctx(), changed: ["old.txt", "new.txt"] }, JOURNEYS, null);
    expect(submitted.at(-1)!.opts?.changedPaths).toEqual(["old.txt", "new.txt"]);
    await runMacCheck(ctx("schedule"), JOURNEYS, null);
    expect(submitted.at(-1)!.opts?.changedPaths).toEqual([]);
    await runMacCheck(ctx("schedule"), JOURNEYS, null, undefined, { record: { into: path.join(root, "chg"), spec: { test: { file: "e2e/a.spec.ts", name: "a" }, browser: null, simulator: null } } });
    expect(submitted.at(-1)!.opts?.changedPaths).toEqual([]);
    const odd = await runMacCheck({ ...ctx(), changed: ["two\nlines.txt"] }, JOURNEYS, null);
    expect(submitted.at(-1)!.opts?.changedPaths).toBeUndefined();
    expect(submitted.at(-1)!.request).not.toHaveProperty("changedPaths");
    expect(odd.output).toContain("[afk] this landing changes a path holding a line break");
  });
});
