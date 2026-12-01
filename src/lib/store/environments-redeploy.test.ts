import { describe, expect, it } from "vitest";
import { openConnection, storeOver } from "./index";
import { TEST_DB } from "./test-store";

/**
 * A deploy that must run again at the commit the deploy ahead of it ended at
 * (AFK-9213): `redeployEnvironment` writes the row deploying only while it
 * still names that commit and is neither deploying nor stopped.
 */
describe("writing an environment deploying again", () => {
  it("writes an ended row at its commit, and leaves a stopped row, one at another commit and one already deploying", async () => {
    const store = storeOver(openConnection(TEST_DB));
    const client = await store.createClient(`Redeploy ${Math.random().toString(36).slice(2)}`);
    const product = await store.createProduct("Widget", { clientId: client.id });
    const row = await store.startEnvironmentDeploy(product.id, "integration", { namespace: "ns", sha: "aaa", requestedBy: "main" });

    // Already deploying: the deploy that holds it runs.
    expect(await store.redeployEnvironment(row.id, "aaa")).toBe(false);

    for (const ended of ["deployed", "failed", "interrupted"] as const) {
      await store.updateEnvironment(row.id, { state: ended, step: "▶ installing", output: "✓ integration runs aaa" });
      expect(await store.redeployEnvironment(row.id, "aaa")).toBe(true);
      expect(await store.getEnvironment(product.id, "integration")).toMatchObject({ state: "deploying", sha: "aaa", step: null, output: null });
    }

    await store.updateEnvironment(row.id, { state: "stopped" });
    expect(await store.redeployEnvironment(row.id, "aaa")).toBe(false);
    expect((await store.getEnvironment(product.id, "integration"))?.state).toBe("stopped");

    await store.startEnvironmentDeploy(product.id, "integration", { namespace: "ns", sha: "bbb", requestedBy: "main" });
    await store.updateEnvironment(row.id, { state: "deployed", output: "✓ integration runs bbb" });
    expect(await store.redeployEnvironment(row.id, "aaa")).toBe(false);
    expect(await store.getEnvironment(product.id, "integration")).toMatchObject({ state: "deployed", sha: "bbb", output: "✓ integration runs bbb" });
  });
});
