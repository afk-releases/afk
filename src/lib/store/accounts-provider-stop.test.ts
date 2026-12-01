import { describe, expect, it, vi } from "vitest";
import { openStore } from "./index";
import { openPgDb } from "./connection";
import { pgliteDriver, postgresDriver } from "./driver";
import { makeAccounts } from "./accounts";
import { runPgMigrations } from "./migrations";
import { scanGuard } from "./scan-guard";
import { type LockWatch } from "./test-lock-wait";
import { TEST_DB } from "./test-store";

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

/**
 * A provider's money stop (AFK-840) is stamped once, and one that stopped
 * standing at the time its words named is stamped over once, compare-and-set
 * on its `at`, so two refusals at once write and push once (AFK-11829).
 */
describe("a provider's stop on an account", () => {
  it("stamps once, and stamps a lapsed one over once", async () => {
    const store = openStore(TEST_DB);
    const own = await store.createAccount(`Fixture API ${Math.random()}`, "/tokens/api.token", { provider: "anthropic" });
    expect(await store.markProviderStop(own.id, "You will regain access on 2026-01-01 at 00:00 UTC.")).toBe(true);
    expect(await store.markProviderStop(own.id, "again")).toBe(false);
    const lapsed = (await store.getAccount(own.id))!.providerStop!;
    expect(lapsed.reason).toBe("You will regain access on 2026-01-01 at 00:00 UTC.");
    expect(await store.markProviderStop(own.id, "next month", lapsed.at)).toBe(true);
    expect(await store.markProviderStop(own.id, "a second session at once", lapsed.at)).toBe(false);
    expect((await store.getAccount(own.id))!.providerStop!.reason).toBe("next month");
    await store.clearProviderStop(own.id);
    expect((await store.getAccount(own.id))!.providerStop).toBeNull();
  });
});

/*
 * Two sessions refused at once each try the stamp on their own connection.
 * Only Postgres's recheck of the WHERE once the row lock is free makes the
 * second see the first's stamp and write nothing; PGlite has one connection,
 * so this runs on a real Postgres (`AFK_TEST_STORE=postgres`).
 */
const realPostgres = process.env.AFK_TEST_STORE === "postgres";

function open(url = process.env.AFK_TEST_PG_URL ?? "") {
  const db = openPgDb(() => (realPostgres ? postgresDriver(url) : pgliteDriver(undefined, { pooled: true })), { migrate: runPgMigrations, guard: scanGuard });
  return { db, accounts: makeAccounts(db) };
}

/**
 * Until `n` backends wait on a lock behind the backend `holder`, throwing
 * where `waiters` settle first: the first
 * waits on `holder` itself, and the next on the first's lock on the row, so a
 * waiter counts where `holder` is anywhere up its chain of blockers.
 */
async function untilWaiting(watch: LockWatch, holder: number, n: number, waiters: Promise<unknown>): Promise<void> {
  let settled = false;
  const done = () => (settled = true);
  waiters.then(done, done);
  for (;;) {
    const { rows } = await watch.query(
      `WITH RECURSIVE behind(pid) AS (
         SELECT pid FROM pg_stat_activity WHERE $1::int = ANY(pg_blocking_pids(pid))
         UNION SELECT a.pid FROM pg_stat_activity a JOIN behind b ON b.pid = ANY(pg_blocking_pids(a.pid)))
       SELECT count(*)::int AS n FROM behind`,
      [holder],
    );
    if (Number(rows[0].n) >= n) return;
    if (settled) throw new Error(`the stamps settled without ${n} waiting behind backend ${holder}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

/**
 * Two stamps at once from the store, on its two connections, both held
 * behind a lock on the account's row that a connection of the test's own
 * takes, until both wait: how many wrote, and the reason that stands.
 */
async function twoAtOnce(lapsed: (store: ReturnType<typeof open>, id: string) => Promise<string | null>) {
  const store = open();
  const own = await store.accounts.createAccount(`Fixture API ${Math.random()}`, "/tokens/api.token", { provider: "anthropic" });
  const at = await lapsed(store, own.id);
  // The scan guard reads the statement's plan before its first run: done here, outside the lock.
  await store.accounts.markProviderStop("no-such-account", "warm", null);
  const { rows } = await (await store.db.driver).query("SELECT current_schema() AS schema", []);
  const url = new URL(process.env.AFK_TEST_PG_URL ?? "");
  url.searchParams.delete("search_path");
  const { default: postgres } = await import("postgres");
  const raw = postgres(url.toString(), { max: 2, connection: { search_path: String(rows[0].schema) } });
  const watch: LockWatch = { query: async (text, params) => ({ rows: await raw.unsafe(text, params as never[]) }) };
  let both: Promise<boolean[]> | null = null;
  try {
    await raw.begin(async (tx) => {
      await tx`SELECT id FROM accounts WHERE id = ${own.id} FOR UPDATE`;
      const [{ pid }] = await tx`SELECT pg_backend_pid() AS pid`;
      both = Promise.all([store.accounts.markProviderStop(own.id, "first", at), store.accounts.markProviderStop(own.id, "second", at)]);
      await untilWaiting(watch, Number(pid), 2, both);
    });
  } finally {
    await raw.end();
  }
  const wrote = (await both!).filter(Boolean).length;
  return { wrote, reason: (await store.accounts.getAccount(own.id))!.providerStop!.reason };
}

describe.runIf(realPostgres)("two refusals at once on a real Postgres", () => {
  it("stamps an unstamped account once", async () => {
    const { wrote, reason } = await twoAtOnce(async () => null);
    expect(wrote).toBe(1);
    expect(["first", "second"]).toContain(reason);
  });

  it("stamps over a lapsed stop once", async () => {
    const { wrote, reason } = await twoAtOnce(async (store, id) => {
      await store.accounts.markProviderStop(id, "You will regain access on 2026-01-01 at 00:00 UTC.");
      return (await store.accounts.getAccount(id))!.providerStop!.at;
    });
    expect(wrote).toBe(1);
    expect(["first", "second"]).toContain(reason);
  });
});
