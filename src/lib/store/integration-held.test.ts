// AFK-10070. Migration 20261126000559: no product keeps an integration, and
// the hub's clock takes down one standing unless its row names a holder. The
// integrations standing as the step runs are held for AFK-10395; a holder
// already there, and a copy's row, are left as they were.

import { describe, expect, it, vi } from "vitest";
import { PG_MIGRATIONS, runPgMigrations } from "./migrations";
import { pgliteDriver } from "./driver";

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

const STEP = 20261126000559;
const AT = "2026-11-25T10:00:00.000Z";

describe("the integrations standing as no product keeps one", () => {
  it("are held for AFK-10395, and nothing else moves", async () => {
    expect(PG_MIGRATIONS.some((m) => m.version === STEP)).toBe(true);
    const driver = await pgliteDriver();
    await runPgMigrations(driver, PG_MIGRATIONS.filter((m) => m.version < STEP));
    await driver.query("INSERT INTO products (id, name, slug, client_id) VALUES ('a', 'Acme', 'acme', 'personal'), ('g', 'Globex', 'globex', 'personal')", []);
    await driver.query(
      `INSERT INTO environments (id, product_id, name, state, sha, updated_at, holder) VALUES
         ('e1', 'a', 'integration', 'deployed', 'aaaaaaa', '${AT}', NULL),
         ('e2', 'g', 'integration', 'failed', 'bbbbbbb', '${AT}', 'todo:AFK-1'),
         ('e3', 'a', 'do-copy-aaaaaaa-96da', 'deployed', 'aaaaaaa', '${AT}', 'session:s1')`,
      [],
    );
    await runPgMigrations(driver);
    const rows = (await driver.query("SELECT id, holder FROM environments ORDER BY id", [])).rows;
    expect(rows).toEqual([
      { id: "e1", holder: "todo:AFK-10395" },
      { id: "e2", holder: "todo:AFK-1" },
      { id: "e3", holder: "session:s1" },
    ]);
  });
});
