import { describe, expect, it, vi } from "vitest";
import { parseChecks } from "../checks";
import type { CheckClamp, CheckPodPrep, CheckPodRoom } from "../cells/types";

const GiB = 1024 ** 3;
import type { CheckContext } from "./shared";

/**
 * A check whose pod's memory request its cell clamped at what a node can give
 * it (AFK-10860): its output opens with the line saying so, so an
 * out-of-memory end after it isn't read as flaky. The cell and the store are
 * stubbed.
 */

interface Asked {
  pod: (room: CheckPodRoom, prep?: CheckPodPrep) => void;
  out: (output: string) => void;
  end: () => void;
}
const cell = vi.hoisted(() => ({ asked: [] as Asked[], written: [] as string[], clamped: null as CheckClamp | null }));

vi.mock("../store/bound/cells", async (orig) => ({
  ...(await orig<typeof import("../store/bound/cells")>()),
  getCell: async () => null,
}));
vi.mock("../store/bound/clients", async (orig) => ({
  ...(await orig<typeof import("../store/bound/clients")>()),
  getClient: async (id: string) => ({ id, name: "Personal", cellId: "cell-1" }),
}));
vi.mock("../store/bound/landings", async (orig) => ({
  ...(await orig<typeof import("../store/bound/landings")>()),
  startCheckRun: async () => ({ id: "run-1" }),
  checkRunOutput: async (_id: string, output: string) => void cell.written.push(output),
  restartCheckRunClock: async () => {},
  waitCheckRunForRoom: async () => {},
  finishCheckRun: async () => {},
}));
vi.mock("../gateway/token", () => ({ runGateway: (o: { runId: string }) => ({ id: o.runId, token: "afkgw1.t" }) }));
vi.mock("../cells/coordinator", () => ({
  checkInCell: (...[, , , onOutput, onPod]: [string, unknown, number, ((output: string) => void)?, ((room: CheckPodRoom, prep?: CheckPodPrep) => void)?]) =>
    new Promise((resolve) => {
      cell.asked.push({
        pod: (room, prep) => onPod?.(room, prep),
        out: (output) => onOutput?.(output),
        end: () => resolve({ setup: null, check: { code: 0, reason: "Completed", output: "passed" }, error: null, ...(cell.clamped ? { clamped: cell.clamped } : {}) }),
      });
    }),
  askCell: async () => ({ told: true, removed: true }),
}));
vi.stubEnv("AFK_CHECK_PROGRESS_MS", "0");
vi.stubEnv("AFK_CELL_RUNNER_IMAGE", "afk/runner:abc123");

const { cellPlace } = await import("./cell");

const file = parseChecks("checks:\n  suite:\n    image: node:22\n    run: pnpm test\n    timeout: 60\n");
const ctx = {
  product: { id: "p-1", slug: "trip", name: "Trip", clientId: "c-1", repos: [] },
  repo: { name: "trip" },
  clone: "/tmp/clone",
  bare: "/tmp/bare",
  sha: "a".repeat(40),
  mainSha: "b".repeat(40),
  landingId: "L",
  sessionId: null,
  trigger: "land",
  shell: {},
} as unknown as CheckContext;

describe("a check its cell clamped (AFK-10860)", () => {
  it("opens its output with the size it declares and the size its pod asks", async () => {
    cell.asked.length = 0;
    cell.clamped = { declaredBytes: 8 * GiB, askedBytes: 5.5 * GiB };
    const ran = cellPlace.run(ctx, file, file.checks);
    await vi.waitFor(() => expect(cell.asked).toHaveLength(1));
    cell.asked[0].out("[afk] setup:\ninstalling");
    cell.asked[0].end();
    const [outcome] = await ran;
    expect(outcome.state).toBe("passed");
    expect(outcome.output.split("\n")[0]).toBe("[afk] its pod asks 5.5 GiB of memory, the most a node of its cell can give it, though its containers declare 8.0 GiB; their limits stay as declared, so it may run short where the node is busy");
  });

  it("says its CPU where its cell clamped that, alone or beside its memory (AFK-13231)", async () => {
    const first = async (clamped: CheckClamp) => {
      cell.asked.length = 0;
      cell.clamped = clamped;
      const ran = cellPlace.run(ctx, file, file.checks);
      await vi.waitFor(() => expect(cell.asked).toHaveLength(1));
      cell.asked[0].end();
      const [outcome] = await ran;
      return outcome.output.split("\n")[0];
    };
    expect(await first({ declaredMillis: 4550, askedMillis: 3608 })).toBe(
      "[afk] its pod asks 3.61 CPU, the most a node of its cell can give it, though its containers declare 4.55 CPU; their limits stay as declared, so it may run slower where the node is busy",
    );
    expect(await first({ declaredBytes: 8 * GiB, askedBytes: 5.5 * GiB, declaredMillis: 4550, askedMillis: 3608 })).toBe(
      "[afk] its pod asks 5.5 GiB of memory and 3.61 CPU, the most a node of its cell can give it, though its containers declare 8.0 GiB and 4.55 CPU; their limits stay as declared, so it may run short where the node is busy",
    );
  });

  it("says nothing of it where its cell clamped nothing", async () => {
    cell.asked.length = 0;
    cell.clamped = null;
    const ran = cellPlace.run(ctx, file, file.checks);
    await vi.waitFor(() => expect(cell.asked).toHaveLength(1));
    cell.asked[0].end();
    const [outcome] = await ran;
    expect(outcome.output).not.toContain("its pod asks");
  });
});
