import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * The move of afk's App's installations runs once a process (AFK-9812,
 * Verification standard 2.15): the lander's bundle and a page route's each
 * load `app-move.ts`, and both wait on the one run. Loading it twice under
 * `vi.resetModules` makes those two copies, and the second waits on the
 * first's run rather than starting its own. Its own file, because it resets
 * the module registry.
 */
vi.hoisted(() => {
  const fs = require("node:fs");
  const p = require("node:path");
  process.env.AFK_HOME = fs.mkdtempSync(p.join(require("node:os").tmpdir(), "afk-app-move-global-"));
});

afterEach(() => {
  vi.resetModules();
});

describe("the move of afk's App's installations, across bundles", () => {
  it("runs once, whichever copy of the module asks first", async () => {
    vi.resetModules();
    const lander = await import("./app-move");
    lander.resetAppMoveForTests();
    vi.resetModules();
    const page = await import("./app-move");
    expect(page.appInstallsMoved).not.toBe(lander.appInstallsMoved);
    const first = lander.appInstallsMoved();
    expect(page.appInstallsMoved()).toBe(first);
    await first;
    expect(page.appInstallsMoved()).toBe(first);
  });
});
