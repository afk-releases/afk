import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { fakePostgres, type FakePostgres } from "./postgres-wire.fixture";

/**
 * A board transaction whose connection Postgres ends (AFK-10799), on a
 * `max: 1` instance as `store/driver.ts` makes each of a board's: `begin`
 * rejects at the close, and the pool reconnects that instance's one
 * connection for the next caller's statement. postgres.js 3.4.9 as published
 * let the callback run on, so its next statement ran on that new session in
 * autocommit, or inside the next caller's transaction (upstream #1248).
 * afk's patch refuses every later statement of the transaction instead.
 */

const realPostgres = process.env.AFK_TEST_STORE === "postgres";

function within<T>(ms: number, p: Promise<T>): Promise<T> {
  return Promise.race([p, new Promise<T>((_, reject) => setTimeout(() => reject(new Error(`no answer in ${ms} ms`)), ms))]);
}

interface Settled {
  value?: unknown;
  error?: string;
}

const settled = (p: Promise<unknown>): Promise<Settled> =>
  p.then(
    (value) => ({ value }),
    (error: Error & { code?: string }) => ({ error: error.code ?? error.message }),
  );

function caught() {
  const thrown: unknown[] = [];
  const onThrow = (error: unknown) => thrown.push(error);
  return { thrown, on: () => process.on("uncaughtException", onThrow), off: () => process.off("uncaughtException", onThrow) };
}

describe("a board transaction whose connection is ended (AFK-10799)", () => {
  let fake: FakePostgres;
  const uncaught = caught();

  beforeEach(async () => {
    fake = await fakePostgres();
    uncaught.thrown.length = 0;
    uncaught.on();
  });

  afterEach(async () => {
    uncaught.off();
    await fake.close();
  });

  it("refuses the transaction's later statements, and sends none of them on the session the next caller opens", async () => {
    const { default: postgres } = await import("postgres");
    const sql = postgres(`postgres://afk@127.0.0.1:${fake.port}/board`, { max: 1, fetch_types: false, onnotice: () => {} });
    const seen: { queued?: Promise<Settled>; after?: Promise<Settled> } = {};
    let callback: () => void = () => {};
    const ran = new Promise<void>((resolve) => (callback = resolve));
    const begun = sql.begin(async (tx) => {
      expect(await tx`select 1`).toEqual([{ n: "1" }]);
      // Another caller's statement waits for the instance's one connection.
      seen.queued = settled(sql`select 2`);
      fake.kill(fake.connections[0]);
      await seen.queued;
      seen.after = settled(Promise.resolve(tx`select 3`).then(() => tx.savepoint((sp) => sp`select 4`)));
      await seen.after;
      callback();
    });
    expect(await within(5_000, settled(begun))).toEqual({ error: "CONNECTION_CLOSED" });
    await within(5_000, ran);
    expect(await seen.queued).toEqual({ value: [{ n: "2" }] });
    expect(await seen.after).toEqual({ error: "CONNECTION_CLOSED" });
    // The session the queued statement opened was sent that statement alone.
    expect(fake.connections.slice(1).map((c) => c.statements)).toEqual([["select 2"]]);
    expect(uncaught.thrown).toEqual([]);
    await sql.end({ timeout: 1 });
  }, 30_000);

  it("answers the next session's first statement, never failing it with the dead session's FATAL", async () => {
    const { default: postgres } = await import("postgres");
    const sql = postgres(`postgres://afk@127.0.0.1:${fake.port}/board`, { max: 1, fetch_types: false, onnotice: () => {} });
    expect(await sql`select 1`).toEqual([{ n: "1" }]);
    expect(await settled(sql`select die`)).toEqual({ error: "CONNECTION_CLOSED" });
    expect(await within(5_000, sql`select 2`)).toEqual([{ n: "2" }]);
    expect(uncaught.thrown).toEqual([]);
    await sql.end({ timeout: 1 });
  }, 30_000);
});

describe.runIf(realPostgres)("a board transaction whose backend is terminated, on a real Postgres (AFK-10799)", () => {
  const url = new URL(process.env.AFK_TEST_PG_URL ?? "postgres://postgres@127.0.0.1:5432/postgres");
  url.searchParams.delete("search_path");
  const table = `afk_close_probe_${randomBytes(4).toString("hex")}`;
  const uncaught = caught();

  beforeEach(() => {
    uncaught.thrown.length = 0;
    uncaught.on();
  });

  afterEach(() => uncaught.off());

  it("commits nothing of the transaction's later statements", async () => {
    const { default: postgres } = await import("postgres");
    const admin = postgres(url.toString(), { max: 1, onnotice: () => {} });
    const sql = postgres(url.toString(), { max: 1, fetch_types: false, onnotice: () => {} });
    try {
      await admin.unsafe(`CREATE TABLE public.${table} (id int PRIMARY KEY)`);
      const seen: { queued?: Promise<Settled>; after?: Promise<Settled> } = {};
      let callback: () => void = () => {};
      const ran = new Promise<void>((resolve) => (callback = resolve));
      const begun = sql.begin(async (tx) => {
        const [{ pid }] = await tx`select pg_backend_pid() as pid`;
        seen.queued = settled(sql`select 2 as n`);
        await admin`select pg_terminate_backend(${pid})`;
        await seen.queued;
        seen.after = settled(Promise.resolve(tx.unsafe(`INSERT INTO public.${table} VALUES (1)`)));
        await seen.after;
        callback();
      });
      expect((await within(5_000, settled(begun))).error).toMatch(/CONNECTION_CLOSED|57P01|ECONNRESET/);
      await within(5_000, ran);
      expect(await seen.queued).toEqual({ value: [{ n: 2 }] });
      expect((await seen.after)?.error).toMatch(/CONNECTION_CLOSED|57P01|ECONNRESET/);
      expect(await admin.unsafe(`SELECT id FROM public.${table}`)).toEqual([]);
      expect(uncaught.thrown).toEqual([]);
    } finally {
      await admin.unsafe(`DROP TABLE IF EXISTS public.${table}`);
      await sql.end({ timeout: 1 });
      await admin.end();
    }
  }, 30_000);
});
