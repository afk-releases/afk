import { describe, expect, it, vi } from "vitest";

/** Rule 2.15: Next loads the store once per bundle, so the scope one copy opens is the one another reads. */
describe("the aside scope across module copies (AFK-6139)", () => {
  it("is seen by a second copy of the module inside the first's aside, and nowhere else", async () => {
    const first = await import("./aside");
    vi.resetModules();
    const second = await import("./aside");
    expect(second).not.toBe(first);
    expect(await first.aside(async () => second.inAside())).toBe(true);
    expect(second.inAside()).toBe(false);
  });
});
