import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * The CLI's id of the call being served is one per process (AFK-10649,
 * Verification standard 2.15). Next loads `call-id.ts` once per bundle: the
 * runner's MCP route holds it for the call, and the session's asking, in
 * another bundle's copy, reads it. Loading it twice under `vi.resetModules`
 * makes those two copies. Its own file, because it resets the module registry.
 */
afterEach(() => {
  vi.resetModules();
});

describe("the call being served, across bundles", () => {
  it("is read by every copy, whichever held it, and by none outside it", async () => {
    vi.resetModules();
    const route = await import("./call-id");
    vi.resetModules();
    const asking = await import("./call-id");
    expect(asking.servingCallId).not.toBe(route.servingCallId);
    expect(await route.withCallId("toolu_held", async () => asking.servingCallId())).toBe("toolu_held");
    expect(asking.servingCallId()).toBeNull();
  });

  it("reads only a tool use id in the CLI's shape from a call's _meta", async () => {
    const { callIdOf } = await import("./call-id");
    expect(callIdOf({ _meta: { "claudecode/toolUseId": "toolu_01AbC" } })).toBe("toolu_01AbC");
    expect(callIdOf({ _meta: { "claudecode/toolUseId": "has space" } })).toBeNull();
    expect(callIdOf({ _meta: { "claudecode/toolUseId": 7 } })).toBeNull();
    expect(callIdOf({})).toBeNull();
    expect(callIdOf(undefined)).toBeNull();
  });
});
