import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { fakePostgres, type FakePostgres } from "../store/postgres-wire.fixture";
import { historyTarget } from "./pools";

/**
 * query_history's pool once afk-pg's replica ends one of its connections in
 * the middle of a call (AFK-10799), as `FATAL 40001 terminating connection
 * due to conflict with recovery` does: the call in flight fails, the next
 * calls on the same pool answer, each with its own rows, and nothing throws
 * outside a promise. postgres.js 3.4.9 as published threw a TypeError from a
 * write on the closed socket and kept the dead write's timer, so every later
 * connect on that connection sent no startup and waited out connect_timeout's
 * 30 s.
 */

const realPostgres = process.env.AFK_TEST_STORE === "postgres";
const g = globalThis as unknown as { __afkHistoryPools?: Map<string, unknown> };

/** One call as query_history makes it: a SET LOCAL line, then a cursor. */
async function read(statement: string): Promise<string[]> {
  const target = await historyTarget("platform")!;
  return target.connection.readOnly(async (tx) => {
    await tx.exec("SET LOCAL statement_timeout = '10s'");
    const rows: string[] = [];
    for await (const batch of tx.cursor(statement, 100)) for (const row of batch) rows.push(String(row.n));
    return rows;
  });
}

/** Fails where the call hasn't settled in `ms`, as one waiting out connect_timeout would. */
function within<T>(ms: number, p: Promise<T>): Promise<T> {
  return Promise.race([p, new Promise<T>((_, reject) => setTimeout(() => reject(new Error(`no answer in ${ms} ms`)), ms))]);
}

const turn = () => new Promise((resolve) => setTimeout(resolve, 50));

function caught() {
  const thrown: unknown[] = [];
  const onThrow = (error: unknown) => thrown.push(error);
  return {
    thrown,
    on: () => process.on("uncaughtException", onThrow),
    off: () => process.off("uncaughtException", onThrow),
  };
}

describe("query_history's pool after the replica ends a connection (AFK-10799)", () => {
  let fake: FakePostgres;
  const uncaught = caught();

  beforeEach(async () => {
    fake = await fakePostgres();
    uncaught.thrown.length = 0;
    g.__afkHistoryPools?.clear();
    process.env.AFK_HISTORY_DB = `postgres://afk_history@127.0.0.1:${fake.port}/board`;
    uncaught.on();
  });

  afterEach(async () => {
    uncaught.off();
    delete process.env.AFK_HISTORY_DB;
    g.__afkHistoryPools?.clear();
    await fake.close();
  });

  it("fails the call in flight, answers the next ones with their own rows, and throws nothing outside a promise", async () => {
    // Both of the pool's connections open, then each is ended mid-call.
    expect(await Promise.all([read("select 1"), read("select 2")])).toEqual([["1"], ["2"]]);
    for (let i = 0; i < 2; i++) await expect(within(5_000, read("select die"))).rejects.toThrow(/conflict with recovery|CONNECTION_CLOSED/);
    await turn();
    // Well under connect_timeout's 30 s: a startup the dead write held back
    // would wait out all of it.
    expect(await within(5_000, Promise.all([read("select 3"), read("select 4")]))).toEqual([["3"], ["4"]]);
    expect(await within(5_000, read("select 5"))).toEqual(["5"]);
    expect(uncaught.thrown).toEqual([]);
    // Each connection made after the kills was sent only its own calls.
    const after = fake.connections.slice(2).flatMap((c) => c.statements);
    expect(after.filter((s) => /rollback|die/i.test(s))).toEqual([]);
  }, 30_000);
});

describe.runIf(realPostgres)("query_history's pool after Postgres ends a connection, on a real Postgres (AFK-10799)", () => {
  const uncaught = caught();
  const url = new URL(process.env.AFK_TEST_PG_URL ?? "postgres://postgres@127.0.0.1:5432/postgres");
  url.searchParams.delete("search_path");

  beforeEach(() => {
    uncaught.thrown.length = 0;
    g.__afkHistoryPools?.clear();
    process.env.AFK_HISTORY_DB = url.toString();
    uncaught.on();
  });

  afterEach(() => {
    uncaught.off();
    delete process.env.AFK_HISTORY_DB;
    g.__afkHistoryPools?.clear();
  });

  it("fails the call whose backend is terminated, and the next calls answer", async () => {
    const { default: postgres } = await import("postgres");
    const admin = postgres(url.toString(), { max: 1, onnotice: () => {} });
    try {
      const target = await historyTarget("platform")!;
      const call = target.connection.readOnly(async (tx) => {
        let pid = "";
        for await (const batch of tx.cursor("select pg_backend_pid()::text as n", 1)) pid = String(batch[0].n);
        await admin.unsafe(`select pg_terminate_backend(${Number(pid)})`);
        await turn();
        await tx.exec("select 1");
      });
      await expect(within(5_000, call)).rejects.toThrow();
      await turn();
      expect(await within(5_000, Promise.all([read("select 3::text as n"), read("select 4::text as n")]))).toEqual([["3"], ["4"]]);
      expect(uncaught.thrown).toEqual([]);
    } finally {
      await admin.end();
    }
  }, 30_000);
});
