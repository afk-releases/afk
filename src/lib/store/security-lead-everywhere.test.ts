import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { openConnection, storeOver } from "../store";
import { TEST_DB } from "./test-store";

/**
 * The step that switches the Security lead on for every active product
 * (AFK-2864), run again over a store holding products its own run never saw.
 */
const SQL = readFileSync(path.join(__dirname, "pg-migrations/20261028052941_security-lead-everywhere.sql"), "utf8");

async function step(conn: ReturnType<typeof openConnection>) {
  for (const statement of SQL.replace(/--.*$/gm, "").split(";").map((s) => s.trim()).filter(Boolean)) {
    await conn.db.prepare(statement).run();
  }
}

describe("the Security lead on every active product (AFK-2864)", () => {
  it("switches it on, weekly, only where an active product lacks it, and dates each first pass four hours apart", async () => {
    const conn = openConnection(TEST_DB);
    const store = storeOver(conn);
    await conn.db.ready;
    const bare = await store.createProduct(`Bare ${Math.random()}`);
    const later = await store.createProduct(`Later ${Math.random()}`);
    const led = await store.createProduct(`Led ${Math.random()}`);
    await store.setProductRole(led.id, "security_lead", true);
    await store.updateProduct(led.id, { securityPassIntervalDays: 3 });
    const ledSince = await store.roleEnabledAt(led.id, "security_lead");
    const archived = await store.createProduct(`Archived ${Math.random()}`);
    await store.setProductStatus(archived.id, "archived");

    await step(conn);

    for (const p of [bare, later]) {
      const after = (await store.getProduct(p.id))!;
      expect(after.rolesOn).toContain("security_lead");
      expect(after.securityPassIntervalDays).toBe(7);
    }
    const gap = Date.parse((await store.roleEnabledAt(later.id, "security_lead"))!) - Date.parse((await store.roleEnabledAt(bare.id, "security_lead"))!);
    expect(gap).toBe(4 * 60 * 60 * 1000);
    expect((await store.getProduct(led.id))!.securityPassIntervalDays).toBe(3);
    expect(await store.roleEnabledAt(led.id, "security_lead")).toBe(ledSince);
    expect((await store.getProduct(archived.id))!.rolesOn).toEqual([]);
    expect((await store.getProduct(archived.id))!.securityPassIntervalDays).toBeNull();

    // Again, it changes nothing.
    const before = await store.roleEnabledAt(later.id, "security_lead");
    await step(conn);
    expect(await store.roleEnabledAt(later.id, "security_lead")).toBe(before);
    expect((await store.getProduct(archived.id))!.rolesOn).toEqual([]);
  });
});
