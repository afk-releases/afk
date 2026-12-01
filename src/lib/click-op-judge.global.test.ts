import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * What a click op's driver was shown, and the judge's verdicts on presses
 * under way, are one per process (AFK-10222, Verification standard 2.15):
 * the PreToolUse hook that judges a press and the PostToolUse hook that
 * records it may run in different bundles' copies of these modules. Loading
 * each twice under `vi.resetModules` makes those two copies. Its own file,
 * because it resets the module registry.
 */
afterEach(() => {
  vi.resetModules();
});

describe("a driver's sight and verdicts, across bundles", () => {
  it("are read by one copy of the judge as the other wrote them", async () => {
    vi.resetModules();
    const hook = await import("./click-op-judge");
    vi.resetModules();
    const record = await import("./click-op-judge");
    expect(record.driverSight).not.toBe(hook.driverSight);
    hook.driverSight("s-two-copies").saw('- Page URL: https://github.com/settings\n- button "Save" [ref=e3]');
    expect(record.driverSight("s-two-copies").refs.get("e3")).toEqual({ role: "button", name: "Save" });
    record.forgetDriverSight("s-two-copies");
    expect(hook.driverSight("s-two-copies").refs.size).toBe(0);
  });

  it("keep one map of verdicts under way, whichever copy of the driver loads last", async () => {
    vi.resetModules();
    const judge = await import("./click-op-driver");
    const g = globalThis as unknown as { __afkPressVerdicts?: Map<string, unknown> };
    const first = g.__afkPressVerdicts;
    expect(first).toBeInstanceOf(Map);
    vi.resetModules();
    const record = await import("./click-op-driver");
    expect(record.judgeCall).not.toBe(judge.judgeCall);
    expect(g.__afkPressVerdicts).toBe(first);
  });
});
