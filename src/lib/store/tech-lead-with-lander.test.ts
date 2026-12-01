import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { openConnection, storeOver } from "../store";
import { TEST_DB } from "./test-store";

/**
 * The step that switches the tech lead on for every active product with a
 * lander (AFK-3330), run again over a store holding products its own run
 * never saw.
 */
const SQL = readFileSync(path.join(__dirname, "pg-migrations/20261029225345_tech-lead-with-lander.sql"), "utf8");

async function step(conn: ReturnType<typeof openConnection>) {
  for (const statement of SQL.replace(/--.*$/gm, "").split(";").map((s) => s.trim()).filter(Boolean)) {
    await conn.db.prepare(statement).run();
  }
}

describe("the tech lead wherever there's a lander (AFK-3330)", () => {
  it("switches it on, weekly, only where an active product with a lander lacks it, and dates each first pass four hours apart", async () => {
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
    const byCommits = await landed("By commits");
    await store.updateProduct(byCommits.id, { archPassIntervalCommits: 50 });
    const led = await landed("Led");
    await store.setProductRole(led.id, "tech_lead", true);
    await store.updateProduct(led.id, { archPassIntervalDays: 3 });
    const ledSince = await store.roleEnabledAt(led.id, "tech_lead");
    const noLander = await store.createProduct(`No lander ${Math.random()}`);
    await store.createProductRepo(noLander.id, "app", { remoteUrl: "https://example.com/app.git" });
    const archivedRepo = await landed("Archived repo");
    await store.createProductRepo(archivedRepo.id, "web", { remoteUrl: "https://example.com/web.git" });
    await store.setProductRepoArchived(archivedRepo.id, "app", true);
    const archived = await landed("Archived");
    await store.setProductStatus(archived.id, "archived");

    await step(conn);

    for (const p of [first, second]) {
      const after = (await store.getProduct(p.id))!;
      expect(after.rolesOn).toContain("tech_lead");
      expect(after.archPassIntervalDays).toBe(7);
    }
    const gap = Date.parse((await store.roleEnabledAt(second.id, "tech_lead"))!) - Date.parse((await store.roleEnabledAt(first.id, "tech_lead"))!);
    expect(gap).toBe(4 * 60 * 60 * 1000);
    const commits = (await store.getProduct(byCommits.id))!;
    expect(commits.rolesOn).toContain("tech_lead");
    expect([commits.archPassIntervalDays, commits.archPassIntervalCommits]).toEqual([null, 50]);
    expect((await store.getProduct(led.id))!.archPassIntervalDays).toBe(3);
    expect(await store.roleEnabledAt(led.id, "tech_lead")).toBe(ledSince);
    for (const p of [noLander, archivedRepo, archived]) {
      const after = (await store.getProduct(p.id))!;
      expect(after.rolesOn).toEqual([]);
      expect(after.archPassIntervalDays).toBeNull();
    }

    // Again, it changes nothing.
    const before = await store.roleEnabledAt(second.id, "tech_lead");
    await step(conn);
    expect(await store.roleEnabledAt(second.id, "tech_lead")).toBe(before);
    expect((await store.getProduct(archived.id))!.rolesOn).toEqual([]);
  });
});
