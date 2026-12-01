import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * The keeps of Dos kept running for their browsers are one per process
 * (AFK-10488, Verification standard 2.15). Next loads `answer-delivery.ts`
 * once per bundle: `wait_for`'s route arms a keep, and the clocks' copy and
 * the turn end's check and arm it. Loading it twice under `vi.resetModules`
 * makes those two copies; a keep one arms the other sees. Its own file,
 * because it resets the module registry.
 */
afterEach(() => {
  vi.resetModules();
});

describe("a Do's keep for its browser, across bundles", () => {
  it("is seen by every copy, whichever armed it", async () => {
    vi.resetModules();
    const route = await import("./answer-delivery");
    vi.resetModules();
    const clocks = await import("./answer-delivery");
    expect(clocks.answerDelivery).not.toBe(route.answerDelivery);
    route.answerDelivery.keepForScreens("kept-session", "kept-todo");
    expect(clocks.keptForScreens("kept-session")).toBe(true);
    // No live session in either copy, so the check drops it, for both.
    expect(await clocks.answerDelivery.checkScreenKeep("kept-session")).toBe("dropped");
    expect(route.keptForScreens("kept-session")).toBe(false);
  });
});

describe("a Do's keep for its browser, armed inside a call", () => {
  it("checks outside the call and the request that armed it (Verification standard 2.44)", async () => {
    vi.resetModules();
    const { answerDelivery } = await import("./answer-delivery");
    const { viaCommand, calledByCommand } = await import("./call-via");
    const { withRequestNote, requestNote } = await import("./request-note");
    const seen: { command: boolean; note: boolean }[] = [];
    vi.spyOn(answerDelivery, "checkScreenKeep").mockImplementation(async () => {
      seen.push({ command: calledByCommand(), note: requestNote() !== undefined });
      return "kept";
    });
    // A real timer made where the keep makes its interval carries that
    // context, as the interval would, without a minute's wait.
    const realTimeout = globalThis.setTimeout;
    const made = vi.spyOn(globalThis, "setInterval").mockImplementation(((fn: () => void) => realTimeout(fn, 0)) as unknown as typeof setInterval);
    try {
      withRequestNote({ statements: 0, bytes: null }, () => viaCommand(() => answerDelivery.keepForScreens("call-session", "call-todo")));
    } finally {
      made.mockRestore();
    }
    await vi.waitFor(() => expect(seen).toHaveLength(1));
    expect(seen).toEqual([{ command: false, note: false }]);
  });
});
