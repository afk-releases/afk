import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * The git remote's children, counted where the git route runs and read where
 * the server readings' clock writes (AFK-6167): two bundles, so two copies of
 * the module, which read one count and one peak (Verification standard 2.15).
 * Its own file, because it resets the module registry.
 */

const g = globalThis as unknown as { __afkGitChildren?: unknown };
afterEach(() => {
  delete g.__afkGitChildren;
  vi.resetModules();
});

async function twoCopies() {
  vi.resetModules();
  const route = await import("./git-children");
  vi.resetModules();
  const clock = await import("./git-children");
  expect(clock.gitChildStarted).not.toBe(route.gitChildStarted);
  return { route, clock };
}

describe("the git remote's children", () => {
  it("are one count and one peak, whichever copy starts, ends or takes them", async () => {
    const { route, clock } = await twoCopies();
    route.gitChildStarted();
    route.gitChildStarted();
    route.gitChildEnded();
    expect(clock.gitChildren()).toBe(1);
    expect(clock.takeGitPeak()).toBe(2);
    expect(route.takeGitPeak()).toBe(1);
  });

  it("take the peak and start it again from the live count, and a put back peak returns", async () => {
    const c = await import("./git-children");
    c.gitChildStarted();
    c.gitChildStarted();
    c.gitChildStarted();
    c.gitChildEnded();
    c.gitChildEnded();
    c.gitChildEnded();
    c.gitChildEnded();
    expect(c.gitChildren()).toBe(0);
    expect(c.takeGitPeak()).toBe(3);
    expect(c.takeGitPeak()).toBe(0);
    c.putBackGitPeak(3);
    c.gitChildStarted();
    expect(c.takeGitPeak()).toBe(3);
  });
});
