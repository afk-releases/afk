import { existsSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";

/**
 * A person's Remove of a delivery secret (AFK-8310): the secret goes, never
 * while a target, a declared tool or a Vercel installation names it, never
 * on a session's or a driver's call, and noted by name.
 */
vi.hoisted(() => {
  const fs = require("node:fs");
  const p = require("node:path");
  const home = fs.mkdtempSync(p.join(require("node:os").tmpdir(), "afk-delivery-secret-remove-"));
  process.env.AFK_HOME = home;
  // Its own secrets directory: the suite's shared one outlives a run.
  process.env.AFK_SECRETS_DIR = p.join(home, "secrets");
});
const notes: unknown[][] = [];
const held = vi.hoisted(() => ({
  targets: [] as { productId: string; name: string; spec: unknown }[],
  tools: [] as { productId: string; name: string; spec: unknown }[],
  vercel: [] as { secretName: string; teamSlug: string; projects: { name: string }[] }[],
}));
vi.mock("@/lib/store/bound/clients", () => ({
  getClient: async (id: string) => (id === "c1" ? { id, name: "Acme" } : null),
}));
vi.mock("@/lib/store/bound/deliveries", () => ({ listAllDeliveryTargets: async () => held.targets }));
vi.mock("@/lib/store/bound/tools", () => ({ listAllDeclaredTools: async () => held.tools }));
vi.mock("@/lib/store/bound/vercel", () => ({ listVercelInstallations: async () => held.vercel }));
// c1's own products: p2 is another client's.
vi.mock("@/lib/store/bound/products", () => ({
  listProductsForClient: async (id: string) => (id === "c1" ? [{ id: "p1", name: "Shop", clientId: "c1" }] : []),
}));
vi.mock("@/lib/people", () => ({ noteSettingWrite: async (...args: unknown[]) => void notes.push(args) }));

const { GET, DELETE } = await import("./route");
const { deliverySecretRef, writeDeliverySecret } = await import("@/lib/delivery/secrets");
const { makeSigningKey } = await import("@/lib/delivery/signing-key");
const { PERSON_HEADER } = await import("@/lib/sign-in");

const at = (name: string, id = "c1") => ({ params: Promise.resolve({ id, name }) });
const press = (name: string, who: string | null = "person:p1", id = "c1") =>
  DELETE(new Request(`http://x/api/clients/${id}/delivery-secrets/${name}`, { method: "DELETE", headers: who ? { [PERSON_HEADER]: who } : {} }), at(name, id));
const look = async (name: string) => (await GET(new Request("http://x"), at(name))).json();

describe("DELETE /api/clients/[id]/delivery-secrets/[name]", () => {
  it("removes a secret nothing names, answers the list without it, and notes it by name", async () => {
    const ref = await writeDeliverySecret("c1", "old-deliverer", { value: "apiVersion: v1" });
    await writeDeliverySecret("c1", "kept", { value: "apiVersion: v1" });
    const res = await press("old-deliverer");
    expect(res.status).toBe(200);
    expect((await res.json()).secrets.map((s: { name: string }) => s.name)).toEqual(["kept"]);
    expect(existsSync(ref)).toBe(false);
    expect(notes.at(-1)).toEqual([expect.any(Request), "client:c1", "client.delivery-secret.remove", { name: "old-deliverer", ref }]);
    expect((await press("old-deliverer")).status).toBe(404);
  });

  it("refuses while a target, a tool or a Vercel installation names it, naming each", async () => {
    const ref = await writeDeliverySecret("c1", "hub-deliverer", { value: "apiVersion: v1" });
    held.targets = [
      { productId: "p1", name: "hub", spec: { kind: "helm", deliver: { by: "afk", context: "c", namespace: "n", credential: ref } } },
      // A name that only starts the same is no holder.
      { productId: "p1", name: "other", spec: { credential: `${ref}-2` } },
    ];
    held.tools = [{ productId: "p2", name: "their-cell-plan", spec: { afk: "terraform-plan", steps: [{ step: "their-cell-infra", credential: ref }] } }];
    held.vercel = [{ secretName: "hub-deliverer", teamSlug: "acme", projects: [] }];
    const res = await press("hub-deliverer");
    expect(res.status).toBe(409);
    const text = await res.text();
    const body = JSON.parse(text);
    // Another client's product, target or tool is said by its kind alone: its names are that client's words.
    expect(body.holders).toEqual(["the target hub on Shop", "a tool on a product of another client", "the Vercel team acme"]);
    expect(text).not.toContain("their-cell");
    expect(body.error).toContain("change or remove them first");
    expect(existsSync(ref)).toBe(true);
    expect(await look("hub-deliverer")).toMatchObject({ name: "hub-deliverer", ref, holders: body.holders, born: null });

    held.targets = held.tools = held.vercel = [];
    expect((await press("hub-deliverer")).status).toBe(200);
  });

  it("refuses while a staging cluster reads through it or an ArgoCD mint stores into it, which name it only by context or name", async () => {
    const minter = await writeDeliverySecret("c1", "stg-cluster-reader", { value: "apiVersion: v1" });
    const argocd = await writeDeliverySecret("c1", "argocd-deliver", { token: "t" });
    held.targets = [
      { productId: "p1", name: "stg-hub-bundle", spec: { kind: "helm", script: "deploy/cluster-base/install.sh stg-hub", context: "stg-cluster", place: { rung: "staging" } } },
      // The same target on another client's product derives that client's secret, never this one's.
      { productId: "p2", name: "elsewhere", spec: { kind: "helm", script: "deploy/cluster-base/install.sh x", context: "argocd-deliver", place: { rung: "staging" } } },
    ];
    held.tools = [{ productId: "p1", name: "argocd-mint", spec: { afk: "mint-argocd-token", config: { secret: "argocd-deliver" }, steps: [] } }];
    const staging = await press("stg-cluster-reader");
    expect(staging.status).toBe(409);
    expect((await staging.json()).holders).toEqual(["the staging cluster read of stg-hub-bundle on Shop"]);
    const minted = await press("argocd-deliver");
    expect(minted.status).toBe(409);
    expect((await minted.json()).holders).toEqual(["the tool argocd-mint on Shop"]);
    expect(existsSync(minter) && existsSync(argocd)).toBe(true);
    held.targets = held.tools = [];
  });

  it("refuses a session's, a driver's or an unnamed caller, and leaves the secret", async () => {
    const ref = await writeDeliverySecret("c1", "kept-safe", { value: "apiVersion: v1" });
    for (const who of ["runner:s1", "driver:copy.example", null]) {
      const res = await press("kept-safe", who);
      expect(res.status).toBe(403);
      expect((await res.json()).error).toContain("a person's press alone");
    }
    expect(existsSync(ref)).toBe(true);
  });

  it("refuses a bad name and an unknown client", async () => {
    expect((await press("../x")).status).toBe(400);
    expect((await press("ok", "person:p1", "nobody")).status).toBe(404);
  });
});

describe("GET /api/clients/[id]/delivery-secrets/[name]", () => {
  it("says where afk made the key a secret holds, never what it holds", async () => {
    await writeDeliverySecret("c1", "bundle-signer", { value: makeSigningKey().pem });
    await writeDeliverySecret("c1", "till-distribution", { key: "-----BEGIN PRIVATE KEY-----\nfake\n-----END PRIVATE KEY-----" });
    const signer = await look("bundle-signer");
    expect(signer).toEqual({ name: "bundle-signer", ref: deliverySecretRef("c1", "bundle-signer"), holders: [], born: "key" });
    expect(JSON.stringify(signer)).not.toContain("PRIVATE KEY");
    expect((await look("till-distribution")).born).toBe("identity");
    expect((await GET(new Request("http://x"), at("absent"))).status).toBe(404);
  });
});
