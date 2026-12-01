import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { openConnection, storeOver } from "../store";
import { TEST_DB } from "./test-store";

/**
 * The step that switches the architect on for every active product with a
 * lander (AFK-3331), run again over a store holding products its own run
 * never saw.
 */
const SQL = readFileSync(path.join(__dirname, "pg-migrations/20261029231721_architect-with-lander.sql"), "utf8");

async function step(conn: ReturnType<typeof openConnection>) {
  for (const statement of SQL.replace(/--.*$/gm, "").split(";").map((s) => s.trim()).filter(Boolean)) {
    await conn.db.prepare(statement).run();
  }
}

describe("the architect wherever there's a lander (AFK-3331)", () => {
  it("switches it on only where an active product with a lander lacks it, dating each four hours apart from two hours on", async () => {
    const conn = openConnection(TEST_DB);
    const store = storeOver(conn);
    await conn.db.ready;
    const landed = async (name: string) => {
      const p = await store.createProduct(`${name} ${Math.random()}`);
      await store.createProductRepo(p.id, "app", { remoteUrl: "https://example.com/app.git" });
      await store.updateProductRepo(p.id, "app", { lander: true });
      return p;
    };
    const first = await landed("First");
    const second = await landed("Second");
    const drawn = await landed("Drawn");
    await store.setProductRole(drawn.id, "architect", true);
    const drawnSince = await store.roleEnabledAt(drawn.id, "architect");
    const noLander = await store.createProduct(`No lander ${Math.random()}`);
    await store.createProductRepo(noLander.id, "app", { remoteUrl: "https://example.com/app.git" });
    const archivedRepo = await landed("Archived repo");
    await store.createProductRepo(archivedRepo.id, "web", { remoteUrl: "https://example.com/web.git" });
    await store.setProductRepoArchived(archivedRepo.id, "app", true);
    const archived = await landed("Archived");
    await store.setProductStatus(archived.id, "archived");

    const before = Date.now();
    await step(conn);

    for (const p of [first, second]) expect((await store.getProduct(p.id))!.rolesOn).toContain("architect");
    const at = async (id: string) => Date.parse((await store.roleEnabledAt(id, "architect"))!);
    // The run's products are numbered over the whole store, so the first of ours is two hours plus some turns of four ahead.
    expect((await at(first.id)) - before).toBeGreaterThanOrEqual(2 * 60 * 60 * 1000 - 5000);
    expect((await at(second.id)) - (await at(first.id))).toBe(4 * 60 * 60 * 1000);
    expect(await store.roleEnabledAt(drawn.id, "architect")).toBe(drawnSince);
    for (const p of [noLander, archivedRepo, archived]) expect((await store.getProduct(p.id))!.rolesOn).toEqual([]);

    // Again, it changes nothing.
    const again = await store.roleEnabledAt(second.id, "architect");
    await step(conn);
    expect(await store.roleEnabledAt(second.id, "architect")).toBe(again);
  });
});
