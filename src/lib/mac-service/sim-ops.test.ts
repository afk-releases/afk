import { beforeEach, describe, expect, it, vi } from "vitest";
import type { MacJob } from "./types";

const jobs: MacJob[] = [
  { id: "lease-1", kind: "simulator", state: "leased", macId: "mac-1", sessionId: "s-1", result: { udid: "UDID-1", set: "/sets/s-1" } },
  { id: "lease-2", kind: "simulator", state: "leased", macId: "mac-2", sessionId: "s-1", result: { udid: "UDID-2", set: "/sets/s-1" } },
  { id: "lease-3", kind: "simulator", state: "released", macId: "mac-1", sessionId: "s-1", result: { udid: "UDID-3" } },
  { id: "lease-9", kind: "simulator", state: "leased", macId: "mac-1", sessionId: "s-9", result: { udid: "UDID-9" } },
] as unknown as MacJob[];
const { askMac } = vi.hoisted(() => ({ askMac: vi.fn(async (..._args: unknown[]): Promise<Record<string, unknown>> => ({ done: "openurl" })) }));
vi.mock("./coordinator", () => ({ askMac }));
vi.mock("../store/bound/macs", () => ({
  macJobsOfSession: vi.fn(async (sessionId: string) => jobs.filter((j) => j.sessionId === sessionId)),
}));

const { onSimulator, simScreenshot } = await import("./sim-ops");

/** A session's operations on its own simulator lease, with no xcrun of its own (AFK-996). */
describe("an operation on a leased simulator", () => {
  beforeEach(() => askMac.mockClear());

  it("goes to the lease's own Mac, naming the lease and never a set, udid or path", async () => {
    await onSimulator("s-1", "lease-1", { op: "openurl", url: "https://example.com" });
    expect(askMac).toHaveBeenCalledWith("mac-1", "sim", { jobId: "lease-1", op: "openurl", url: "https://example.com" }, 90_000);
  });

  it("finds the lease by its udid, or takes the newest", async () => {
    await onSimulator("s-1", "UDID-1", { op: "pbpaste" });
    expect(askMac.mock.calls[0][0]).toBe("mac-1");
    await onSimulator("s-1", undefined, { op: "pbpaste" });
    expect(askMac.mock.calls[1][2]).toMatchObject({ jobId: "lease-2" });
  });

  it("refuses another session's lease, one given back, and an op it does not know", async () => {
    await expect(onSimulator("s-1", "lease-9", { op: "boot" })).rejects.toThrow(/no simulator lease lease-9/);
    await expect(onSimulator("s-1", "UDID-3", { op: "boot" })).rejects.toThrow(/no simulator lease/);
    await expect(onSimulator("s-2", undefined, { op: "boot" })).rejects.toThrow(/open_simulator first/);
    await expect(onSimulator("s-1", "lease-1", { op: "erase" as never })).rejects.toThrow(/op is/);
    expect(askMac).not.toHaveBeenCalled();
  });

  it("hands back a screenshot as a PNG", async () => {
    askMac.mockResolvedValueOnce({ png: Buffer.from("png-bytes").toString("base64"), at: "2026-10-14T00:00:00Z" });
    const shot = await simScreenshot("s-1", "lease-1");
    expect(shot.png.toString()).toBe("png-bytes");
    expect(shot.lease).toBe("lease-1");
  });
});
