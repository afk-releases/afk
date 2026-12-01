import { afterEach, describe, expect, it, vi } from "vitest";
import { listAccounts } from "@/lib/store/bound/accounts";
import { createClient } from "@/lib/store/bound/clients";
import { seedConnection } from "@/lib/store/bound/connections";
import { createProduct } from "@/lib/store/bound/products";
import { PERSON_HEADER } from "@/lib/sign-in";

// The sweep a write nudges is the sweep's own test's business.
vi.mock("@/lib/ready-sweep", () => ({ tick: async () => {}, nudgeTick: () => {} }));

const accounts = await import("./route");
const holds = await import("./holds/route");
const shares = await import("./shares/route");
const check = await import("./check/route");
const ca = await import("./roles-anywhere-ca/route");
const pools = await import("../pools/route");
const connections = await import("../products/[id]/connections/route");

/*
 * AFK-6794: a proof's read-only driver on a staging hub GETs the Claude
 * accounts and pools cards and a product's connections (the list in
 * `PROOF_READS`, sign-in.ts), and none of their answers carries a key, a
 * credential's path or an account's provider settings. A Kiro account's key
 * and settings stand in for staging's own capped model key.
 */
const KEY = ["ksk", "_", "proofReadsNotARealKey", "0002"].join("");
const REGION = "eu-central-1";
const CREDENTIAL_REF = "gateway/clients/proof-reads/connection-key";

afterEach(() => vi.unstubAllEnvs());

describe("a proof's driver on a staging hub reads the named Settings routes with nothing secret in them", () => {
  it("answers each with no key, no credential's path and no provider settings", async () => {
    const tag = Math.random().toString(36).slice(2);
    const name = `Proof reads ${tag}`;
    const added = await accounts.POST(new Request("http://x/api/accounts", { method: "POST", body: JSON.stringify({ name, provider: "kiro", apiKey: KEY, providerSettings: { region: REGION } }) }));
    expect(added.status).toBe(201);
    const row = (await listAccounts()).find((a) => a.name === name)!;
    const client = await createClient(`Proof reads ${tag}`);
    const product = await createProduct(`Proof reads ${tag}`, { clientId: client.id });
    await seedConnection(
      { id: `proof-reads-${tag}`, clientId: client.id, tool: "jira", reach: "fixture.example.test", identity: { kind: "service", name: "afk-fixture" }, credentialRef: CREDENTIAL_REF, lapsesAt: null },
      { id: `proof-reads-use-${tag}`, productId: product.id, purpose: "tracker", scope: "https://fixture.example.test/projects/FIX", public: false },
    );

    vi.stubEnv("AFK_ENVIRONMENT_STAGING", "1");
    vi.stubEnv("AFK_ENVIRONMENT_DRIVER_KEY", "fixture-key");
    vi.stubEnv("AFK_ENVIRONMENT_HOST", "stg.example.test");
    const asDriver = (path: string) => new Request(`http://x${path}`, { headers: { [PERSON_HEADER]: "driver:stg.example.test" } });
    const params = { params: Promise.resolve({ id: product.id }) };
    const answers: [string, Response][] = [
      ["/api/accounts", await accounts.GET(asDriver("/api/accounts"))],
      ["/api/accounts/holds", await holds.GET(asDriver("/api/accounts/holds?scope=all"))],
      ["/api/accounts/shares", await shares.GET()],
      ["/api/accounts/check", await check.GET(new Request("http://x/api/accounts/check"))],
      ["/api/accounts/roles-anywhere-ca", await ca.GET()],
      ["/api/pools", await pools.GET(asDriver("/api/pools?scope=all"))],
      [`/api/products/${product.id}/connections`, await connections.GET(asDriver(`/api/products/${product.id}/connections`), params)],
    ];
    for (const [path, res] of answers) {
      const text = await res.text();
      for (const secret of [KEY, row.tokenPath, CREDENTIAL_REF, REGION, "providerSettings", "tokenPath", "credentialRef"]) {
        expect([path, secret, text.includes(secret)]).toEqual([path, secret, false]);
      }
    }
    // The card still reads: the account is listed, by its name and provider.
    const listed = (await (await accounts.GET(asDriver("/api/accounts"))).json()).accounts.find((a: { id: string }) => a.id === row.id);
    expect(listed).toMatchObject({ name, provider: "kiro" });
    // A person on the same board, and any driver off a staging hub, still reads the settings Settings edits.
    const asPerson = await (await accounts.GET(new Request("http://x/api/accounts"))).json();
    expect(asPerson.accounts.find((a: { id: string }) => a.id === row.id).providerSettings.region).toBe(REGION);
    vi.stubEnv("AFK_ENVIRONMENT_STAGING", "");
    const offStaging = await (await accounts.GET(asDriver("/api/accounts"))).json();
    expect(offStaging.accounts.find((a: { id: string }) => a.id === row.id).providerSettings.region).toBe(REGION);
  });
});
