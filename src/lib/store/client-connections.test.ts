// AFK-9810. Step 20261124160901: every connection a product held moves to
// the client that owns the product, as a connection with one use whose scope
// is its place, AFK-9786's `git` connections among them, its key left where
// it was. A row the release before writes while a delivery rolls is adopted
// the same way, and a use that would be a product's second of a kind is
// dropped rather than failing that release's write.

import { describe, expect, it, vi } from "vitest";
import { PG_MIGRATIONS, runPgMigrations } from "./migrations";
import { pgliteDriver } from "./driver";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const STEP = 20261124160901;
const AT = "2026-11-20T10:00:00.000Z";

/** What the release before writes: a product's connection, by kind, with its place. */
const legacy = (id: string, product: string, kind: string, tool: string, place: string, identity = "service", ref = `secrets/connections/c/${id}.json`) =>
  `INSERT INTO connections (id, product_id, kind, tool, place, public, identity_kind, identity_name, credential_ref, lapses_at, checked_at, issues_seen_at)
   VALUES ('${id}', '${product}', '${kind}', '${tool}', '${place}', false, '${identity}', 'afk', '${ref}', NULL, '${AT}', '${AT}')`;

const SEED = [
  "INSERT INTO clients (id, name, slug) VALUES ('acme', 'Acme', 'acme')",
  "INSERT INTO products (id, name, slug, client_id) VALUES ('pay', 'Payments', 'payments', 'acme')",
  "INSERT INTO products (id, name, slug, client_id) VALUES ('loy', 'Loyalty', 'loyalty', 'acme')",
  legacy("k-gh", "pay", "code", "github", "acme/payments-api, acme/ledger", "app"),
  legacy("k-jira", "pay", "tracker", "jira", "acme.atlassian.net/PAY"),
  legacy("k-wiki", "pay", "wiki", "confluence", "acme.atlassian.net/PAY"),
  legacy("k-git", "loy", "code", "git", "https://gitlab.acme.dev/loyalty/points, https://gitlab.acme.dev/loyalty/web", "unnamed"),
];

describe("connections move to their clients (AFK-9810)", () => {
  it("makes each product's connection its client's, with one use, and leaves its key where it was", async () => {
    const driver = await pgliteDriver();
    await runPgMigrations(driver, PG_MIGRATIONS.filter((m) => m.version < STEP));
    for (const sql of SEED) await driver.query(sql, []);
    await runPgMigrations(driver);

    const rows = (await driver.query("SELECT id, client_id, reach, credential_ref FROM connections ORDER BY id", [])).rows;
    expect(rows).toEqual([
      { id: "k-gh", client_id: "acme", reach: "acme", credential_ref: "secrets/connections/c/k-gh.json" },
      { id: "k-git", client_id: "acme", reach: "https://gitlab.acme.dev", credential_ref: "secrets/connections/c/k-git.json" },
      { id: "k-jira", client_id: "acme", reach: "acme.atlassian.net", credential_ref: "secrets/connections/c/k-jira.json" },
      { id: "k-wiki", client_id: "acme", reach: "acme.atlassian.net", credential_ref: "secrets/connections/c/k-wiki.json" },
    ]);
    const uses = (await driver.query("SELECT id, connection_id, product_id, purpose, scope, issues_seen_at IS NOT NULL AS seen FROM connection_uses ORDER BY id", [])).rows;
    expect(uses).toEqual([
      { id: "k-gh", connection_id: "k-gh", product_id: "pay", purpose: "mirror", scope: "acme/payments-api, acme/ledger", seen: true },
      { id: "k-git", connection_id: "k-git", product_id: "loy", purpose: "mirror", scope: "https://gitlab.acme.dev/loyalty/points, https://gitlab.acme.dev/loyalty/web", seen: true },
      { id: "k-jira", connection_id: "k-jira", product_id: "pay", purpose: "tracker", scope: "acme.atlassian.net/PAY", seen: true },
      { id: "k-wiki", connection_id: "k-wiki", product_id: "pay", purpose: "wiki", scope: "acme.atlassian.net/PAY", seen: true },
    ]);
  });

  it("reads a token's reach on github.com as its owner's URL", async () => {
    const driver = await pgliteDriver();
    await runPgMigrations(driver);
    const reach = (await driver.query("SELECT afk_connection_reach('git', 'https://github.com/acme/api, https://github.com/acme/web') AS r", [])).rows[0];
    expect(reach).toEqual({ r: "https://github.com/acme" });
    const fixture = (await driver.query("SELECT afk_connection_reach('git', 'http://127.0.0.1:4100/acme/api') AS r", [])).rows[0];
    expect(fixture).toEqual({ r: "http://127.0.0.1:4100" });
  });

  it("adopts a row the release before writes after the step, and drops a second use of a kind rather than refusing it", async () => {
    const driver = await pgliteDriver();
    await runPgMigrations(driver);
    for (const sql of SEED.slice(0, 3)) await driver.query(sql, []);
    // The release before, while a delivery rolls.
    await driver.query(legacy("k-late", "pay", "tracker", "jira", "acme.atlassian.net/OPS"), []);
    expect((await driver.query("SELECT client_id, reach FROM connections WHERE id = 'k-late'", [])).rows).toEqual([{ client_id: "acme", reach: "acme.atlassian.net" }]);
    expect((await driver.query("SELECT product_id, purpose, scope FROM connection_uses WHERE connection_id = 'k-late'", [])).rows).toEqual([
      { product_id: "pay", purpose: "tracker", scope: "acme.atlassian.net/OPS" },
    ]);
    // This release's row for the product's tracker stands; the release before writes another.
    await driver.query(
      `INSERT INTO connections (id, client_id, kind, tool, place, reach, identity_kind, identity_name, credential_ref, checked_at) VALUES ('k-new', 'acme', 'tracker', 'jira', 'acme.atlassian.net', 'acme.atlassian.net', 'service', 'afk', 'x', '${AT}')`,
      [],
    );
    await driver.query("DELETE FROM connections WHERE id = 'k-late'", []);
    await driver.query("INSERT INTO connection_uses (id, connection_id, product_id, purpose, scope) VALUES ('u-new', 'k-new', 'pay', 'tracker', 'acme.atlassian.net/PAY')", []);
    await driver.query(legacy("k-older", "pay", "tracker", "jira", "acme.atlassian.net/OLD"), []);
    expect((await driver.query("SELECT id FROM connection_uses WHERE product_id = 'pay' AND purpose = 'tracker'", [])).rows).toEqual([{ id: "u-new" }]);
    // A client's connection has no product, so the release before's reads by product never meet it.
    expect((await driver.query("SELECT id FROM connections WHERE product_id = 'pay' AND kind = 'tracker'", [])).rows).toEqual([{ id: "k-older" }]);
  });
});
