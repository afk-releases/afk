import { afterEach, describe, expect, it, vi } from "vitest";
import type { RoomEndWorld } from "./room-ends";
import type { CellView } from "./session-state";
import type { CellSessionReport } from "./types";

/**
 * What afk ended for room is one per process (AFK-11533, Verification
 * standard 2.15). The boot's copy of `room-ends.ts` hears the cells'
 * reports, and a route's copy may be loaded beside it: loading it twice
 * under `vi.resetModules` makes those two copies, and both read one record
 * of the session each cell last ended, and one listener on the reports.
 * Its own file, because it resets the module registry.
 */

afterEach(() => {
  vi.resetModules();
});

async function twoCopies() {
  vi.resetModules();
  const boot = await import("./room-ends");
  vi.resetModules();
  const route = await import("./room-ends");
  expect(route.endIdleForRoom).not.toBe(boot.endIdleForRoom);
  return { boot, route };
}

const GiB = 1024 ** 3;
const sandboxes: CellSessionReport["sandboxes"] = [
  { session: "r1", job: "tech_lead", mode: "Running", memoryBytes: GiB, node: "n1" },
  { session: "r2", job: "tech_lead", mode: "Running", memoryBytes: GiB, node: "n1" },
  { session: "do-1", job: "do", mode: "Running", memoryBytes: 4 * GiB, node: null, waiting: "room" },
];

function world(): RoomEndWorld {
  const status: Record<string, "idle" | "ended"> = { r1: "idle", r2: "idle" };
  return {
    view: { reports: new Map([["cell-1", { budget: { memoryBytes: 6 * GiB, reserveBytes: GiB }, server: "s", sandboxes, at: 0 }]]), starting: new Map(), queued: new Map(), claiming: new Map() } as unknown as CellView,
    live: (id) =>
      status[id] && {
        status: status[id],
        statusSince: id === "r1" ? 1 : 2,
        adoptedAt: null,
        endForRoom: async () => {
          status[id] = "ended";
          return true;
        },
      },
    refOf: async () => "AFK-12",
    checksPool: async () => false,
    now: () => 1_000,
  };
}

describe("the room ends, across bundles", () => {
  it("holds the next end back whichever copy hears the next report", async () => {
    const { boot, route } = await twoCopies();
    boot.resetRoomEnds();
    const w = world();
    expect(await boot.endIdleForRoom("cell-1", w)).toBe("r1");
    expect(await route.endIdleForRoom("cell-1", w)).toBeNull();
  });

  it("keeps one listener on the cells' reports however many copies wire it", async () => {
    const { boot, route } = await twoCopies();
    const listeners = new Set<(cellId: string) => void>();
    const onReport = (fn: (cellId: string) => void) => {
      listeners.add(fn);
      return () => void listeners.delete(fn);
    };
    boot.endIdleOnReports(onReport);
    route.endIdleOnReports(onReport);
    expect(listeners.size).toBe(1);
  });
});
