import { describe, expect, it } from "vitest";
import { openStore } from "./index";
import { TEST_DB } from "./test-store";

describe("agent images (AFK-641)", () => {
  it("records a build by its inputs, and finds the newest built one", async () => {
    const store = openStore(TEST_DB);
    const a = await store.startImageBuild({ kind: "runner", inputs: "sha-a", sha: "sha-a", repository: "afk/runner" });
    expect(a).toMatchObject({ kind: "runner", productId: null, repoName: null, name: "", state: "building", digest: null });
    expect((await store.imageOfInputs({ kind: "runner" }, "sha-a"))?.id).toBe(a.id);
    expect(await store.latestImage({ kind: "runner" })).toBeNull();

    await store.finishImageBuild(a.id, { state: "built", digest: "sha256:aaa", detail: { commit: "sha-a" }, output: "ok" });
    const b = await store.startImageBuild({ kind: "runner", inputs: "sha-b", sha: "sha-b", repository: "afk/runner" });
    await store.finishImageBuild(b.id, { state: "failed", output: "boom" });

    const latest = await store.latestImage({ kind: "runner" });
    expect(latest).toMatchObject({ id: a.id, digest: "sha256:aaa", detail: { commit: "sha-a" }, state: "built" });
    expect((await store.imageOfInputs({ kind: "runner" }, "sha-b"))?.state).toBe("failed");
    expect(await store.imageOfInputs({ kind: "default" }, "sha-a")).toBeNull();
  });

  it("keeps a product's toolchain and services apart by repo and name, and interrupts what was building", async () => {
    const store = openStore(TEST_DB);
    const p = await store.createProduct("Images Fixture");
    await store.createProductRepo(p.id, "app", {});
    const key = { kind: "service" as const, productId: p.id, repoName: "app", name: "keycloak" };
    const k = await store.startImageBuild({ ...key, inputs: "h1", sha: "s1", repository: "products/x/keycloak" });
    await store.finishImageBuild(k.id, { state: "built", digest: "sha256:kc" });
    const t = await store.startImageBuild({ kind: "toolchain", productId: p.id, repoName: "app", inputs: "h1", sha: "s1", repository: "products/x/toolchain" });

    expect((await store.latestImage(key))?.digest).toBe("sha256:kc");
    expect(await store.latestImage({ ...key, name: "postgres" })).toBeNull();
    expect((await store.listImages({ productId: p.id })).map((i) => i.id).sort()).toEqual([k.id, t.id].sort());
    expect(await store.interruptImageBuilds()).toBe(1);
    expect((await store.getImage(t.id))?.state).toBe("interrupted");
  });

  it("lists the builds holding a digest, newest first, and forgets the ones the prune names (AFK-792)", async () => {
    const store = openStore(TEST_DB);
    const before = new Set((await store.listBuiltImages()).map((i) => i.id));
    const built = async (inputs: string, state: "built" | "failed" = "built") => {
      const r = await store.startImageBuild({ kind: "default", inputs, sha: inputs, repository: "afk/default" });
      await store.finishImageBuild(r.id, state === "built" ? { state, digest: `sha256:${inputs}` } : { state });
      return r;
    };
    const a = await built("prune-a");
    await new Promise((r) => setTimeout(r, 5));
    const b = await built("prune-b");
    await built("prune-c", "failed");
    const listed = (await store.listBuiltImages()).filter((i) => !before.has(i.id));
    expect(listed.map((i) => i.id)).toEqual([b.id, a.id]);
    expect(await store.deleteImages([a.id])).toBe(1);
    expect(await store.deleteImages([])).toBe(0);
    expect(await store.getImage(a.id)).toBeNull();
    expect((await store.imageOfInputs({ kind: "default" }, "prune-b"))?.id).toBe(b.id);
  });

  it("names one repo per product as its toolchain", async () => {
    const store = openStore(TEST_DB);
    const p = await store.createProduct("Toolchain Fixture");
    await store.createProductRepo(p.id, "api", {});
    await store.createProductRepo(p.id, "ui", {});
    expect((await store.updateProductRepo(p.id, "api", { toolchain: true }))?.toolchain).toBe(true);
    await store.updateProductRepo(p.id, "ui", { toolchain: true });
    const repos = (await store.getProduct(p.id))!.repos;
    expect(repos.find((r) => r.name === "api")?.toolchain).toBe(false);
    expect(repos.find((r) => r.name === "ui")?.toolchain).toBe(true);
  });
});
