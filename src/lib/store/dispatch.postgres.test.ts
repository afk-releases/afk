import { describe, expect, it, vi } from "vitest";
import { withRequestNote, type RequestNote } from "../request-note";
import { aside } from "./aside";
import { ASIDE_TIMEOUT_MS, postgresDriver } from "./driver";

vi.setConfig({ testTimeout: 30_000 });

/**
 * How the board's pool hands out statements, on a real Postgres (AFK-3081):
 * PGlite has one connection and never pipelines, so the suite proves the
 * rules over stand-ins (`dispatch.test.ts`) and this proves them over
 * postgres.js. It runs where `AFK_TEST_STORE=postgres`, and reads nothing
 * from a schema, so the URL's `search_path` is set to `public`.
 */
const realPostgres = process.env.AFK_TEST_STORE === "postgres";

function url(): string {
  const u = new URL(process.env.AFK_TEST_PG_URL ?? "");
  u.searchParams.set("search_path", "public");
  return u.toString();
}

const request = <T>(fn: () => Promise<T>): Promise<T> => withRequestNote({ statements: 0, bytes: null } as RequestNote, fn);

async function took(p: Promise<unknown>, started: number): Promise<number> {
  await p;
  return performance.now() - started;
}

describe.runIf(realPostgres)("a board's pool of two on a real Postgres", () => {
  it("answers a request's statements, and a transaction, in under 200 ms while a clock's statement runs for 2 s", async () => {
    // On main, before AFK-3081, the pool's size was AFK_PG_POOL's alone.
    process.env.AFK_PG_POOL = "2";
    const d = await postgresDriver(url(), { pool: 2 });
    try {
      // Both connections open, so neither is still connecting when the sleep starts.
      await Promise.all([d.query("SELECT 1", []), d.query("SELECT 1", [])]);
      const slow = d.query("SELECT pg_sleep(2)", []);
      await new Promise((r) => setTimeout(r, 50));
      const started = performance.now();
      const times = await request(() =>
        Promise.all([
          took(d.query("SELECT 1", []), started),
          took(d.query("SELECT 2", []), started),
          took(d.query("SELECT 3", []), started),
        ]),
      );
      const txStarted = performance.now();
      const tx = await took(
        request(() => d.begin((t) => t.query("SELECT 4", []))),
        txStarted,
      );
      await slow;
      expect(Math.max(...times)).toBeLessThan(200);
      expect(tx).toBeLessThan(200);
    } finally {
      delete process.env.AFK_PG_POOL;
      await d.close();
    }
  });

  it("answers a statement made aside in under 200 ms while every pool connection sleeps and statements wait (AFK-6139)", async () => {
    const d = await postgresDriver(url(), { pool: 2 });
    try {
      await Promise.all([d.query("SELECT 1", []), d.query("SELECT 1", [])]);
      const slow = [1, 2, 3, 4].map(() => d.query("SELECT pg_sleep(2)", []));
      await new Promise((r) => setTimeout(r, 50));
      const started = performance.now();
      await aside(() => d.query("SELECT 1 AS lease", []));
      const took = performance.now() - started;
      // The pool's own statements still wait behind the sleeps.
      expect(d.answeredAt!()).toBeLessThan(Date.now() - 40);
      await Promise.all(slow);
      expect(took).toBeLessThan(200);
    } finally {
      await d.close();
    }
  });

  it("answers aside again after its connection is dropped, as at afk-pg's restart (AFK-6139)", async () => {
    const d = await postgresDriver(url(), { pool: 2 });
    try {
      const pidOf = async () => Number((await aside(() => d.query("SELECT pg_backend_pid() AS pid", []))).rows[0].pid);
      const first = await pidOf();
      await d.query("SELECT pg_terminate_backend($1)", [first]);
      await new Promise((r) => setTimeout(r, 100));
      // The statement that meets the dropped socket may fail; the next is answered on a new connection.
      const again = await pidOf().catch(() => pidOf());
      expect(again).not.toBe(first);
      expect((await aside(() => d.query("SELECT 2 AS lease", []))).rows).toEqual([{ lease: 2 }]);
    } finally {
      await d.close();
    }
  });

  it("ends a statement made aside at the hold's remainder, TTL_MS - RENEW_MS (AFK-6139)", async () => {
    const d = await postgresDriver(url(), { pool: 2 });
    try {
      const started = performance.now();
      await expect(aside(() => d.query(`SELECT pg_sleep(${ASIDE_TIMEOUT_MS / 1000 + 5})`, []))).rejects.toThrow(/statement timeout/);
      expect(performance.now() - started).toBeLessThan(ASIDE_TIMEOUT_MS + 2_000);
    } finally {
      await d.close();
    }
  });
});
