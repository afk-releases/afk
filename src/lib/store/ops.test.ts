import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { DeliveryTargetSpec } from "../domain/releases";
import { openPgDb } from "./connection";
import { makeDeliveries } from "./deliveries";
import { pgliteDriver } from "./driver";
import { runPgMigrations } from "./migrations";
import { MIGRATIONS_DIR } from "./migration-files";
import { makeOps, SESSION_LIFE_DAYS } from "./ops";
import { scanGuard } from "./scan-guard";

/**
 * The Managers tab's ops section reads (AFK-441): which writes to the Ops
 * policy the user accepted, and where the ops manager stopped on the user.
 */

const PRODUCT = "p1";

async function board() {
  const db = openPgDb(() => pgliteDriver(undefined, { pooled: true }), { migrate: runPgMigrations, guard: scanGuard });
  // A board copied from SQLite carries migration 65's time (AFK-653).
  await db.prepare("INSERT INTO settings (key, value) VALUES ('sqlite_migration_65_at', ?)").run("2026-10-01T12:00:00.000Z");
  await db.prepare("INSERT INTO products (id, name, slug) VALUES (?, 'shop', 'shop')").run(PRODUCT);
  return { db, ops: makeOps(db) };
}

describe("opsPolicyAcceptances", () => {
  it("counts the writes since migration 65 parked policy writes on a card, newest first", async () => {
    const { db, ops } = await board();
    await db.prepare(
      `INSERT INTO documents (id, product_id, role_job, title, content, creator_session_id, created_at)
       VALUES ('d1', ?, 'ops_manager', 'Ops policy', '…', 's0', '2026-09-23T08:00:00.000Z')`,
    ).run(PRODUCT);
    const edit = db.prepare("INSERT INTO document_edits (document_id, session_id, kind, at) VALUES ('d1', ?, ?, ?)");
    await edit.run("s1", "edit", "2026-09-29T06:00:00.000Z");
    await edit.run("s2", "edit", "2026-10-01T20:00:00.000Z");
    await edit.run("s3", "move", "2026-10-02T09:00:00.000Z");

    expect(await ops.opsPolicyAcceptances("d1")).toEqual([
      { at: "2026-10-02T09:00:00.000Z", sessionId: "s3", kind: "move" },
      { at: "2026-10-01T20:00:00.000Z", sessionId: "s2", kind: "edit" },
    ]);
  });

  it("counts a creation that a card let through", async () => {
    const { db, ops } = await board();
    await db.prepare(
      `INSERT INTO documents (id, product_id, role_job, title, content, creator_session_id, created_at)
       VALUES ('d2', ?, 'ops_manager', 'Ops policy', '…', 's9', '2026-10-01T13:00:00.000Z')`,
    ).run(PRODUCT);
    expect(await ops.opsPolicyAcceptances("d2")).toEqual([{ at: "2026-10-01T13:00:00.000Z", sessionId: "s9", kind: "create" }]);
  });
});

describe("opsManagerNeedsYou", () => {
  it("lists the needs_you rests of the ops manager's sessions on this product since a time, newest first", async () => {
    const { db, ops } = await board();
    const session = db.prepare(
      "INSERT INTO sessions (id, altitude, attach_id, title, mode, created_at) VALUES (?, 'product', ?, ?, ?, ?)",
    );
    await session.run("o1", PRODUCT, "Release train · 1 Oct", "ops_manager", "2026-10-01T10:00:00.000Z");
    await session.run("o2", PRODUCT, "Expiry · 2 Oct", "ops_manager", "2026-10-02T10:00:00.000Z");
    await session.run("pm", PRODUCT, "Demo", "product_manager", "2026-10-02T11:00:00.000Z");
    const rest = db.prepare("INSERT INTO session_events (session_id, type, payload, created_at) VALUES (?, 'rest', ?, ?)");
    await rest.run("o1", JSON.stringify({ state: "needs_you", line: "Promote 1a2b3c4 during service?" }), "2026-10-01T10:05:00.000Z");
    await rest.run("o1", JSON.stringify({ state: "finished", line: "Promoted" }), "2026-10-01T10:30:00.000Z");
    await rest.run("o2", JSON.stringify({ state: "needs_you", line: "Renew the APNs certificate" }), "2026-10-02T10:05:00.000Z");
    await rest.run("pm", JSON.stringify({ state: "needs_you", line: "not the ops manager" }), "2026-10-02T11:05:00.000Z");

    expect(await ops.opsManagerNeedsYou(PRODUCT, "2026-09-01T00:00:00.000Z")).toEqual([
      { sessionId: "o2", title: "Expiry · 2 Oct", line: "Renew the APNs certificate", at: "2026-10-02T10:05:00.000Z" },
      { sessionId: "o1", title: "Release train · 1 Oct", line: "Promote 1a2b3c4 during service?", at: "2026-10-01T10:05:00.000Z" },
    ]);
    expect((await ops.opsManagerNeedsYou(PRODUCT, "2026-09-01T00:00:00.000Z", 1)).map((r) => r.sessionId)).toEqual(["o2"]);
    expect((await ops.opsManagerNeedsYou(PRODUCT, "2026-10-02T00:00:00.000Z")).map((r) => r.sessionId)).toEqual(["o2"]);
  });

  it("reads no session made more than SESSION_LIFE_DAYS before the window, so it stays bounded as wakes pile up (AFK-5363)", async () => {
    const { db, ops } = await board();
    const session = db.prepare(
      "INSERT INTO sessions (id, altitude, attach_id, title, mode, created_at) VALUES (?, 'product', ?, ?, 'ops_manager', ?)",
    );
    const since = "2026-10-20T00:00:00.000Z";
    const day = 86_400_000;
    const at = (days: number) => new Date(Date.parse(since) - days * day).toISOString();
    await session.run("inside", PRODUCT, "Made a day before the window", at(1));
    await session.run("edge", PRODUCT, "Made at the margin", at(SESSION_LIFE_DAYS));
    await session.run("old", PRODUCT, "Made past the margin", at(SESSION_LIFE_DAYS + 1));
    const rest = db.prepare("INSERT INTO session_events (session_id, type, payload, created_at) VALUES (?, 'rest', ?, ?)");
    for (const [id, hour] of [["inside", 1], ["edge", 2], ["old", 3]] as const) {
      await rest.run(id, JSON.stringify({ state: "needs_you", line: id }), new Date(Date.parse(since) + hour * 3_600_000).toISOString());
    }
    expect((await ops.opsManagerNeedsYou(PRODUCT, since)).map((r) => r.sessionId)).toEqual(["edge", "inside"]);
  });
});

describe("a delivery proposal goes with its target (AFK-6683)", () => {
  const spec = { kind: "terraform-job", repo: "deploy", directory: "terraform", context: "colima", namespace: "afk-terraform", credential: null, health: null } as DeliveryTargetSpec;
  const SHA = "a".repeat(40);

  async function targets() {
    const { db, ops } = await board();
    await db.prepare("INSERT INTO products (id, name, slug) VALUES ('p2', 'mill', 'mill')").run();
    const deliveries = makeDeliveries(db);
    for (const p of [PRODUCT, "p2"]) for (const name of ["stg", "prd"]) await deliveries.putDeliveryTarget(p, name, spec);
    return { db, ops, deliveries };
  }

  it("removing a target removes its proposal, and leaves the same name on another product", async () => {
    const { ops, deliveries } = await targets();
    for (const p of [PRODUCT, "p2"]) expect(await ops.proposeDelivery(p, "stg", SHA)).toBe(true);
    expect(await deliveries.removeDeliveryTarget(PRODUCT, "stg")).toBe(true);
    expect(await ops.listDeliveryProposals(PRODUCT)).toEqual([]);
    expect((await ops.listDeliveryProposals("p2")).map((p) => p.target)).toEqual(["stg"]);
  });

  it("a write that takes targets away takes their proposals too", async () => {
    const { ops, deliveries } = await targets();
    await ops.proposeDelivery(PRODUCT, "stg", SHA);
    await ops.proposeDelivery(PRODUCT, "prd", SHA);
    expect(await deliveries.writeTargetsIf(PRODUCT, [{ name: "stg", was: spec, spec: null }])).toBe(true);
    expect((await ops.listDeliveryProposals(PRODUCT)).map((p) => p.target)).toEqual(["prd"]);
  });

  it("proposes nothing for a target removed after the landing read the list", async () => {
    const { ops, deliveries } = await targets();
    await deliveries.removeDeliveryTarget(PRODUCT, "stg");
    expect(await ops.proposeDelivery(PRODUCT, "stg", SHA)).toBe(false);
    expect(await ops.listDeliveryProposals(PRODUCT)).toEqual([]);
  });

  it("its step clears the proposals already standing for targets that are gone", async () => {
    const { db, ops } = await targets();
    const raw = db.prepare("INSERT INTO delivery_proposals (product_id, target, commit_sha, landed_at) VALUES (?, ?, ?, ?)");
    await raw.run(PRODUCT, "fixture-cell-fence", SHA, "2026-11-11T11:40:00.000Z");
    await raw.run(PRODUCT, "prd", SHA, "2026-11-11T11:41:00.000Z");
    await raw.run("p2", "fixture-cell-fence", SHA, "2026-11-11T11:42:00.000Z");
    await db.exec(readFileSync(path.join(MIGRATIONS_DIR, "20261123105629_delivery-proposals-orphans.sql"), "utf8"));
    expect((await ops.listDeliveryProposals(PRODUCT)).map((p) => p.target)).toEqual(["prd"]);
    expect(await ops.listDeliveryProposals("p2")).toEqual([]);
  });
});
