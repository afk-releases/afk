import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { generateKeyPairSync } from "node:crypto";

/**
 * The fixture writer's part of a proof's steps lease (AFK-9602), against a
 * GitHub fake: one api.github.com entry in the session's own variant,
 * standing alone for the host with Reading CI on and off, its token minted
 * at the lease for the App's owner alone, minted again every 30 minutes,
 * and written empty when the lease ends, lapses or turns into a read lease.
 */
vi.hoisted(() => {
  const fs = require("node:fs");
  const p = require("node:path");
  process.env.AFK_HOME = fs.mkdtempSync(p.join(require("node:os").tmpdir(), "afk-fixture-writer-"));
  // The App's record is written here: a directory of this file's own, since the suite's files share the default.
  process.env.AFK_SECRETS_DIR = p.join(process.env.AFK_HOME, "secrets");
});

const { writes } = vi.hoisted(() => ({ writes: vi.fn(async (..._args: unknown[]) => {}) }));
vi.mock("../hub", async (real) => ({ ...(await real<typeof import("../hub")>()), onHub: () => true }));
vi.mock("../environments/place", async (real) => ({
  ...(await real<typeof import("../environments/place")>()),
  placeOfClientNow: async () => ({ kind: "cell", cellId: "c", environments: { cell: "test", domain: "envs.example.com", ingress: "gateway", gateway: null } }),
}));
vi.mock("./writer", async (real) => ({ ...(await real<typeof import("./writer")>()), gatewayWritable: () => true, writeForClient: writes }));

const { createAccount } = await import("../store/bound/accounts");
const { addCell } = await import("../store/bound/cells");
const { putDeliveryChain } = await import("../store/bound/chains");
const { createClient, updateClient } = await import("../store/bound/clients");
const { putDeliveryTarget } = await import("../store/bound/deliveries");
const { setPool } = await import("../store/bound/pools");
const { createProduct } = await import("../store/bound/products");
const { setSetting } = await import("../store/bound/settings");
const { setGitHubFetchForTests } = await import("../connections/github-reader");
const { FIXTURE_WRITER_PATH, fixtureWriterToken, writeFixtureWriter } = await import("../connections/github-fixture-writer");
const { ciKey } = await import("./allow-list");
const { gatewayOrders } = await import("./orders");
const { endProofLease, forgetLapsedProofLeases, leaseProofDriver } = await import("./proof-driver");
const { COPY_TOKEN_TTL_S } = await import("./environment-token");
const { fixtureWriterEntry, fixtureWriterPath, FIXTURE_WRITER_REFRESH_MS, leasesProofSteps, refreshFixtureWriterTokens } = await import("./fixture-writer");
const { ciCredentialKey, ciCredentialRemote, fixtureWriterCredentialKey, fixtureWriterCredentialRemote, forgetWritten, recordWritten, writtenCredentials } = await import("./written");
const { rmSync } = await import("node:fs");
const { log } = await import("../log");

const n = () => Math.random().toString(36).slice(2, 8);
const helm = { kind: "helm", repo: "app", script: "deploy/hub/install.sh stg-hub", context: "c", credential: null, health: null };
const ORG = "acme-fixtures";
const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const PEM = privateKey.export({ type: "pkcs1", format: "pem" }).toString();

/** The fake's state: which account the App is installed on, every token it minted, with what each asked for, every token revoked, and what happens as it mints. */
const github = {
  installedOn: ORG as string | null,
  minted: [] as { installation: string; body: unknown }[],
  revoked: [] as string[],
  revokeStatus: 204,
  onMint: null as (() => Promise<void>) | null,
};

beforeEach(async () => {
  // The suite's store outlives a test: an earlier test's standing leases would be minted again too.
  await forgetWritten(Object.entries(await writtenCredentials()).filter(([, w]) => w.fixtureWriter).map(([k]) => k));
  github.installedOn = ORG;
  github.minted = [];
  github.revoked = [];
  github.revokeStatus = 204;
  github.onMint = null;
  writes.mockClear();
  setGitHubFetchForTests((async (url: string, init?: RequestInit) => {
    const path = new URL(url).pathname;
    const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    if (init?.method === "GET" && path === "/app/installations") return json(200, github.installedOn ? [{ id: 7, account: { login: github.installedOn } }] : []);
    const m = path.match(/^\/app\/installations\/(\d+)\/access_tokens$/);
    if (init?.method === "POST" && m) {
      github.minted.push({ installation: m[1], body: JSON.parse(String(init.body)) });
      await github.onMint?.();
      return json(201, { token: `ghs_fake${github.minted.length}`, expires_at: new Date(Date.now() + 3_600_000).toISOString() });
    }
    if (init?.method === "DELETE" && path === "/installation/token") {
      if (github.revokeStatus !== 204) return json(github.revokeStatus, { message: "Bad credentials" });
      github.revoked.push(String((init.headers as Record<string, string>).authorization));
      return new Response(null, { status: 204 });
    }
    return json(404, { message: "Not Found" });
  }) as typeof fetch);
});

afterEach(() => {
  vi.unstubAllEnvs();
  setGitHubFetchForTests(null);
  rmSync(FIXTURE_WRITER_PATH, { force: true });
});

const app = { appId: 41, slug: "afk-fixtures-acme-fixtures", name: "afk-fixtures-acme-fixtures", htmlUrl: "https://github.com/apps/afk-fixtures-acme-fixtures", owner: ORG, pem: PEM, createdAt: "2026-11-24T00:00:00.000Z" };

/** afk's own product in a cell, with a staging step whose place names a URL, as Dev Squad's hub holds it. */
async function afkWithStaging() {
  const cell = await addCell(`cell-${n()}`, "Test cell");
  const client = await createClient(`Client ${n()}`);
  const account = await createAccount(`Acct ${n()}`, `/tokens/fxw-${n()}.token`);
  await updateClient(client.id, { cellId: cell.id });
  await setPool({ kind: "client", id: client.id }, [{ accountId: account.id }]);
  const product = await createProduct(`afk-${n()}`, { clientId: client.id });
  vi.stubEnv("AFK_HISTORY_PLATFORM", product.slug);
  const host = `stg-${n()}.example.test`;
  await putDeliveryTarget(product.id, "stg-hub", { ...helm, place: { installation: "Staging", rung: "staging", group: "afk", url: `https://${host}/` } } as never);
  await putDeliveryChain(product.id, "hub", { artefact: "hub", steps: [{ target: "stg-hub", gates: [] }] }, "hub", "0".repeat(40));
  const variantOf = async (session: string | null) =>
    (await gatewayOrders(cell.id)).clients.find((c) => c.id === client.id)!.products.find((p) => p.id === product.id && !p.job && (p.session ?? null) === session);
  return { cell, client, product, host, variantOf };
}

const github443 = <E extends { host: string; port?: number }>(entries: E[]) => entries.filter((e) => e.host === "api.github.com" && (e.port ?? 443) === 443);
const valueOf = (call: unknown[]) => (call[1] as { data: { value: string } }[])[0].data.value;

describe("the fixture writer's entry", () => {
  it("takes the token on the organization's repos alone, and passes the rest bare for GET and HEAD", () => {
    const re = new RegExp(fixtureWriterPath(ORG));
    for (const p of ["/repos/acme-fixtures/tarn", "/repos/acme-fixtures/tarn/", "/repos/acme-fixtures/tarn/git/refs/tags"]) expect(re.test(p)).toBe(true);
    for (const p of ["/repos/acme-fixtures", "/repos/acme-fixtures-x/tarn", "/repos/other/tarn", "/orgs/acme-fixtures/repos", "/user/repos"]) expect(re.test(p)).toBe(false);
    expect(fixtureWriterEntry(ORG, "k")).toEqual({
      host: "api.github.com",
      mode: "inspect",
      rules: [{ methods: [], path: "^/repos/acme-fixtures/[^/]+(?:/.*)?$" }, { methods: ["GET", "HEAD"], bare: true }],
      inject: [{ header: "authorization", credential: "k" }],
    });
  });
});

describe("a proof's steps lease writes the GitHub fixture organization (AFK-9602)", () => {
  for (const ci of [false, true]) {
    it(`gives the session one api.github.com entry with the App's token, standing alone with Reading CI ${ci ? "on" : "off"}`, async () => {
      const { client, product, variantOf } = await afkWithStaging();
      await writeFixtureWriter(app);
      if (ci) {
        await setSetting(ciKey(product.id), "on");
        await recordWritten(ciCredentialKey(client.id, product.id), { client: client.id, remoteKey: ciCredentialRemote(client.id, product.id), property: "value", product: product.id, ci: [`${ORG}/tarn`] });
        expect(github443((await variantOf(null))!.entries)).toHaveLength(1);
      }
      const session = crypto.randomUUID();
      const now = Date.now();
      const lease = await leaseProofDriver(product, session, undefined, now, true, 0);
      expect(lease.github).toMatch(/\/repos\/acme-fixtures\//);
      // Minted for the owner's installation, carrying the App's own permissions and nothing more.
      expect(github.minted).toEqual([{ installation: "7", body: { permissions: { contents: "write", issues: "write", pull_requests: "write", metadata: "read" } } }]);
      const key = fixtureWriterCredentialKey(client.id, product.id, session, Math.floor(now / 1000));
      expect((await writtenCredentials())[key]).toMatchObject({ fixtureWriter: ORG, session, proof: "stg-hub", steps: true, leasedAt: Math.floor(now / 1000), tokenAt: now });
      expect(writes).toHaveBeenCalledWith(client.id, [{ path: fixtureWriterCredentialRemote(client.id, product.id, session), key, data: { value: "Bearer ghs_fake1" } }]);
      expect(JSON.stringify(lease)).not.toContain("ghs_fake1");
      expect(github443((await variantOf(session))!.entries)).toEqual([fixtureWriterEntry(ORG, key)]);
      // Only that session's variant: the product's own keeps Reading CI's, or nothing of its own.
      expect(github443((await variantOf(null))!.entries).some((e) => e.inject?.some((b) => b.credential === key))).toBe(false);
    });
  }

  it("is minted again every 30 minutes while the lease stands, and written empty when it ends", async () => {
    const { client, product, variantOf } = await afkWithStaging();
    await writeFixtureWriter(app);
    const session = crypto.randomUUID();
    const now = Date.now();
    await leaseProofDriver(product, session, undefined, now, true, 0);
    const key = fixtureWriterCredentialKey(client.id, product.id, session, Math.floor(now / 1000));
    const path = fixtureWriterCredentialRemote(client.id, product.id, session);
    const said = vi.spyOn(log, "info");
    const mints = () => said.mock.calls.filter(([, line]) => /^fixture writer token minted/.test(line) && line.includes(session));
    await refreshFixtureWriterTokens(now + FIXTURE_WRITER_REFRESH_MS - 1);
    expect(github.minted).toHaveLength(1);
    expect(mints()).toEqual([]);
    await refreshFixtureWriterTokens(now + FIXTURE_WRITER_REFRESH_MS);
    expect(github.minted).toHaveLength(2);
    // Each mint after the lease's is recorded against the session, as the lease's own is.
    expect(mints()).toEqual([["gateway", `fixture writer token minted again for session ${session}'s steps lease on stg-hub: writes acme-fixtures on GitHub`]]);
    said.mockRestore();
    expect(writes).toHaveBeenLastCalledWith(client.id, [{ path, key, data: { value: "Bearer ghs_fake2" } }]);
    expect((await writtenCredentials())[key].tokenAt).toBe(now + FIXTURE_WRITER_REFRESH_MS);
    expect(await endProofLease(product, session)).toEqual({ ended: true });
    expect(writes.mock.calls.filter((c) => (c[1] as { path: string }[])[0].path === path).map(valueOf).at(-1)).toBe("");
    expect((await writtenCredentials())[key]).toBeUndefined();
    expect(github443((await variantOf(session))?.entries ?? [])).toEqual([]);
  });

  for (const revokes of [true, false]) {
    it(`logs a token minted again for a lease that ended while GitHub answered, and drops it ${revokes ? "revoked" : "unrevoked where GitHub refuses"} (AFK-9989)`, async () => {
      const { client, product } = await afkWithStaging();
      await writeFixtureWriter(app);
      const session = crypto.randomUUID();
      const now = Date.now();
      await leaseProofDriver(product, session, undefined, now, true, 0);
      const key = fixtureWriterCredentialKey(client.id, product.id, session, Math.floor(now / 1000));
      const path = fixtureWriterCredentialRemote(client.id, product.id, session);
      // The lease ends between GitHub's mint and the write.
      github.onMint = async () => void (await endProofLease(product, session));
      if (!revokes) github.revokeStatus = 401;
      const warned = vi.spyOn(log, "warn");
      const said = vi.spyOn(log, "info");
      await refreshFixtureWriterTokens(now + FIXTURE_WRITER_REFRESH_MS);
      expect(github.minted).toHaveLength(2);
      // Written nowhere: the lease's end wrote its path empty, and nothing wrote the new token after.
      expect(writes.mock.calls.filter((c) => (c[1] as { path: string }[])[0].path === path).map(valueOf).at(-1)).toBe("");
      expect(writes.mock.calls.some((c) => valueOf(c) === "Bearer ghs_fake2")).toBe(false);
      expect((await writtenCredentials())[key]).toBeUndefined();
      expect(github.revoked).toEqual(revokes ? ["Bearer ghs_fake2"] : []);
      const lines = warned.mock.calls.filter(([, line]) => line.includes(session)).map(([, line]) => line);
      expect(lines).toEqual([
        `fixture writer token minted again for session ${session}'s steps lease on stg-hub and dropped, since the lease ended or was renewed while GitHub answered: ` +
          (revokes
            ? "revoked at GitHub, so it reaches nothing on acme-fixtures"
            : "not revoked (Revoking the fixture writer App's token failed: GitHub said 401 Bad credentials), so it reaches acme-fixtures on GitHub until it expires"),
      ]);
      expect(lines.join("\n")).not.toContain("ghs_fake");
      expect(said.mock.calls.some(([, line]) => /^fixture writer token minted again/.test(line) && line.includes(session))).toBe(false);
      warned.mockRestore();
      said.mockRestore();
    });
  }

  it("is written empty when the lease lapses, and when a read lease takes its place", async () => {
    const { client, product } = await afkWithStaging();
    await writeFixtureWriter(app);
    const session = crypto.randomUUID();
    const now = Date.now();
    await leaseProofDriver(product, session, undefined, now, true, 0);
    const path = fixtureWriterCredentialRemote(client.id, product.id, session);
    const lastOnPath = () => writes.mock.calls.filter((c) => (c[1] as { path: string }[])[0].path === path).map(valueOf).at(-1);
    await forgetLapsedProofLeases(now + COPY_TOKEN_TTL_S * 1000);
    expect(lastOnPath()).toBe("");
    expect(Object.values(await writtenCredentials()).some((w) => w.fixtureWriter && w.session === session)).toBe(false);

    const later = now + 1000;
    await leaseProofDriver(product, session, undefined, later, true, 0);
    expect(lastOnPath()).toMatch(/^Bearer ghs_fake/);
    await leaseProofDriver(product, session, undefined, later + 1000, false, 0);
    expect(lastOnPath()).toBe("");
    expect(Object.values(await writtenCredentials()).some((w) => w.fixtureWriter && w.session === session)).toBe(false);
  });

  it("gives the steps alone, and says so, where the App is missing or installed only off its owner", async () => {
    const { product, variantOf } = await afkWithStaging();
    const session = crypto.randomUUID();
    expect((await leaseProofDriver(product, session, undefined, Date.now(), true, 0)).github).toMatch(/no fixture writer App, so the lease gives the steps alone/);
    await writeFixtureWriter(app);
    github.installedOn = "someone-else";
    expect((await leaseProofDriver(product, session, undefined, Date.now() + 1000, true, 0)).github).toMatch(/isn't installed on acme-fixtures, so the lease gives the steps alone/);
    expect(github.minted).toEqual([]);
    expect(github443((await variantOf(session))!.entries).some((e) => e.inject?.length)).toBe(false);
  });

  it("is refused a token for any installation but its owner's", async () => {
    await expect(fixtureWriterToken(app, { id: 9, account: "someone-else" })).rejects.toThrow(/mints only for its owner, acme-fixtures/);
    expect(github.minted).toEqual([]);
  });

  it("is a hub's that leases a proof's steps alone", async () => {
    const { product } = await afkWithStaging();
    expect(await leasesProofSteps()).toBe(true);
    vi.stubEnv("AFK_HISTORY_PLATFORM", `none-${n()}`);
    expect(await leasesProofSteps()).toBe(false);
    void product;
  });
});
