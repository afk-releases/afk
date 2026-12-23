import { beforeEach, describe, expect, it, vi } from "vitest";
import { parseChecks } from "../checks";
import type { CheckPodPrep, CheckPodRoom } from "../cells/types";
import { podNoteAt } from "../landing-page-words";
import type { CheckContext } from "./shared";

/**
 * A running check's output while its pod waits for a node and prepares
 * (AFK-5810): its row says what its pod does, as its cell says it, until the
 * pod prints, and then only what it printed. The cell and the store are stubbed.
 */

interface Asked {
  pod: (room: CheckPodRoom, prep?: CheckPodPrep) => void;
  out: (output: string) => void;
  end: () => void;
}
const cell = vi.hoisted(() => ({ asked: [] as Asked[], written: [] as string[] }));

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
  checkInCell: (_cell: string, _args: unknown, _timeoutMs: number, onOutput?: (output: string) => void, onPod?: (room: CheckPodRoom, prep?: CheckPodPrep) => void) =>
    new Promise((resolve) => {
      cell.asked.push({
        pod: (room, prep) => onPod?.(room, prep),
        out: (output) => onOutput?.(output),
        end: () => resolve({ setup: null, check: { code: 0, reason: "Completed", output: "passed" }, error: null }),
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

const settle = () => new Promise((r) => setTimeout(r, 50));
/** The row's output as last written, as the page draws it with no clock: what its pod does, without since when. */
const shown = () => podNoteAt(cell.written.at(-1) ?? "", null);
/** When the line last written says its pod's word began. */
const since = () => /\(since (\S+)\)$/.exec(cell.written.at(-1) ?? "")?.[1];

describe("a running check's output before its pod prints (AFK-5810)", () => {
  it("says its pod waits for a node, then prepares each step from when it was placed, until the pod prints", async () => {
    const ran = cellPlace.run(ctx, file, file.checks);
    await vi.waitFor(() => expect(cell.asked).toHaveLength(1));
    const [pod] = cell.asked;

    pod.pod("node");
    await settle();
    expect(shown()).toBe("[afk] the pod waits for a node, which the cell's pool is adding");
    const waited = since();
    pod.pod("node");
    await settle();
    // The same word again keeps its start.
    expect(since()).toBe(waited);

    pod.pod("placed", { step: "tree", pulling: true });
    await settle();
    expect(shown()).toBe("[afk] the pod is on a node, preparing: pulling an image, then fetching the tree");
    const placed = since();
    pod.pod("placed", { step: "keep", pulling: false });
    await settle();
    expect(shown()).toBe("[afk] the pod is on a node, preparing: copying the kept files");
    // Each step counts from when the pod was placed.
    expect(since()).toBe(placed);
    pod.pod("placed");
    await settle();
    expect(shown()).toBe("[afk] the pod is on a node, preparing");

    pod.out("[afk] setup:\ninstalling");
    await settle();
    expect(cell.written.at(-1)).toBe("[afk] setup:\ninstalling");
    // A later word of its pod never stands over what it printed.
    pod.pod("placed", { step: "check", pulling: true });
    await settle();
    expect(cell.written.at(-1)).toBe("[afk] setup:\ninstalling");

    pod.end();
    const [outcome] = await ran;
    expect(outcome.state).toBe("passed");
    expect(outcome.output).not.toContain("the pod");
  });
});

describe("a check's pod waiting for room on its cell's nodes (AFK-14833)", () => {
  const waits = async () => [...((await import("../cells/session-state")).state.podWaits?.values() ?? [])];
  beforeEach(() => void (cell.asked.length = 0));

  it("says so while its pod waits for room, on the cell's pool once it fell back there, until its run ends", async () => {
    const ran = cellPlace.run(ctx, file, file.checks);
    await vi.waitFor(() => expect(cell.asked).toHaveLength(1));
    const [pod] = cell.asked;

    pod.pod("room");
    expect(await waits()).toEqual([{ cellId: "cell-1", job: "check", fellBack: false, waiting: true }]);
    pod.pod("cell");
    expect(await waits()).toEqual([{ cellId: "cell-1", job: "check", fellBack: true, waiting: false }]);
    // Fallen back, it stays on the cell's pool through whatever it waits for there.
    pod.pod("node");
    pod.pod("room");
    expect(await waits()).toEqual([{ cellId: "cell-1", job: "check", fellBack: true, waiting: true }]);
    pod.pod("placed");
    expect(await waits()).toEqual([{ cellId: "cell-1", job: "check", fellBack: true, waiting: false }]);

    pod.end();
    await ran;
    expect(await waits()).toEqual([]);
  });

  it("says a record run's pod waits as a recording's", async () => {
    vi.stubEnv("AFK_CELL_TOOLCHAIN", "{}");
    const ran = cellPlace.record!({ ...ctx, landingId: null, trigger: "schedule" } as CheckContext, file, file.checks[0], { kit: null, out: "/tmp/out", test: { file: "e2e/trip.spec.ts", name: "books a trip" } });
    await vi.waitFor(() => expect(cell.asked).toHaveLength(1));
    const [pod] = cell.asked;

    pod.pod("room");
    expect(await waits()).toEqual([{ cellId: "cell-1", job: "record", fellBack: false, waiting: true }]);
    pod.end();
    await ran;
    expect(await waits()).toEqual([]);
  });

  it("leaves no wait behind a check that ends while its pod waits for room", async () => {
    const ran = cellPlace.run(ctx, file, file.checks);
    await vi.waitFor(() => expect(cell.asked).toHaveLength(1));
    const [pod] = cell.asked;

    pod.pod("room");
    expect(await waits()).toHaveLength(1);
    pod.end();
    await ran;
    expect(await waits()).toEqual([]);
  });
});
