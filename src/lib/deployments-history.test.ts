import { describe, expect, it, vi } from "vitest";

/**
 * Deployments' History past a page of moves (AFK-8984): it reads the newest
 * `HISTORY_MOVES`, says whether older ones follow, and a look asking for
 * more pages (Show older's `moves`) reaches them, to the first.
 */
vi.hoisted(() => {
  const fs = require("node:fs");
  const p = require("node:path");
  process.env.AFK_HOME = fs.mkdtempSync(p.join(require("node:os").tmpdir(), "afk-deployments-history-"));
});
// What each place runs is Releases' kept reading, which nothing here needs.
vi.mock("./releases-read", async (actual) => ({ ...(await actual<typeof import("./releases-read")>()), releasesNow: async () => null }));

const db = { ...(await import("./store/bound/deliveries")), ...(await import("./store/bound/products")), ...(await import("./store/bound/connection")) };
const { readDeployments, HISTORY_MOVES } = await import("./deployments-read");
const { historyMovesAsked } = await import("./domain/deployments");

describe("History's moves past a page (AFK-8984)", () => {
  it("says older moves follow, and a look asking for more pages reaches them all", async () => {
    const p = await db.createProduct(`History ${Math.random().toString(36).slice(2)}`);
    await db.createProductRepo(p.id, "deploy");
    await db.putDeliveryTarget(p.id, "stg", { kind: "helm", repo: "deploy", script: "deploy/install.sh", context: "fixture", credential: "unused", health: null });
    const n = HISTORY_MOVES * 2 + 50;
    await db.connection.db
      .prepare(
        `INSERT INTO deliveries (id, product_id, target, version, state, changes, change_text, pins, created_at)
         SELECT 'd-' || ? || '-' || i, ?, 'stg', lpad(i::text, 40, '0'), 'delivered', '[]', '', '{}', timestamptz '2026-10-01T00:00:00Z' + i * interval '1 minute'
           FROM generate_series(1, ?) AS i`,
      )
      .run(p.id, p.id, n);
    const read = async (moves: string | null) => {
      const got = await readDeployments(p.id, null, historyMovesAsked(moves));
      return got && "history" in got ? got : null;
    };
    const first = (await read(null))!;
    expect(first.history).toHaveLength(HISTORY_MOVES);
    expect(first.historyMore).toBe(true);
    const second = (await read(String(HISTORY_MOVES * 2)))!;
    expect(second.history).toHaveLength(HISTORY_MOVES * 2);
    expect(second.historyMore).toBe(true);
    const all = (await read(String(HISTORY_MOVES * 3)))!;
    expect(all.history).toHaveLength(n);
    expect(all.historyMore).toBe(false);
    expect(all.history.at(-1)!.version).toBe("1".padStart(40, "0"));
  });

  it("asks a whole number of pages, at least one, whatever a look sends", () => {
    expect([null, "", "nope", "-5", "12", String(HISTORY_MOVES), "1e20", "Infinity"].map(historyMovesAsked)).toEqual(Array(8).fill(HISTORY_MOVES));
    expect(historyMovesAsked(String(HISTORY_MOVES + 1))).toBe(HISTORY_MOVES * 2);
  });
});
