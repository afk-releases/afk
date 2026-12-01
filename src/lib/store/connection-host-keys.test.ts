import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { openConnection, storeOver } from "../store";
import { TEST_DB } from "./test-store";

/**
 * The step that adds deploy keys' host keys and the fixture mark
 * (AFK-9811), its fill run again over connections it never saw: a git
 * connection to this machine, which only an Admin at All clients could make,
 * is marked a fixture, and every other connection is left as it was.
 */
const SQL = readFileSync(path.join(__dirname, "pg-migrations/20261124213540_connection-host-keys.sql"), "utf8");
const FILL = SQL.replace(/--.*$/gm, "").split(";").map((s) => s.trim()).find((s) => s.startsWith("UPDATE"))!;

describe("the fixture mark's fill (AFK-9811)", () => {
  it("marks a git connection to this machine a fixture, and no other", async () => {
    const conn = openConnection(TEST_DB);
    const store = storeOver(conn);
    await conn.db.ready;
    const client = await store.createClient(`Fill ${Math.random()}`);
    const tag = Math.random().toString(36).slice(2, 8);
    const reaches = ["http://127.0.0.1:4100", "ssh://localhost:2222", "http://[::1]", "https://gitlab.acme.dev", "https://github.com/acme", "acme.atlassian.net"];
    for (const [i, reach] of reaches.entries()) {
      await conn.db
        .prepare(
          `INSERT INTO connections (id, client_id, product_id, kind, tool, place, reach, public, identity_kind, identity_name, credential_ref, checked_at)
           VALUES (?, ?, NULL, 'code', ?, ?, ?, false, 'unnamed', 'x', 'ref', statement_timestamp())`,
        )
        .run(`fill-${tag}-${i}`, client.id, reach.includes("atlassian") ? "jira" : "git", reach, reach);
    }
    await conn.db.prepare(FILL).run();
    const rows = (await conn.db.prepare(`SELECT reach, fixture FROM connections WHERE id LIKE ? ORDER BY id`).all(`fill-${tag}-%`)) as { reach: string; fixture: boolean }[];
    expect(rows.map((r) => [r.reach, r.fixture])).toEqual([
      ["http://127.0.0.1:4100", true],
      ["ssh://localhost:2222", true],
      ["http://[::1]", true],
      ["https://gitlab.acme.dev", false],
      ["https://github.com/acme", false],
      ["acme.atlassian.net", false],
    ]);
  });
});
