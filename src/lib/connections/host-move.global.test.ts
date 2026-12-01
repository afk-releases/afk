import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * Another host's move runs once a process (AFK-9811, Verification standard
 * 2.15): the lander's bundle and a page route's each load `host-move.ts`,
 * and both wait on the one run. Loading it twice under `vi.resetModules`
 * makes those two copies, and the second waits on the first's run rather
 * than starting its own. Its own file, because it resets the module
 * registry.
 */
vi.hoisted(() => {
  const fs = require("node:fs");
  const p = require("node:path");
  process.env.AFK_HOME = fs.mkdtempSync(p.join(require("node:os").tmpdir(), "afk-host-move-global-"));
});

vi.mock("../shell-env", () => ({
  shellEnv: async () => ({ PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "" }),
}));

afterEach(() => {
  vi.resetModules();
});

describe("the move of Another host's entries, across bundles", () => {
  it("runs once, whichever copy of the module asks first", async () => {
    vi.resetModules();
    const lander = await import("./host-move");
    lander.resetHostMoveForTests();
    vi.resetModules();
    const page = await import("./host-move");
    expect(page.hostEntriesMoved).not.toBe(lander.hostEntriesMoved);
    const first = lander.hostEntriesMoved();
    expect(page.hostEntriesMoved()).toBe(first);
    await first;
    expect(page.hostEntriesMoved()).toBe(first);
  });
});
