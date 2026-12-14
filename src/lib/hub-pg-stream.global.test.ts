import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * The slots' reading is one per process (AFK-14059, Verification standard
 * 2.15). Next loads `hub-pg-stream.ts` once per bundle: the clocks' copy
 * reads the slots at each disk sweep, and the alert poll's reads the group
 * from its own copy. Loading it twice under `vi.resetModules` makes those two
 * copies, and both see the one reading. Its own file, because it resets the
 * module registry.
 */
const g = globalThis as unknown as { __afkHubPgStream?: unknown };
afterEach(() => {
  delete g.__afkHubPgStream;
  vi.resetModules();
});

const NOW = new Date("2026-12-13T01:50:00.000Z");
const stopped = { name: "_cnpg_afk_pg_1", active: false, walStatus: "reserved", inactiveSince: "2026-12-13T01:33:00.000Z", invalidationReason: null };

describe("the slots' reading, across bundles", () => {
  it("shows the slots the clocks' copy read in the poll's copy, and a clear in one reaches the other", async () => {
    vi.resetModules();
    const sweep = await import("./hub-pg-stream");
    vi.resetModules();
    const poll = await import("./hub-pg-stream");
    expect(poll.hubPgStreamReading).not.toBe(sweep.hubPgStreamReading);
    await sweep.readHubPgStream(async () => [stopped], NOW);
    expect(poll.hubPgStreamReading(undefined, NOW)).toMatchObject({ groupKey: "hub-pg-disk:stream", bad: true });
    delete g.__afkHubPgStream;
    expect(sweep.hubPgStream()).toBeNull();
    expect(poll.hubPgStream()).toBeNull();
  });
});
