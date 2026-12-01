import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * A screen's Hand back is heard across bundles (AFK-10220, Verification
 * standard 2.15): the control route's copy of `screens.ts` hands back, and a
 * click op driver's `await_sign_in`, in the harness route's copy, hears it.
 * Its own file, because it resets the module registry.
 */
afterEach(() => {
  vi.resetModules();
});

describe("a Hand back, across bundles", () => {
  it("reaches a listener one copy registered from the other's press", async () => {
    vi.resetModules();
    const harness = await import("./screens");
    vi.resetModules();
    const control = await import("./screens");
    expect(control.onHandBack).not.toBe(harness.onHandBack);
    const heard: string[] = [];
    const stop = harness.onHandBack("s-two-copies", () => heard.push("back"));
    control.registerScreen("s-two-copies", null);
    control.takeControl("s-two-copies");
    control.handBack("s-two-copies");
    expect(heard).toEqual(["back"]);
    stop();
    control.takeControl("s-two-copies");
    control.handBack("s-two-copies");
    expect(heard).toEqual(["back"]);
    control.closeScreen("s-two-copies");
  });
});
