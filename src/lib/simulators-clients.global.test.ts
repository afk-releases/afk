import { afterEach, describe, expect, it, vi } from "vitest";
// closeSimulator reaches runner-link lazily and doesn't await it: loaded now, the lazy import never outlives the file.
import "./runner-link";
import { leaseSocketPath } from "./sim-sockets";

/**
 * A lease's gRPC clients are one map per process (AFK-3100, Verification
 * standard 2.15). Next loads `simulators.ts` once per bundle: the pty
 * server's simulator stream, started from instrumentation, makes a lease's
 * client, and the simulator tool's and the Mac jobs route's `closeSimulator`
 * drops it. Loading the module twice under `vi.resetModules` makes two such
 * copies; the client one copy keeps is closed by the other's give-back. Its
 * own file, because it resets the module registry.
 */
vi.mock("./store/bound/macs", async (actual) => ({ ...(await actual<typeof import("./store/bound/macs")>()), macJobsOfSession: async () => [], getMacJob: async () => null }));

type Kept = { __afkLeases?: Map<string, unknown>; __afkSimClients?: Map<string, { close(): void }> };

afterEach(() => {
  vi.resetModules();
});

async function twoCopies() {
  vi.resetModules();
  const stream = await import("./simulators");
  vi.resetModules();
  const tool = await import("./simulators");
  expect(tool.closeSimulator).not.toBe(stream.closeSimulator);
  return { stream, tool };
}

describe("a lease's companion clients, across bundles", () => {
  it("closes, at one copy's give-back, the client the other copy keeps", async () => {
    const { tool } = await twoCopies();
    const g = globalThis as unknown as Kept;
    const close = vi.fn();
    // The stream's copy keeps the client it made for the lease's socket, where every copy reads its clients.
    g.__afkSimClients!.set(leaseSocketPath("lease-clients"), { close });
    g.__afkLeases!.set("lease-clients", { leaseId: "lease-clients", sessionId: "session-clients", udid: "udid-clients", macId: null, companion: null, streams: new Set(), openedAt: Date.now() });
    expect(await tool.closeSimulator("session-clients")).toBe(true);
    expect(close).toHaveBeenCalledTimes(1);
    expect(g.__afkSimClients!.has(leaseSocketPath("lease-clients"))).toBe(false);
  });
});
