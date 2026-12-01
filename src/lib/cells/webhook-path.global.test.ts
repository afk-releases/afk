import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * A cell's webhook path is one per process (AFK-10973, Verification standard
 * 2.15): the hello route's bundle keeps what the agent said, and the alert
 * poll, in the instrumentation's, reads it. Loading the module twice under
 * `vi.resetModules` makes those two copies, and the second reads what the
 * first kept. Its own file, because it resets the module registry.
 */
afterEach(() => {
  vi.resetModules();
});

describe("a cell's webhook path, across bundles", () => {
  it("is read by the alert poll's copy from the hello's copy", async () => {
    vi.resetModules();
    const hello = await import("./webhook-path");
    vi.resetModules();
    const poll = await import("./webhook-path");
    expect(poll.webhookPathReadings).not.toBe(hello.webhookPathReadings);
    const at = Date.now();
    hello.webhookPathReported("c-across", { verdict: "unanswered", namespace: "sp-acme", at: new Date(at).toISOString(), message: "failed calling webhook" }, at);
    const cell = { id: "c-across", name: "Cell across" } as Parameters<typeof poll.webhookPathReadings>[0][number];
    expect(poll.webhookPathReadings([cell], at)).toMatchObject([{ groupKey: "webhook-path:c-across", bad: true }]);
    poll.forgetWebhookPaths();
  });
});
