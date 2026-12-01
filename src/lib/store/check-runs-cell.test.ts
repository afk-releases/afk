import { readFileSync } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { openConnection, storeOver } from "../store";
import { TEST_DB } from "./test-store";

/**
 * AFK-11427's step, its fill run again over runs it never saw: an ended
 * cell run since its client's `cell_since` takes the client's cell, one
 * before it the cell the client was released from within a minute of that
 * move, and anything else stays unknown.
 */
const SQL = readFileSync(path.join(__dirname, "pg-migrations/20261129173348_check-runs-cell.sql"), "utf8");

describe("each ended cell run's cell, filled from the latest move (AFK-11427)", () => {
  it("fills the cell a run ran in where the store knows it, and leaves the rest unknown", async () => {
    const conn = openConnection(TEST_DB);
    const store = storeOver(conn);
    await conn.db.ready;
    const sql = (text: string, ...args: unknown[]) => conn.db.prepare(text).run(...args);
    const tag = randomUUID().slice(0, 6);
    const [a, z] = [await store.addCell(`cell-a-${tag}`, "Cell A"), await store.addCell(`cell-z-${tag}`, "Cell Z")];
    const MOVE = "2026-11-27T13:12:42.702Z";

    // Moved from A to Z at MOVE, released from A 5 ms later, as `clientMoved` writes it.
    const moved = await store.createClient(`Moved ${tag}`);
    await store.updateClient(moved.id, { cellId: z.id });
    await store.releaseFromCell(a.id, moved.id);
    await sql("UPDATE clients SET cell_since = ? WHERE id = ?", MOVE, moved.id);
    await sql("UPDATE cell_releases SET released_at = ? WHERE client_id = ?", "2026-11-27T13:12:42.707Z", moved.id);
    // In A since its step stamped it, released from Z long before: nothing says where its earlier runs ran.
    const stayed = await store.createClient(`Stayed ${tag}`);
    await store.updateClient(stayed.id, { cellId: a.id });
    await store.releaseFromCell(z.id, stayed.id);
    await sql("UPDATE clients SET cell_since = ? WHERE id = ?", "2026-10-30T20:10:44.552Z", stayed.id);
    await sql("UPDATE cell_releases SET released_at = ? WHERE client_id = ?", "2026-10-01T00:00:00.000Z", stayed.id);

    const shop = await store.createProduct(`Shop ${tag}`, { clientId: moved.id });
    const other = await store.createProduct(`Other ${tag}`, { clientId: stayed.id });
    // Each row as the release before writes it, with no cell.
    const run = async (productId: string, started: string, o: { place?: string; ended?: boolean } = {}) => {
      const id = randomUUID();
      await sql(
        `INSERT INTO check_runs (id, product_id, repo_name, landing_id, name, kind, sha, state, started_at, ended_at, place)
         VALUES (?, ?, 'app', NULL, 'suite', 'land', 'abc', ?, ?, ?, ?)`,
        id, productId, o.ended === false ? "running" : "passed", started, o.ended === false ? null : new Date(Date.parse(started) + 60_000).toISOString(), o.place ?? "cell",
      );
      return id;
    };
    const before = await run(shop.id, "2026-11-20T00:00:00.000Z");
    const straddled = await run(shop.id, "2026-11-27T13:00:00.000Z");
    const after = await run(shop.id, "2026-11-28T00:00:00.000Z");
    const running = await run(shop.id, "2026-11-28T01:00:00.000Z", { ended: false });
    const mac = await run(shop.id, "2026-11-28T02:00:00.000Z", { place: "mac" });
    const since = await run(other.id, "2026-11-20T00:00:00.000Z");
    const older = await run(other.id, "2026-10-20T00:00:00.000Z");

    const steps = SQL.replace(/--.*$/gm, "").split(";").map((s) => s.trim()).filter(Boolean);
    expect(steps[0]).toMatch(/^ALTER TABLE check_runs ADD COLUMN cell_id/);
    for (const statement of steps.slice(1)) await conn.db.prepare(statement).run();

    const cellOf = async (id: string) => ((await conn.db.prepare("SELECT cell_id FROM check_runs WHERE id = ?").get(id)) as { cell_id: string | null }).cell_id;
    expect(await cellOf(before)).toBe(a.id);
    expect(await cellOf(straddled)).toBe(a.id);
    expect(await cellOf(after)).toBe(z.id);
    expect(await cellOf(running)).toBeNull();
    expect(await cellOf(mac)).toBeNull();
    expect(await cellOf(since)).toBe(a.id);
    expect(await cellOf(older)).toBeNull();
  });
});
