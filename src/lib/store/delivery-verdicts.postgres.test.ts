import { describe, expect, it, vi } from "vitest";
import { openPgDb } from "./connection";
import { postgresDriver } from "./driver";
import { makeDeliveryVerdicts, type NewDeliveryVerdict } from "./delivery-verdicts";
import { runPgMigrations } from "./migrations";
import { scanGuard } from "./scan-guard";

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

/**
 * One open verdict per judge and change set (AFK-9443). afk's promotion and
 * a session's confirm can ask about an identical change set at once: each
 * reads no row, and each inserts. The open digest's unique index makes the
 * second insert wait on the first and then find its row, so both askers
 * meet one verdict and the judge is asked once.
 *
 * PGlite has one connection, so the two asks never overlap there; this runs
 * on a real Postgres (`AFK_TEST_STORE=postgres`).
 */
const realPostgres = process.env.AFK_TEST_STORE === "postgres";

function open(url: string) {
  const db = openPgDb(() => postgresDriver(url), { migrate: runPgMigrations, guard: scanGuard });
  return { db, verdicts: makeDeliveryVerdicts(db) };
}

const ask = (productId: string, o: Partial<NewDeliveryVerdict> = {}): NewDeliveryVerdict => ({
  productId,
  target: "prd",
  version: "abcdef1234567890",
  deliveryId: "d-session",
  judge: "security_lead",
  digest: "digest-1",
  lines: ["RoleBinding/x in prd: a RoleBinding, which carries the fence"],
  askerJob: "do",
  askerSessionId: "s-do",
  ...o,
});

/** Until a statement matching `like` waits on a lock, as `pg_stat_activity` shows it, never a fixed sleep. */
async function untilWaiting(watch: Awaited<ReturnType<typeof postgresDriver>>, like: string, what: string): Promise<void> {
  for (let i = 0; ; i++) {
    const { rows } = await watch.query("SELECT 1 FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE $1", [like]);
    if (rows.length) return;
    if (i > 200) throw new Error(`${what} never waited on the open verdict's index`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

/** afk's ask, mid-transaction on another connection: its open verdict inserted, not yet committed. */
const AFK_INSERT = `INSERT INTO delivery_verdicts (id, product_id, target, version, delivery_id, judge, digest, lines, asker_job, asker_session_id, asked_at)
  VALUES ($1, $2, 'prd', 'abcdef1234567890', 'd-afk', 'security_lead', 'digest-1', '[]', 'afk_promotion', NULL, now())`;

describe.runIf(realPostgres)("two asks about one change set at once, on a real Postgres", () => {
  it("meets the verdict another connection's ask committed while this one waited", async () => {
    const url = process.env.AFK_TEST_PG_URL ?? "";
    const store = open(url);
    const productId = `verdicts-${Math.random().toString(36).slice(2)}`;
    await store.verdicts.openDeliveryVerdicts(productId);
    const driver = await store.db.driver;
    const watch = await postgresDriver(url);
    let asked: ReturnType<typeof store.verdicts.askDeliveryVerdict> | null = null;
    try {
      await driver.begin(async (tx) => {
        await tx.query(AFK_INSERT, ["v-afk", productId]);
        asked = store.verdicts.askDeliveryVerdict(ask(productId));
        await untilWaiting(watch, "INSERT INTO delivery_verdicts%", "the session's ask");
      });
      const r = await asked!;
      expect(r).toMatchObject({ fresh: false, verdict: { id: "v-afk", deliveryId: "d-session", askerJob: "do" } });
      expect((await store.verdicts.openDeliveryVerdicts(productId)).map((v) => v.id)).toEqual(["v-afk"]);
    } finally {
      await watch.close();
    }
  });

  it("makes its own verdict where the other connection's ask rolled back", async () => {
    const url = process.env.AFK_TEST_PG_URL ?? "";
    const store = open(url);
    const productId = `verdicts-${Math.random().toString(36).slice(2)}`;
    await store.verdicts.openDeliveryVerdicts(productId);
    const driver = await store.db.driver;
    const watch = await postgresDriver(url);
    let asked: ReturnType<typeof store.verdicts.askDeliveryVerdict> | null = null;
    try {
      await driver
        .begin(async (tx) => {
          await tx.query(AFK_INSERT, ["v-afk", productId]);
          asked = store.verdicts.askDeliveryVerdict(ask(productId));
          await untilWaiting(watch, "INSERT INTO delivery_verdicts%", "the session's ask");
          throw new Error("rolled back");
        })
        .catch((e: Error) => expect(e.message).toBe("rolled back"));
      const r = await asked!;
      expect(r.fresh).toBe(true);
      expect((await store.verdicts.openDeliveryVerdicts(productId)).map((v) => v.id)).toEqual([r.verdict.id]);
    } finally {
      await watch.close();
    }
  });

  it("leaves one open verdict, made once, when two asks start together", async () => {
    const store = open(process.env.AFK_TEST_PG_URL ?? "");
    const productId = `verdicts-${Math.random().toString(36).slice(2)}`;
    const [a, b] = await Promise.all([
      store.verdicts.askDeliveryVerdict(ask(productId, { deliveryId: "d-afk", askerJob: "afk_promotion", askerSessionId: null })),
      store.verdicts.askDeliveryVerdict(ask(productId)),
    ]);
    expect([a.fresh, b.fresh].sort()).toEqual([false, true]);
    expect(a.verdict.id).toBe(b.verdict.id);
    expect(await store.verdicts.openDeliveryVerdicts(productId)).toHaveLength(1);
  });
});
