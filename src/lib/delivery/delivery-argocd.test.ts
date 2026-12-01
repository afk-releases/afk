import { describe, expect, it } from "vitest";

/** What an ArgoCD target changes beyond its app (AFK-1145). */

describe("what an ArgoCD target changes beyond its app (AFK-1145)", () => {
  it("diffs a project's spec line by line, a repeated line included", async () => {
    const { lineDiff } = await import("./beyond-workload");
    expect(lineDiff(["a", "s", "x", "s", "y"], ["a", "s", "x", "s", "y", "s", "z"])).toEqual(["+ s", "+ z"]);
    expect(lineDiff(["a", "b"], ["a", "c"])).toEqual(["- b", "+ c"]);
  });

  it("marks reach widened only where the project admits a repo, destination or kind it didn't", async () => {
    const { widenedReach } = await import("./beyond-workload");
    const was = { sourceRepos: ["r1"], destinations: [{ server: "s", namespace: "a" }], namespaceResourceWhitelist: [{ group: "", kind: "*" }] };
    expect(widenedReach(was, { ...was, destinations: [] })).toBeNull();
    expect(widenedReach(was, { ...was, sourceRepos: ["r1", "*"], destinations: [...was.destinations, { server: "s", namespace: "b" }] })).toBe("⚠ reach widened: sourceRepos + *; destinations + s b");
    expect(widenedReach(undefined, { clusterResourceWhitelist: [{ group: "", kind: "Namespace" }] })).toBe("⚠ reach widened: clusterResourceWhitelist + core/Namespace");
  });

  it("reads only stores and their readers out of the manifests, so a Secret's data never reaches an item", async () => {
    const { secretStoreChanges } = await import("./beyond-workload");
    const secret = (v: string) => `apiVersion: v1\nkind: Secret\nmetadata: { name: db }\ndata: { password: ${v} }\nstringData: { url: postgres://u:${v}@h/db }\n`;
    const push = "apiVersion: external-secrets.io/v1alpha1\nkind: PushSecret\nmetadata: { name: seed }\nspec: { secretStoreRefs: [{ name: own }] }\n";
    const items = secretStoreChanges(secret("b2xk"), `${secret("bmV3")}---\n${push}`, "app-prd");
    expect(items).toEqual([{ adapter: "secrets", what: "PushSecret/seed", where: "argocd app-prd", from: null, to: "reads SecretStore/own (outside the app)" }]);
    expect(JSON.stringify(items)).not.toMatch(/b2xk|bmV3|Secret\/db/);
  });
});
