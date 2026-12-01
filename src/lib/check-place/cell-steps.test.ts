import { describe, expect, it, vi } from "vitest";
import { parseChecks } from "../checks";
import type { CheckContext } from "./shared";

/**
 * A landing's check in a cell keeps its pod's times on its run (AFK-4131):
 * what the cell's agent sent, and the run's time before its command, the
 * check container's start less the pod's creation. A result with no times,
 * from an agent from before, writes none, so the run's time is unknown,
 * never zero. The cell and the store are stubbed.
 */

const cell = vi.hoisted(() => ({ times: undefined as unknown }));
const rows = vi.hoisted(() => ({ steps: [] as { id: string; steps: unknown; beforeMs: number | null }[] }));

vi.mock("../store/bound/clients", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../store/bound/clients")>()),
  getClient: async (id: string) => ({ id, name: "Personal", cellId: "cell-1" }),
}));
vi.mock("../store/bound/landings", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../store/bound/landings")>()),
  startCheckRun: async () => ({ id: "RUN1" }),
  checkRunOutput: async () => {},
  restartCheckRunClock: async () => {},
  finishCheckRun: async () => {},
  recordCheckRunSteps: async (id: string, steps: unknown, beforeMs: number | null) => void rows.steps.push({ id, steps, beforeMs }),
}));
vi.mock("../gateway/token", () => ({ runGateway: (o: { runId: string }) => ({ id: o.runId, token: "afkgw1.t" }) }));
vi.mock("../cells/coordinator", () => ({
  checkInCell: async () => ({ setup: null, check: { code: 0, reason: "Completed", output: "12 passed" }, error: null, ...(cell.times ? { times: cell.times } : {}) }),
  askCell: async () => ({}),
}));
vi.stubEnv("AFK_CELL_RUNNER_IMAGE", "afk/runner:abc123");

const { cellPlace } = await import("./cell");

const file = parseChecks(`checks:
  suite:
    image: node:22
    run: pnpm test
    timeout: 60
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

describe("a check's pod times on its run (AFK-4131)", () => {
  it("records the steps the agent sent and the time before the command", async () => {
    rows.steps.length = 0;
    cell.times = {
      podAt: "2026-11-01T10:00:00Z",
      steps: [
        { name: "tree", startedAt: "2026-11-01T10:00:20Z", endedAt: "2026-11-01T10:00:24Z" },
        { name: "setup", startedAt: "2026-11-01T10:00:25Z", endedAt: "2026-11-01T10:01:05Z" },
        { name: "check", startedAt: "2026-11-01T10:01:07Z", endedAt: "2026-11-01T10:12:00Z" },
      ],
    };
    const before = new Date().toISOString();
    const [outcome] = await cellPlace.run(ctx, file, file.checks);
    expect(outcome).toMatchObject({ name: "suite", state: "passed" });
    // With when it asked its cell for the pod beside them (AFK-5295).
    const { askedAt, ...sent } = rows.steps[0].steps as { askedAt: string };
    expect(rows.steps).toEqual([{ id: "RUN1", steps: expect.anything(), beforeMs: 67_000 }]);
    expect(sent).toEqual(cell.times);
    expect(askedAt >= before && askedAt <= new Date().toISOString()).toBe(true);
  });

  it("keeps when the agent took the ask as it sent it (AFK-5295)", async () => {
    rows.steps.length = 0;
    cell.times = { podAt: "2026-11-01T10:00:09Z", takenAt: "2026-11-01T10:00:01Z", steps: [{ name: "check", startedAt: "2026-11-01T10:00:30Z", endedAt: null }] };
    await cellPlace.run(ctx, file, file.checks);
    expect(rows.steps[0].steps).toMatchObject({ podAt: "2026-11-01T10:00:09Z", takenAt: "2026-11-01T10:00:01Z", askedAt: expect.any(String) });
  });

  it("records nothing from an agent that sends no times, so the run's time is unknown", async () => {
    rows.steps.length = 0;
    cell.times = undefined;
    const [outcome] = await cellPlace.run(ctx, file, file.checks);
    expect(outcome).toMatchObject({ name: "suite", state: "passed" });
    expect(rows.steps).toEqual([]);
  });
});
