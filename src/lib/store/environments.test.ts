import { describe, expect, it } from "vitest";
import { openStore } from "./index";
import { TEST_DB } from "./test-store";

/**
 * A deploy writes its environment's row only while the row still names the
 * commit it deploys (AFK-7942): a later request re-aims the row at once and
 * queues behind it, and the deploy under way leaves the row to that one.
 */
describe("an environment's row, written at a commit", () => {
  async function deploying(sha: string) {
    const store = openStore(TEST_DB);
    const p = await store.createProduct(`Env ${Math.random().toString(36).slice(2)}`);
    const row = await store.startEnvironmentDeploy(p.id, "integration", { namespace: "ns", sha, requestedBy: "landing" });
    return { store, p, row };
  }

  it("takes a step, images, deployed and failed while the row names the commit, and says it wrote", async () => {
    const { store, p, row } = await deploying("aaa");
    expect(await store.updateEnvironment(row.id, { step: "building", output: "▶ building" }, { onlyAt: "aaa" })).toBe(true);
    expect(await store.getEnvironment(p.id, "integration")).toMatchObject({ state: "deploying", step: "building", output: "▶ building" });
    expect(await store.updateEnvironment(row.id, { images: { web: "web@sha256:1" } }, { onlyAt: "aaa" })).toBe(true);
    expect(await store.updateEnvironment(row.id, { state: "deployed", output: "✓ runs aaa" }, { onlyAt: "aaa" })).toBe(true);
    const deployed = await store.getEnvironment(p.id, "integration");
    expect(deployed).toMatchObject({ state: "deployed", sha: "aaa", images: { web: "web@sha256:1" }, output: "✓ runs aaa", step: null });
    expect(deployed?.deployedAt).toBeTruthy();
    expect(await store.updateEnvironment(row.id, { state: "failed", output: "✗ boom" }, { onlyAt: "aaa" })).toBe(true);
    expect((await store.getEnvironment(p.id, "integration"))?.state).toBe("failed");
  });

  it("writes none of them once a later request has re-aimed the row at another commit, and says it wrote nothing", async () => {
    const { store, p, row } = await deploying("aaa");
    await store.startEnvironmentDeploy(p.id, "integration", { namespace: "ns", sha: "bbb", requestedBy: "copy" });
    for (const patch of [{ step: "building", output: "▶ building" }, { images: { web: "web@sha256:1" } }, { state: "deployed" as const, output: "✓ runs aaa" }, { state: "failed" as const, output: "✗ boom" }]) {
      expect(await store.updateEnvironment(row.id, patch, { onlyAt: "aaa" })).toBe(false);
    }
    const now = await store.getEnvironment(p.id, "integration");
    expect(now).toMatchObject({ id: row.id, sha: "bbb", state: "deploying", step: null, output: null, images: {}, deployedAt: null });
  });

  it("writes as before without a commit to hold to, whatever the row names", async () => {
    const { store, p, row } = await deploying("aaa");
    await store.startEnvironmentDeploy(p.id, "integration", { namespace: "ns", sha: "bbb", requestedBy: "copy" });
    expect(await store.updateEnvironment(row.id, { state: "stopped" })).toBe(true);
    expect(await store.getEnvironment(p.id, "integration")).toMatchObject({ sha: "bbb", state: "stopped" });
    expect(await store.updateEnvironment("no-such-row", { state: "stopped" })).toBe(false);
  });
});
