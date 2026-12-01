import { afterEach, describe, expect, it, vi } from "vitest";
import { log } from "../log";
import { openPgDb } from "./connection";
import { pgliteDriver } from "./driver";
import type { Driver } from "./driver-types";
import { runPgMigrations } from "./migrations";
import { LISTEN_RETRY_MS, openConnection } from "./index";

// A server that boots while the database has no primary (AFK-1871): its
// open fails, and it must open again once the database is back, rather
// than rethrow that first failure at every statement while it runs.
describe("a store opened while the database is away", () => {
  afterEach(() => vi.restoreAllMocks());

  it("opens again at the next statement once an open has failed", async () => {
    let tries = 0;
    const db = openPgDb(() => pgliteDriver(undefined, { pooled: true }), {
      migrate: async (d) => {
        if (++tries === 1) throw new Error("write CONNECT_TIMEOUT afk-pg-rw.afk.svc:5432");
        await runPgMigrations(d);
      },
    });
    const read = db.prepare("SELECT count(*) AS n FROM settings").pluck();
    await expect(read.get()).rejects.toThrow("CONNECT_TIMEOUT");
    expect(await read.get()).toBe(0);
    expect(tries).toBe(2);
    // Open once it has opened, however many statements follow.
    await Promise.all([read.get(), read.get(), db.ready]);
    expect(tries).toBe(2);
  });

  it("shares one open among the statements that wait on it", async () => {
    let tries = 0;
    const db = openPgDb(() => pgliteDriver(undefined, { pooled: true }), {
      migrate: async () => {
        tries++;
        throw new Error("write CONNECT_TIMEOUT afk-pg-rw.afk.svc:5432");
      },
    });
    const read = db.prepare("SELECT 1").pluck();
    await Promise.all([read.get(), read.get(), read.get()].map((p) => p.catch(() => {})));
    expect(tries).toBe(1);
  });

  it("LISTENs for writes once it can, after a LISTEN that failed", async () => {
    const driver: Driver = await pgliteDriver(undefined, { pooled: true });
    const listen = driver.listen.bind(driver);
    let listens = 0;
    driver.listen = (channel, onNotify) =>
      ++listens === 1 ? Promise.reject(new Error("write CONNECT_TIMEOUT afk-pg-rw.afk.svc:5432")) : listen(channel, onNotify);
    // The retry's wait, run at once.
    const later = globalThis.setTimeout;
    vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void, ms?: number, ...rest: unknown[]) => {
      if (ms !== LISTEN_RETRY_MS) return later(fn, ms, ...rest);
      queueMicrotask(fn);
      return { unref() {} } as unknown as NodeJS.Timeout;
    }) as typeof setTimeout);
    vi.spyOn(log, "error").mockImplementation(() => {});
    vi.spyOn(log, "info").mockImplementation(() => {});
    const onWrite = vi.fn();
    const { db } = openConnection("pglite:", { driver, onWrite });
    await db.ready;
    await vi.waitFor(() => expect(listens).toBe(2));
    await db.prepare("INSERT INTO settings (key, value) VALUES ('a', '1')").run();
    await vi.waitFor(() => expect(onWrite).toHaveBeenCalled());
    expect(log.error).toHaveBeenCalledTimes(1);
    expect(log.info).toHaveBeenCalledWith("store", "the store LISTENs for writes again");
  });

  it("says it opened only once an open succeeds, after one that failed, and never opens for it", async () => {
    let tries = 0;
    const db = openPgDb(() => pgliteDriver(undefined, { pooled: true }), {
      lazy: true,
      migrate: async (d) => {
        if (++tries === 1) throw new Error("write CONNECT_TIMEOUT afk-pg-rw.afk.svc:5432");
        await runPgMigrations(d);
      },
    });
    let opened = false;
    void db.opened.then(() => (opened = true));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect([tries, opened]).toEqual([0, false]);
    const read = db.prepare("SELECT count(*) AS n FROM settings").pluck();
    await expect(read.get()).rejects.toThrow("CONNECT_TIMEOUT");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(opened).toBe(false);
    expect(await read.get()).toBe(0);
    await db.opened;
    expect(tries).toBe(2);
  });

  // The suite's platform store is lazy and still hears writes (AFK-7068).
  it("LISTENs, where it is lazy, once its first statement has opened it", async () => {
    const driver: Driver = await pgliteDriver(undefined, { pooled: true });
    const listen = driver.listen.bind(driver);
    let listens = 0;
    driver.listen = (channel, onNotify) => (listens++, listen(channel, onNotify));
    const onWrite = vi.fn();
    const { db } = openConnection("pglite:", { driver, onWrite, lazy: true });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(listens).toBe(0);
    await db.prepare("SELECT 1").get();
    await vi.waitFor(() => expect(listens).toBe(1));
    await db.prepare("INSERT INTO settings (key, value) VALUES ('a', '1')").run();
    await vi.waitFor(() => expect(onWrite).toHaveBeenCalled());
  });
});
