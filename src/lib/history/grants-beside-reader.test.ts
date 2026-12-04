import { describe, expect, it, vi } from "vitest";
import { postgresDriver } from "../store/driver";
import type { Driver } from "../store/driver-types";
import { runPgMigrations } from "../store/migrations";
import { historyGrantsSql } from "./grants";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

/**
 * AFK-12760. The boot's grants, applied again to a schema they already
 * granted, take no lock a reader of `sessions` waits on, nor wait on one a
 * reader holds. Held on a real Postgres alone (`AFK_TEST_STORE=postgres`),
 * the reader on a second connection, since PGlite has one.
 */
const realPostgres = process.env.AFK_TEST_STORE === "postgres";

/** The grants as `grantHistory` applies them: one transaction, each lock waited for 200 ms at most. */
async function grant(tx: Driver, sql: string) {
  await tx.exec("SET LOCAL lock_timeout = '200ms'");
  await tx.exec(sql);
}

async function world() {
  const driver = await postgresDriver(process.env.AFK_TEST_PG_URL ?? "");
  await runPgMigrations(driver);
  const at = (await driver.query("SELECT current_schema() AS schema, current_user AS owner", [])).rows[0] as { schema: string; owner: string };
  for (const role of ["afk_history", "afk_history_client"]) {
    await driver.exec(`DO $$ BEGIN CREATE ROLE ${role}; EXCEPTION WHEN duplicate_object THEN NULL; END $$`);
  }
  const sql = historyGrantsSql({ ...at, platform: "afk_history", scoped: "afk_history_client" });
  // The boot before: the grants as the last one left them.
  await driver.begin((tx) => grant(tx, sql));
  await driver.exec("INSERT INTO sessions (id, altitude, attach_id, title) VALUES ('s-1', 'product', 'p-1', 'a session')");
  // A second process's driver on the same schema, as another reader of the board.
  const reader = await postgresDriver((process.env.AFK_TEST_PG_URL ?? "").replace(/search_path=[^&]*/, `search_path=${at.schema}`));
  return { driver, reader, sql };
}

describe.runIf(realPostgres)("the boot's grants beside a reader of sessions, on a real Postgres", () => {
  it("apply again while a reader's transaction holds sessions, without giving way", async () => {
    const { driver, reader, sql } = await world();
    let read!: () => void;
    const readerDone = reader.begin(async (tx) => {
      expect((await tx.query("SELECT id FROM sessions", [])).rows).toEqual([{ id: "s-1" }]);
      await new Promise<void>((r) => (read = r));
    });
    await vi.waitFor(() => expect(read).toBeTypeOf("function"));
    await driver.begin((tx) => grant(tx, sql));
    read();
    await readerDone;
  });

  it("leave a reader of sessions unqueued while their transaction is open", async () => {
    const { driver, reader, sql } = await world();
    let granted!: () => void;
    let release!: () => void;
    const grantsDone = driver.begin(async (tx) => {
      await grant(tx, sql);
      granted();
      await new Promise<void>((r) => (release = r));
    });
    await new Promise<void>((r) => (granted = r));
    try {
      const rows = await reader.begin(async (tx) => {
        await tx.exec("SET LOCAL lock_timeout = '500ms'");
        return (await tx.query("SELECT id FROM sessions", [])).rows;
      });
      expect(rows).toEqual([{ id: "s-1" }]);
    } finally {
      release();
      await grantsDone;
    }
  });
});
