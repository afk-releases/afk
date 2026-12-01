import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * The counts of files the move into OpenBao left are one per process
 * (AFK-10955, Verification standard 2.15). The boot's move keeps them from
 * instrumentation's copy of `moved-files-words.ts`, and the Inbox reads them
 * from a route's. Loading the module twice under `vi.resetModules` makes
 * those two copies, and the route's copy sees what the boot's kept. Its own
 * file, because it resets the module registry.
 */

afterEach(() => {
  vi.resetModules();
});

async function twoCopies() {
  vi.resetModules();
  const boot = await import("./moved-files-words");
  vi.resetModules();
  const route = await import("./moved-files-words");
  expect(route.movedFilesAlert).not.toBe(boot.movedFilesAlert);
  return { boot, route };
}

describe("the files the move left, across bundles", () => {
  it("are counted by whichever copy reads them, once the boot's copy has kept them", async () => {
    const { boot, route } = await twoCopies();
    boot.resetMovedFilesLeftForTests();
    try {
      expect(route.movedFilesAlert()).toBeNull();
      boot.keepCount([{ file: "/data/secrets/delivery/acme/left.json", what: "a secret", movedAt: "2026-11-26T22:24:38.000Z", deletable: false, why: "OpenBao no longer holds its secret" }]);
      const alert = route.movedFilesAlert()!;
      expect(alert.title).toBe("afk's home still holds 1 secret file that OpenBao holds too");
      expect(alert.snippet).toBe("Settings at All clients says why afk can't delete it.");
      boot.keepCount([]);
      expect(route.movedFilesAlert()).toBeNull();
    } finally {
      boot.resetMovedFilesLeftForTests();
    }
  });
});
