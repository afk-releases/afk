import { describe, expect, it, vi } from "vitest";
import { parseChecks } from "../checks";
import type { CheckArgs, CheckPodRoom } from "../cells/types";
import type { CheckContext } from "./shared";

/**
 * A landing's check stopped while its pod waited (AFK-14879): another check
 * of its landing fails, and its run ends `stopped`. Its cell's word of the
 * pod while the run lasts counts a check wait and a pod wait in the cell, as
 * AFK-4037 and AFK-14833 made it; a word that comes once the run has ended,
 * of a pod its stop may have left running, counts nothing, so no new Do is
 * held behind it. The cell and the store are stubbed.
 */

const cell = vi.hoisted(() => ({ onPod: new Map<string, (room: CheckPodRoom) => void>(), fail: null as null | (() => void) }));

vi.mock("../store/bound/clients", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../store/bound/clients")>()),
  getClient: async (id: string) => ({ id, name: "Personal", cellId: "cell-1" }),
}));
vi.mock("../store/bound/landings", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../store/bound/landings")>()),
  startCheckRun: async (o: { name: string }) => ({ id: `run-${o.name}-abcdef12345` }),
  checkRunOutput: async () => {},
  restartCheckRunClock: async () => {},
  waitCheckRunForRoom: async () => {},
  recordCheckRunSteps: async () => {},
  finishCheckRun: async () => {},
}));
vi.mock("../gateway/token", () => ({ runGateway: (o: { runId: string }) => ({ id: o.runId, token: "afkgw1.t" }) }));
vi.mock("../cells/coordinator", () => ({
  checkInCell: async (...[, args, , , onPod]: [string, CheckArgs, number, unknown, (room: CheckPodRoom) => void]) => {
    cell.onPod.set(args.run.includes("echo tsc") ? "types" : "suite", onPod);
    // The first fails once the test lets it; the second's pod never ends, waiting on its cell.
    if (args.run.includes("echo tsc")) {
      await new Promise<void>((resolve) => (cell.fail = resolve));
      return { setup: null, check: { code: 1, reason: "Error", output: "types broke" }, error: null };
    }
    return await new Promise(() => {});
  },
  askCell: async () => ({ removed: false }),
}));
vi.stubEnv("AFK_CHECK_PROGRESS_MS", "0");

const { cellPlace } = await import("./cell");
const { checksWaitingIn, reportSessions } = await import("../cells/sessions");
const { finishHolds } = await import("../cells/session-queue");
const { roomWaiter } = await import("../cells/room-ends");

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

const file = parseChecks(`image: node:24
checks:
  types: { run: "echo tsc; exit 1" }
  suite: { run: "pnpm test" }
`);

// One node that keeps a reserve and grows no pool, as the local sample's: a check pod waiting for room there ends idle sessions (AFK-14833).
const GiB = 1024 ** 3;
const held = () => ({ checks: checksWaitingIn("cell-1"), holds: finishHolds("cell-1"), idleEndsFor: roomWaiter("cell-1")?.roomFor?.job ?? null });

describe("a landing's check its landing stopped, and its cell's late word (AFK-14879)", () => {
  it("counts its pod's wait while its run lasts, and nothing its cell says once the run has ended", async () => {
    reportSessions("cell-1", { budget: { memoryBytes: 16 * GiB, reserveBytes: GiB }, server: "", sandboxes: [] } as unknown as Parameters<typeof reportSessions>[1]);
    const ran = cellPlace.run(ctx, file, file.checks);
    await vi.waitFor(() => expect([cell.onPod.size, cell.fail]).toEqual([2, expect.any(Function)]), { timeout: 10_000 });
    const suite = cell.onPod.get("suite")!;

    // Its pod Pending for room while it runs holds new Dos, and ends idle sessions for it (AFK-4037, AFK-14833).
    suite("room");
    expect(held()).toEqual({ checks: 1, holds: true, idleEndsFor: "check" });

    // The first check fails, so its landing stops the second.
    cell.fail!();
    const outcomes = await ran;
    expect(outcomes.map((o) => [o.name, o.state])).toEqual([["types", "failed"], ["suite", "stopped"]]);
    expect(held()).toEqual({ checks: 0, holds: false, idleEndsFor: null });

    // Its cell's late words of the pod its stop missed change nothing.
    for (const room of ["room", "node", "cell", "placed"] as const) {
      suite(room);
      expect(held()).toEqual({ checks: 0, holds: false, idleEndsFor: null });
    }
  });
});
