import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * Whether this process has handed its running tool calls over (AFK-11490,
 * Verification standard 2.15): instrumentation's stop hook sets it, and the
 * runner's MCP route reads it as it starts a call, each in its own bundle's
 * copy of `runner-link.ts`. Its own file, because it resets the module
 * registry.
 */

afterEach(() => {
  delete (globalThis as { __afkRunnerCallsHanded?: boolean }).__afkRunnerCallsHanded;
  vi.resetModules();
});

describe("a handover", () => {
  it("is read by every bundle's copy of runner-link", async () => {
    vi.resetModules();
    const instrumentation = await import("./runner-link");
    vi.resetModules();
    const route = await import("./runner-link");
    expect(route.handOverCalls).not.toBe(instrumentation.handOverCalls);
    expect(route.callsHanded()).toBe(false);
    await instrumentation.handOverCalls();
    expect(route.callsHanded()).toBe(true);
  });
});
