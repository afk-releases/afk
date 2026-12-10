import { describe, expect, it, vi } from "vitest";

/** An allow-list entry's why past the most afk keeps is refused in words, never cut, and adds nothing (AFK-8984). */
vi.hoisted(() => {
  const fs = require("node:fs");
  const p = require("node:path");
  process.env.AFK_HOME = fs.mkdtempSync(p.join(require("node:os").tmpdir(), "afk-egress-route-"));
});

const { createProduct } = await import("@/lib/store/bound/products");
const { listEgressEntries } = await import("@/lib/store/bound/egress");
const { POST } = await import("./route");
const { WHY_MAX, tooLongWords } = await import("@/lib/typed-bounds");

describe("adding a host to the allow-list", () => {
  it("refuses a why past WHY_MAX in words, and adds nothing", async () => {
    const product = await createProduct(`Egress ${Math.random().toString(36).slice(2)}`);
    const post = (why: string) =>
      POST(new Request("http://afk.test/egress", { method: "POST", body: JSON.stringify({ action: "add", host: "app.localhost", entry: { mode: "tunnel" }, why }) }), { params: Promise.resolve({ id: product.id }) });
    const long = await post("w".repeat(WHY_MAX + 1));
    expect(long.status).toBe(400);
    expect(((await long.json()) as { error: string }).error).toBe(tooLongWords(WHY_MAX + 1, WHY_MAX));
    expect(await listEgressEntries(product.id)).toEqual([]);
  });
});

/* AFK-13476: a proof's steps add an entry afk's own product lists, under the hub's seal, and remove only one they added. */
describe("a proof's steps on a fixture product's list", async () => {
  const { PERSON_HEADER, STEPS_DRIVER } = await import("@/lib/sign-in");
  const { PRESSED_BY_HEADER } = await import("@/lib/proof-session");
  const { environmentKey, mintReplayCopySeal } = await import("@/lib/gateway/environment-token");
  const { egressEntryDigest } = await import("@/lib/gateway/environment-driver");
  const { putEgressEntry } = await import("@/lib/store/bound/egress");
  const { deleteSetting, setSetting } = await import("@/lib/store/bound/settings");
  const { SEED_STAMP_KEY } = await import("@/lib/hub-seed-keep");
  const STG = "stg.afk.example.com";
  const spec = { mode: "tunnel" as const };
  // Steps carrying their session's ref press as Proof session, and the proxy hands on the ref.
  const steps = { [PERSON_HEADER]: "person:proof-session", [PRESSED_BY_HEADER]: "AFK-1" };
  const post = (id: string, body: Record<string, unknown>, headers: Record<string, string> = steps) =>
    POST(new Request("http://afk.test/egress", { method: "POST", headers, body: JSON.stringify(body) }), { params: Promise.resolve({ id }) });

  it("writes a sealed entry at once, naming the session, refuses an unsealed one, and removes only what the steps added", async () => {
    process.env.AFK_ENVIRONMENT_DRIVER_KEY = environmentKey();
    process.env.AFK_ENVIRONMENT_HOST = STG;
    await setSetting(SEED_STAMP_KEY, "seeded");
    const product = await createProduct(`Egress ${Math.random().toString(36).slice(2)}`);
    const seal = mintReplayCopySeal(STG, "egress", egressEntryDigest("dl.k8s.io", 443, spec));
    // The sealed entry altered on the way (its mode) is refused as an unsealed one is.
    expect((await post(product.id, { action: "add", host: "dl.k8s.io", entry: { mode: "inspect" }, why: "kubectl", seal })).status).toBe(403);
    const unsealed = await post(product.id, { action: "add", host: "dl.k8s.io", entry: spec, why: "kubectl" });
    expect(unsealed.status).toBe(403);
    expect(await listEgressEntries(product.id)).toEqual([]);

    expect((await post(product.id, { action: "add", host: "dl.k8s.io", entry: spec, why: "kubectl", seal })).status).toBe(200);
    expect(await listEgressEntries(product.id)).toMatchObject([{ host: "dl.k8s.io", port: 443, mode: "tunnel", addedBy: "a proof's steps · AFK-1" }]);
    // Another host under that seal, or another act, is refused.
    expect((await post(product.id, { action: "add", host: "get.helm.sh", entry: spec, why: "helm", seal })).status).toBe(403);
    expect((await post(product.id, { action: "ci", on: true })).status).toBe(403);

    await putEgressEntry(product.id, "registry.npmjs.org", 443, spec, "a person's", "Ada");
    // A person's entry on the very host and port a seal names stands as it was, and the steps can't remove it.
    const people = { mode: "inspect" as const, rules: [{ methods: ["GET"], path: "/release/" }] };
    await putEgressEntry(product.id, "dl.k8s.io", 8443, people, "Ada's", "Ada");
    const over = await post(product.id, { action: "add", host: "dl.k8s.io", port: 8443, entry: spec, why: "kubectl", seal: mintReplayCopySeal(STG, "egress", egressEntryDigest("dl.k8s.io", 8443, spec)) });
    expect([over.status, ((await over.json()) as { error: string }).error]).toEqual([403, expect.stringContaining("a person's entry")]);
    expect((await post(product.id, { action: "remove", host: "dl.k8s.io", port: 8443 })).status).toBe(403);
    expect((await listEgressEntries(product.id)).find((e) => e.port === 8443)).toMatchObject({ host: "dl.k8s.io", mode: "inspect", why: "Ada's", addedBy: "Ada" });
    expect((await post(product.id, { action: "remove", host: "registry.npmjs.org" })).status).toBe(403);
    expect((await post(product.id, { action: "remove", host: "dl.k8s.io" })).status).toBe(200);
    expect((await listEgressEntries(product.id)).map((e) => `${e.host}:${e.port}`).sort()).toEqual(["dl.k8s.io:8443", "registry.npmjs.org:443"]);
  });

  it("refuses steps whose token carries no session's ref, and every board without the fixture seed's stamp", async () => {
    process.env.AFK_ENVIRONMENT_DRIVER_KEY = environmentKey();
    process.env.AFK_ENVIRONMENT_HOST = STG;
    const product = await createProduct(`Egress ${Math.random().toString(36).slice(2)}`);
    const seal = mintReplayCopySeal(STG, "egress", egressEntryDigest("dl.k8s.io", 443, spec));
    const add = { action: "add", host: "dl.k8s.io", entry: spec, why: "kubectl", seal };
    await setSetting(SEED_STAMP_KEY, "seeded");
    const noRef = await post(product.id, add, { [PERSON_HEADER]: `${STEPS_DRIVER}${STG}` });
    expect([noRef.status, ((await noRef.json()) as { error: string }).error]).toEqual([403, expect.stringContaining("session's ref")]);
    await deleteSetting(SEED_STAMP_KEY);
    const unstamped = await post(product.id, add);
    expect([unstamped.status, ((await unstamped.json()) as { error: string }).error]).toEqual([403, expect.stringContaining("fixture seed's stamp")]);
    expect(await listEgressEntries(product.id)).toEqual([]);
  });
});
