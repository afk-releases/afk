import { describe, expect, it, vi } from "vitest";

// The cells' session state (AFK-5965) is one across copies of its module, as
// the boot's, the clock's and a route's imports may each load one (rule 2.15).
describe("the cells' session state", () => {
  it("is one state across two copies of the module, and reads what the other copy's report wrote", async () => {
    vi.resetModules();
    const one = await import("./session-state");
    vi.resetModules();
    const two = await import("./session-state");
    expect(one).not.toBe(two);
    expect(one.state).toBe(two.state);
    one.reportSessions("cell-two-copies", { budget: { memoryBytes: 1024 ** 3, reserveBytes: 0 }, server: "", sandboxes: [], gateway: { host: "gw.example" } });
    expect(two.cellGateway("cell-two-copies")).toEqual({ host: "gw.example" });
    expect(two.sandboxesRunningIn("cell-two-copies")).toBe(0);
  });
});
