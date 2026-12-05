import { describe, expect, it, vi } from "vitest";
import { openPgDb } from "./connection";
import { pgliteDriver, postgresDriver } from "./driver";
import { makeIdentity } from "./identity";
import { runPgMigrations } from "./migrations";
import { makeProducts } from "./products";
import { scanGuard } from "./scan-guard";
import type { LockWatch } from "./test-lock-wait";
import { makeVerifications, type RefusedRule } from "./verifications";
import { BY_HUMAN } from "../domain/todos";

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

/**
 * The rules a change Verify's round refused a pass for (AFK-13126), written
 * by two `record_verify` calls at once. A refusal adds its rules in one
 * UPDATE whose union reads the row it writes, and a pass ends only where the
 * rules are still those it was judged against: so where one call waits on
 * the other's lock on the round's row, only Postgres's recheck once the
 * lock is free makes the second read what the first wrote.
 *
 * PGlite has one connection, so the two writes never overlap there; this
 * runs on a real Postgres (`AFK_TEST_STORE=postgres`).
 */
const realPostgres = process.env.AFK_TEST_STORE === "postgres";

function open(url = process.env.AFK_TEST_PG_URL ?? "") {
  const db = openPgDb(() => (realPostgres ? postgresDriver(url) : pgliteDriver(undefined, { pooled: true })), {
    migrate: runPgMigrations,
    guard: scanGuard,
  });
  return { db, products: makeProducts(db, makeIdentity(db), () => false), verifications: makeVerifications(db) };
}

const TWO_TWO: RefusedRule = { policy: "Verification standard", heading: "2.2 A test that would fail without it" };
const TWO_ELEVEN: RefusedRule = { policy: "Verification standard", heading: "2.11 The documents stay true" };

/** A running change Verify round, and each statement the cases send planned once outside any lock, as the scan guard reads a plan before its first run. */
async function aRound(store: ReturnType<typeof open>): Promise<string> {
  const product = await store.products.createProduct(`Clause race ${Math.random()}`);
  const todo = await store.products.createTodo(product.id, "Change it", BY_HUMAN);
  const v = await store.verifications.createVerification({
    productId: product.id,
    todoId: todo.id,
    doSessionId: "do-session",
    repoName: "app",
    branch: "b",
    headSha: "a".repeat(40),
    patchId: "p",
    messagesId: "m",
    round: 1,
    proof: "p",
    disputes: [],
    rulings: [],
  });
  expect(await store.verifications.startVerification(v.id, "verify-session")).toBe(true);
  await store.verifications.addClauseRefused("no-such-round", [TWO_TWO]);
  await store.verifications.endJudgedPass("no-such-round", [], null, []);
  return v.id;
}

/** Until `n` backends wait behind `holder`, anywhere up their chain of blockers, throwing where `writes` settle first. */
async function untilWaiting(watch: LockWatch, holder: number, n: number, writes: Promise<unknown>): Promise<void> {
  let settled = false;
  const done = () => (settled = true);
  writes.then(done, done);
  for (;;) {
    const { rows } = await watch.query(
      `WITH RECURSIVE behind(pid) AS (
         SELECT pid FROM pg_stat_activity WHERE $1::int = ANY(pg_blocking_pids(pid))
         UNION SELECT a.pid FROM pg_stat_activity a JOIN behind b ON b.pid = ANY(pg_blocking_pids(a.pid)))
       SELECT count(*)::int AS n FROM behind`,
      [holder],
    );
    if (Number(rows[0].n) >= n) return;
    if (settled) throw new Error(`the writes settled without ${n} waiting behind backend ${holder}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

/**
 * `first`, then `second`, each started on a connection of the store's own
 * while a transaction on a connection of the test's own holds the round's
 * row, and let go once both wait: `first` takes the row next, and `second`
 * meets the row it wrote.
 */
async function inTurn<A, B>(store: ReturnType<typeof open>, id: string, first: () => Promise<A>, second: () => Promise<B>): Promise<[A, B]> {
  const { rows } = await (await store.db.driver).query("SELECT current_schema() AS schema", []);
  const url = new URL(process.env.AFK_TEST_PG_URL ?? "");
  url.searchParams.delete("search_path");
  const { default: postgres } = await import("postgres");
  const raw = postgres(url.toString(), { max: 2, connection: { search_path: String(rows[0].schema) } });
  const watch: LockWatch = { query: async (text, params) => ({ rows: await raw.unsafe(text, params as never[]) }) };
  let a: Promise<A> | null = null;
  let b: Promise<B> | null = null;
  try {
    await raw.begin(async (tx) => {
      await tx`SELECT id FROM verifications WHERE id = ${id} FOR UPDATE`;
      const [{ pid }] = await tx`SELECT pg_backend_pid() AS pid`;
      a = first();
      await untilWaiting(watch, Number(pid), 1, a);
      b = second();
      await untilWaiting(watch, Number(pid), 2, Promise.all([a, b]));
    });
  } finally {
    await raw.end();
  }
  return [await a!, await b!];
}

describe.runIf(realPostgres)("a round's refused rules under two calls at once on a real Postgres", () => {
  it("doesn't end a pass judged before a refusal that committed while the pass waited", async () => {
    const store = open();
    const id = await aRound(store);
    const [refused, passed] = await inTurn(
      store,
      id,
      () => store.verifications.addClauseRefused(id, [TWO_TWO]),
      () => store.verifications.endJudgedPass(id, [], "Weighed the diff.", []),
    );
    expect(refused).toBe(true);
    expect(passed).toBe(false);
    const round = (await store.verifications.getVerification(id))!;
    expect(round.state).toBe("running");
    expect(await store.verifications.clauseRefusedOf(id)).toEqual([TWO_TWO]);
  });

  it("keeps both refusals' rules, each once, where the second waited on the first", async () => {
    const store = open();
    const id = await aRound(store);
    await inTurn(
      store,
      id,
      () => store.verifications.addClauseRefused(id, [TWO_ELEVEN, TWO_TWO]),
      () => store.verifications.addClauseRefused(id, [TWO_TWO]),
    );
    expect(await store.verifications.clauseRefusedOf(id)).toEqual([TWO_ELEVEN, TWO_TWO]);
  });
});
