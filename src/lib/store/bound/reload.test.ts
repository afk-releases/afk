import { afterEach, describe, expect, it, vi } from "vitest";
import type { Connection } from "..";

/**
 * The store's bindings keep its connection on `globalThis` and build each
 * area over it every time they are evaluated (AFK-1092, AFK-5228). Loading
 * them twice under `vi.resetModules` is what a `next dev` hot reload does,
 * and what Next's per-bundle copies of a module do: one connection, two
 * surfaces, and the second built from the code loaded the second time.
 */
const g = globalThis as unknown as { __afkConnection?: Connection };

afterEach(() => {
  vi.doUnmock("../settings");
  vi.resetModules();
});

describe("the store's bindings over a kept connection", () => {
  it("opens one connection, however many times it is evaluated", async () => {
    vi.resetModules();
    const first = { ...(await import("./clients")), ...(await import("./products")), ...(await import("./spend")) };
    const connection = g.__afkConnection;
    expect(connection).toBeDefined();

    vi.resetModules();
    const second = { ...(await import("./clients")), ...(await import("./products")) };
    expect(g.__afkConnection).toBe(connection);
    expect(second.getTodo).not.toBe(first.getTodo);

    // Both surfaces read and write the one database.
    const client = await first.createClient("Reloaded");
    expect((await second.getClient(client.id))?.name).toBe("Reloaded");
  });

  it("calls the store code the latest evaluation loaded", async () => {
    vi.resetModules();
    const before = { ...(await import("./settings")) };
    await before.setSetting("reload-probe", "stored");
    expect(await before.getSetting("reload-probe")).toBe("stored");

    // A store method's SQL edited between evaluations.
    vi.doMock("../settings", async (load) => {
      const real = await load<typeof import("../settings")>();
      return {
        ...real,
        makeSettings: (db: Parameters<typeof real.makeSettings>[0]) => ({
          ...real.makeSettings(db),
          getSetting: async () => "edited",
        }),
      };
    });
    vi.resetModules();
    const after = { ...(await import("./settings")) };
    expect(await after.getSetting("reload-probe")).toBe("edited");
  });

  it("keeps the closed windows' rates on the connection, so a write through one surface clears them for every other", async () => {
    vi.resetModules();
    const first = { ...(await import("./spend")) };
    vi.resetModules();
    await import("./connection");
    const { closedRates } = g.__afkConnection!;

    const now = Date.now();
    const window = {
      startsAt: new Date(now - 3_600_000).toISOString(),
      resetsAt: new Date(now + 3_600_000).toISOString(),
      own: null,
      utilization: null,
    } as unknown as Parameters<typeof closedRates.keep>[1];
    closedRates.keep("acct", window, now + 7_200_000);
    expect(closedRates.get("acct", window.resetsAt)).toBeDefined();

    // A ledger row in that window, written through the first surface.
    await first.recordSpend({ source: "classifier", costUsd: 0.5, label: "reload" });
    expect(closedRates.get("acct", window.resetsAt)).toBeUndefined();
  });
});
