import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import type { Account } from "../domain/clients";
import { kiroTelemetryHost } from "../kiro-fence";
import { bindingValue, clearDroppedSlots, gatewayOrders, UnreadCredential, writeGatewayCredentials } from "./orders";
import { gatewayLaunch, placeholderFor } from "./launch";
import { claudeAccountKey, claudeKey, writtenCredentials } from "./written";
import { evalGateway, GATEWAY_TOKEN_TTL_S, mintGatewayToken, readGatewayToken, runGateway } from "./token";

const account = (provider: Account["provider"], providerSettings: Account["providerSettings"] = {}): Account => ({
  id: "a1",
  name: "Fixture",
  provider,
  tokenPath: "/nowhere",
  providerSettings,
  modelMap: {},
  isDefault: true,
  tokenRefusedAt: null,
  holder: null,
  budgets: { daily: null, weekly: null, monthly: null },
  providerStop: null,
  usageLimit: null,
  credentialUnreadable: null,
  toolsByCommand: false,
  createdAt: "2026-10-15T00:00:00.000Z",
});

describe("a session's gateway token naming its account (AFK-2758)", () => {
  const id = { session: "0f7c0b1e-1111-4222-8333-444455556666", client: "c1", product: "p1", job: "do", account: "acct-1" };
  it("signs the account, so changing it breaks the signature", () => {
    const now = Date.now();
    const token = mintGatewayToken(id, now);
    expect(token).toMatch(/^afkgw2\.0f7c0b1e-1111-4222-8333-444455556666\.c1\.p1\.do\.acct-1\.\d+\.\d+\.[0-9a-f]+$/);
    expect(readGatewayToken(token, now)).toMatchObject(id);
    expect(readGatewayToken(token.replace(".acct-1.", ".acct-2."), now)).toBeNull();
    // Nor dropped, nor relabelled as a first-version token.
    expect(readGatewayToken(token.replace(".acct-1.", "."), now)).toBeNull();
    expect(readGatewayToken(token.replace(/^afkgw2\./, "afkgw1."), now)).toBeNull();
  });
  it("keeps a first-version token, which names no account, as it was", () => {
    const now = Date.now();
    const { account: _account, ...old } = id;
    const token = mintGatewayToken(old, now);
    expect(token.startsWith("afkgw1.")).toBe(true);
    expect(readGatewayToken(token, now)).toEqual(expect.not.objectContaining({ account: expect.anything() }));
    expect(readGatewayToken(token, now)).toMatchObject(old);
    expect(readGatewayToken(token.replace(/^afkgw1\./, "afkgw2."), now)).toBeNull();
  });
});

describe("a session's gateway token (AFK-1000)", () => {
  const id = { session: "0f7c0b1e-1111-4222-8333-444455556666", client: "c1", product: "p1", job: "ops_manager" };

  it("names the session, its client, product and job, and is read back only with this hub's signature", () => {
    const now = Date.parse("2026-10-15T10:00:00Z");
    const token = mintGatewayToken(id, now);
    expect(token).toMatch(/^afkgw1\.0f7c0b1e-1111-4222-8333-444455556666\.c1\.p1\.ops_manager\.\d+\.\d+\.[0-9a-f]+$/);
    expect(readGatewayToken(token, now)).toMatchObject(id);
    expect(readGatewayToken(token.replace(".p1.", ".p2."), now)).toBeNull();
    expect(readGatewayToken(token, now + 15 * 24 * 3600_000)).toBeNull();
    expect(readGatewayToken(mintGatewayToken({ ...id, product: null }, now), now)?.product).toBeNull();
  });

  it("lives as long as a check or a build may, its own deadline and an hour more, and never past a session's (AFK-1457)", () => {
    const g = runGateway({ job: "check", runId: "0f7c0b1e-1111-4222-8333-444455556666", clientId: "c1", productId: "p1", ttlMs: 40 * 60_000 });
    expect(g.id).toBe("0f7c0b1e-1111-4222-8333-444455556666");
    const read = readGatewayToken(g.token)!;
    expect(read).toMatchObject({ session: g.id, client: "c1", product: "p1", job: "check" });
    expect(read.expires - read.issued).toBe(40 * 60 + 3600);
    const long = readGatewayToken(runGateway({ job: "build", runId: "r", clientId: "c1", productId: "p1", ttlMs: 30 * 24 * 3600_000 }).token)!;
    expect(long.expires - long.issued).toBe(GATEWAY_TOKEN_TTL_S);
    expect(() => mintGatewayToken(id, Date.now(), 0)).toThrow(/between a second/);
  });
});

describe("an eval pod's token (AFK-4320)", () => {
  it("names the Do's own session, client, product and account under job eval, and lives exactly as long as the run may", () => {
    const g = evalGateway({ sessionId: "0f7c0b1e-1111-4222-8333-444455556666", clientId: "c1", productId: "p1", account: "acct-a", ttlMs: 90 * 60_000 });
    expect(g.id).toBe("0f7c0b1e-1111-4222-8333-444455556666");
    const read = readGatewayToken(g.token)!;
    expect(read).toMatchObject({ session: g.id, client: "c1", product: "p1", job: "eval", account: "acct-a" });
    // No grace past the run's deadline (the Security standard's *A privileged eval pod under Kata*).
    expect(read.expires - read.issued).toBe(90 * 60);
    expect(readGatewayToken(evalGateway({ sessionId: "s1", clientId: "c1", productId: "p1", ttlMs: 60_000 }).token)?.account).toBeUndefined();
  });
});

describe("what a pod gets in place of a credential", () => {
  it("swaps a whole file, or one field of a kubeconfig, for a placeholder", () => {
    expect(bindingValue("tok-123\n", { header: "authorization", credential: "API_TOKEN", prefix: "Bearer " }, "API_TOKEN")).toEqual({
      value: "Bearer tok-123",
      placeholder: `${placeholderFor("API_TOKEN")}\n`,
    });
    const kubeconfig = "apiVersion: v1\nclusters:\n  - name: c\n    cluster: { server: 'https://k', certificate-authority-data: Q0E= }\nusers:\n  - name: u\n    user: { token: real-sa-token }\n";
    const out = bindingValue(kubeconfig, { header: "authorization", credential: "KUBECONFIG", prefix: "Bearer ", field: "users.0.user.token" }, "KUBECONFIG");
    expect(out.value).toBe("Bearer real-sa-token");
    const pod = parseYaml(out.placeholder);
    expect(pod.users[0].user.token).toBe(placeholderFor("KUBECONFIG"));
    expect(pod.clusters[0].cluster.server).toBe("https://k");
    expect(out.placeholder).not.toContain("real-sa-token");
  });

  it("reads a credential that doesn't parse as unread, naming none of its content (AFK-12132)", () => {
    const flat = "apiVersion: v1 kind: Config users: - name: u   user: { token: real-sa-token }";
    const read = () => bindingValue(flat, { header: "authorization", credential: "KUBECONFIG", prefix: "Bearer ", field: "users.0.user.token" }, "KUBECONFIG");
    expect(read).toThrow(UnreadCredential);
    expect(read).toThrow(/^KUBECONFIG doesn't parse as YAML$/);
    expect(() => bindingValue("{ not json", { header: "authorization", credential: "K", field: "a" }, "K")).toThrow(/^K doesn't parse as JSON$/);
  });

  it("gives an API key's session a placeholder as its key, through the forwarder's model listener (AFK-9773)", async () => {
    const l = await gatewayLaunch(account("anthropic"), "/tmp/afk-test-gw", { kind: "model", header: "x-api-key", value: "sk-real" }, { model: "http://fw:8080" });
    expect(l.env.ANTHROPIC_BASE_URL).toBe("http://fw:8080");
    expect(JSON.stringify(l)).not.toContain("sk-real");
    expect(JSON.stringify(l)).not.toContain("afkgw");
    expect(l.settings.apiKeyHelper).toBe(`printf '%s\\n' ${placeholderFor("ANTHROPIC_API_KEY")}`);
    expect(l.env.ENABLE_TOOL_SEARCH).toBe("true");
  });

  it("gives a subscription's session a placeholder as its bearer (AFK-9773)", async () => {
    const l = await gatewayLaunch(account("subscription"), "/tmp/afk-test-gw", { kind: "model", header: "authorization", value: "Bearer sk-ant-oat" }, { model: "http://fw:8080" });
    expect(l.env.CLAUDE_CODE_OAUTH_TOKEN).toBe(placeholderFor("CLAUDE_CODE_OAUTH_TOKEN"));
    expect(JSON.stringify(l)).not.toContain("sk-ant-oat");
    expect(l.env.ANTHROPIC_BASE_URL).toBe("http://fw:8080");
    expect(l.env.ENABLE_TOOL_SEARCH).toBe("true");
  });

  it("pins a first-party session's aliases to the models before 5.6, as its own launch does (AFK-15171)", async () => {
    for (const [provider, header] of [["subscription", "authorization"], ["anthropic", "x-api-key"]] as const) {
      const l = await gatewayLaunch(account(provider), "/tmp/afk-test-gw", { kind: "model", header, value: "real" }, { model: "http://fw:8080" });
      expect(l.env, provider).toMatchObject({ ANTHROPIC_DEFAULT_OPUS_MODEL: "claude-opus-5-5", ANTHROPIC_DEFAULT_SONNET_MODEL: "claude-sonnet-5-5", ANTHROPIC_DEFAULT_FABLE_MODEL: "claude-fable-5-1" });
    }
    const bedrock = await gatewayLaunch(account("bedrock", { region: "eu-north-1" }), "/tmp/afk-test-gw", { kind: "bedrock", region: "eu-north-1", property: "credentials", value: "[default]" }, { model: "http://fw:8080" });
    expect(bedrock.env.ANTHROPIC_DEFAULT_FABLE_MODEL).toBeUndefined();
  });

  it("sends a Bedrock session's requests unsigned, for the gateway to sign", async () => {
    const l = await gatewayLaunch(account("bedrock", { region: "eu-north-1" }), "/tmp/afk-test-gw", { kind: "bedrock", region: "eu-north-1", property: "credentials", value: "[default]" }, { model: "http://fw:8080" });
    expect(l.env.CLAUDE_CODE_SKIP_BEDROCK_AUTH).toBe("1");
    expect(l.env.ENABLE_TOOL_SEARCH).toBeUndefined();
    expect(l.settings).toEqual({});
    expect(l.routed).toBe(true);
  });

  it("gives a Kiro session only a stand-in key, for the gateway to overwrite (AFK-6740)", async () => {
    const l = await gatewayLaunch(account("kiro", { region: "eu-central-1" }), "/tmp/afk-test-gw", { kind: "kiro", region: "eu-central-1", value: "Bearer ksk_real" }, { model: "http://fw:8080" });
    expect(l).toEqual({ env: { KIRO_API_KEY: placeholderFor("KIRO_API_KEY") }, settings: {}, routed: true });
    expect(JSON.stringify(l)).not.toContain("ksk_real");
  });

  it("points a Kiro engine's telemetry at the forwarder's telemetry listener, with no OTLP headers (AFK-7065, AFK-9773)", async () => {
    const kiro = (region: string) =>
      gatewayLaunch(account("kiro", { region }), "/tmp/afk-test-gw", { kind: "kiro", region, value: "Bearer ksk_real" }, { model: "http://fw:8080", telemetry: "http://fw:4318" });
    expect((await kiro("eu-central-1")).env).toEqual({ KIRO_API_KEY: placeholderFor("KIRO_API_KEY"), OTEL_EXPORTER_OTLP_ENDPOINT: "http://fw:4318" });
    expect((await kiro("us-east-1")).env.OTEL_EXPORTER_OTLP_ENDPOINT).toBe("http://fw:4318");
    expect(JSON.stringify(await kiro("eu-central-1"))).not.toContain("ksk_real");
    // A region the engine knows no collector for gets no endpoint, as Kiro's own clients send it nothing.
    expect((await kiro("ap-south-1")).env).toEqual({ KIRO_API_KEY: placeholderFor("KIRO_API_KEY") });
    expect(kiroTelemetryHost("eu-central-1")).toBe("telemetry.eu-central-1.kiro.dev");
    expect(kiroTelemetryHost("ap-south-1")).toBeNull();
  });
});

describe("writing what a gateway injects", () => {
  it("logs in as the client's own gateway-writer, writes under its path, and revokes the token", async () => {
    const { setGatewayWriterFetchForTests, writeForClient } = await import("./writer");
    const calls: { url: string; method: string; body: string | undefined; token: string | null }[] = [];
    setGatewayWriterFetchForTests((async (url: string, init: RequestInit) => {
      calls.push({ url, method: String(init.method), body: init.body as string | undefined, token: (init.headers as Record<string, string>)["x-vault-token"] ?? null });
      const body = url.endsWith("/auth/jwt-cells/login") ? { auth: { client_token: "hvs.writer" } } : {};
      return new Response(JSON.stringify(body), { status: 200 });
    }) as never);
    const before = process.env.AFK_CELLS_OPENBAO_ADDR;
    process.env.AFK_CELLS_OPENBAO_ADDR = "http://bao:8200";
    try {
      await writeForClient("c1", [{ path: "board/clients/c1/claude", key: "c1-claude", data: { value: "sk-real" } }]);
      expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
        "POST http://bao:8200/v1/auth/jwt-cells/login",
        "POST http://bao:8200/v1/gateway/data/board/clients/c1/claude",
        "POST http://bao:8200/v1/auth/token/revoke-self",
      ]);
      const login = JSON.parse(calls[0].body!);
      expect(login.role).toBe("gateway-writer");
      expect(JSON.parse(Buffer.from(login.jwt.split(".")[1], "base64url").toString())).toMatchObject({ client: "c1", purpose: "gateway-writer", cell: "hub" });
      expect(calls[1].token).toBe("hvs.writer");
      delete process.env.AFK_CELLS_OPENBAO_ADDR;
      await expect(writeForClient("c1", [{ path: "x", key: "x", data: {} }])).rejects.toThrow(/AFK_CELLS_OPENBAO_ADDR/);
    } finally {
      if (before === undefined) delete process.env.AFK_CELLS_OPENBAO_ADDR;
      else process.env.AFK_CELLS_OPENBAO_ADDR = before;
      setGatewayWriterFetchForTests(null);
    }
  });

  it("writes into its gateway's Secret, by the orders' keys, where the hub has no OpenBao (AFK-1507)", async () => {
    const { writeForClient, gatewayWritable } = await import("./writer");
    const { setKubeForTests } = await import("../cells/kube");
    const store = new Map<string, any>();
    const calls: string[] = [];
    setKubeForTests({
      async get(p) {
        calls.push(`GET ${p}`);
        return store.get(p) ?? null;
      },
      async create(p, body: any) {
        calls.push(`POST ${p}`);
        store.set(`${p}/${body.metadata.name}`, { ...body, metadata: { ...body.metadata, resourceVersion: "1" } });
        return body;
      },
      async replace(p, body: any) {
        calls.push(`PUT ${p}`);
        if (body.metadata.resourceVersion !== store.get(p)?.metadata.resourceVersion) throw new Error(`PUT ${p}: the cluster's API answered 409 conflict`);
        store.set(p, { ...body, metadata: { ...body.metadata, resourceVersion: "2" } });
        return body;
      },
      async remove() {},
    });
    const before = { secret: process.env.AFK_GATEWAY_SECRET, ns: process.env.AFK_CELLS_CERT_NAMESPACE, addr: process.env.AFK_CELLS_OPENBAO_ADDR };
    delete process.env.AFK_CELLS_OPENBAO_ADDR;
    process.env.AFK_GATEWAY_SECRET = "afk-gateway-credentials";
    process.env.AFK_CELLS_CERT_NAMESPACE = "integration";
    try {
      expect(gatewayWritable()).toBe(true);
      await writeForClient("c1", [{ path: "integration/clients/c1/claude", key: "c1-claude", data: { value: "sk-real" } }]);
      await writeForClient("c1", [{ path: "integration/clients/c1/products/p/do/TOKEN", key: "c1-p-do-TOKEN", data: { value: "tok" } }]);
      // A sign-in slot's version goes beside it, under the key the cell's gateway reads it from (AFK-11195).
      await writeForClient("c1", [{ path: "integration/clients/c1/claude-accounts/a1", key: "c1-claude-a1", data: { value: "Bearer aoa", version: "0123456789abcdef" } }]);
      const secret = store.get("/api/v1/namespaces/integration/secrets/afk-gateway-credentials");
      expect(Object.fromEntries(Object.entries(secret.data).map(([k, v]) => [k, Buffer.from(v as string, "base64").toString()]))).toEqual({
        "c1-claude": "sk-real",
        "c1-p-do-TOKEN": "tok",
        "c1-claude-a1": "Bearer aoa",
        "c1-claude-a1.version": "0123456789abcdef",
      });
      expect(calls[1]).toBe("POST /api/v1/namespaces/integration/secrets");
      expect(calls.at(-1)).toBe("PUT /api/v1/namespaces/integration/secrets/afk-gateway-credentials");
      delete process.env.AFK_GATEWAY_SECRET;
      expect(gatewayWritable()).toBe(false);
    } finally {
      for (const [k, v] of [["AFK_GATEWAY_SECRET", before.secret], ["AFK_CELLS_CERT_NAMESPACE", before.ns], ["AFK_CELLS_OPENBAO_ADDR", before.addr]] as const) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      setKubeForTests(null);
    }
  });
});

describe("a client's Claude slot when its account changes (AFK-1571)", () => {
  it("rewrites the slot at the next poll, with no dispatch between, and never sends a secret under another account's header", async () => {
    const { createAccount } = await import("../store/bound/accounts");
const { addCell } = await import("../store/bound/cells");
const { createClient, updateClient } = await import("../store/bound/clients");
const { putEgressEntry } = await import("../store/bound/egress");
const { setPool } = await import("../store/bound/pools");
const { createProduct } = await import("../store/bound/products");
    const { setGatewayWriterFetchForTests } = await import("./writer");
    const dir = mkdtempSync(join(tmpdir(), "afk-gw-slot-"));
    writeFileSync(join(dir, "max.token"), "sk-ant-oat-max\n");
    writeFileSync(join(dir, "api.token"), JSON.stringify({ apiKey: "sk-ant-api-key" }));
    const tag = Math.random().toString(36).slice(2, 8);
    const cell = await addCell(`cell-${tag}`, "Test cell");
    const client = await createClient(`Client ${tag}`);
    const max = await createAccount(`Max ${tag}`, join(dir, "max.token"), { provider: "subscription" });
    const api = await createAccount(`API ${tag}`, join(dir, "api.token"), { provider: "anthropic" });
    const lost = await createAccount(`Lost ${tag}`, join(dir, "missing.token"), { provider: "anthropic" });
    await updateClient(client.id, { cellId: cell.id });
    await setPool({ kind: "client", id: client.id }, [{ accountId: max.id }]);
    // An inspected Anthropic host, as an entry names it: the header follows the slot, never the entry (AFK-1573).
    const product = await createProduct(`p-${tag}`, { clientId: client.id });
    await putEgressEntry(product.id, "api.anthropic.com", 443, { mode: "inspect", inject: [{ header: "x-api-key", credential: "@claude" }] }, "", "x");

    const writes: string[] = [];
    setGatewayWriterFetchForTests((async (url: string, init: RequestInit) => {
      if (url.includes("/v1/gateway/data/")) writes.push(JSON.parse(init.body as string).data.value);
      const body = url.endsWith("/auth/jwt-cells/login") ? { auth: { client_token: "hvs.writer" } } : {};
      return new Response(JSON.stringify(body), { status: 200 });
    }) as never);
    const before = process.env.AFK_CELLS_OPENBAO_ADDR;
    process.env.AFK_CELLS_OPENBAO_ADDR = "http://bao:8200";
    const model = async () => {
      const c = (await gatewayOrders(cell.id)).clients.find((c) => c.id === client.id)!;
      const inspected = c.products.find((p) => p.id === product.id && !p.job)!.entries.find((e) => e.host === "api.anthropic.com")!;
      expect(inspected.inject ?? []).toEqual(c.model ? [c.model] : []);
      return c.model;
    };
    try {
      // A dispatch on the subscription writes its setup-token.
      await writeGatewayCredentials({ clientId: client.id, productId: null, productSlug: null, job: "do", account: max, credentials: {} });
      expect(writes).toEqual(["Bearer sk-ant-oat-max"]);
      expect(await model()).toEqual({ header: "authorization", credential: claudeKey(client.id) });
      expect(writes).toHaveLength(1);

      // Switched to the API key, with no dispatch: the poll rewrites the slot and says x-api-key.
      await setPool({ kind: "client", id: client.id }, [{ accountId: api.id }]);
      expect(await model()).toEqual({ header: "x-api-key", credential: claudeKey(client.id) });
      expect(writes).toEqual(["Bearer sk-ant-oat-max", "sk-ant-api-key"]);
      expect((await writtenCredentials())[claudeKey(client.id)]).toMatchObject({ account: api.id, provider: "anthropic" });
      await model();
      expect(writes).toHaveLength(2);

      // And back.
      await setPool({ kind: "client", id: client.id }, [{ accountId: max.id }]);
      expect(await model()).toEqual({ header: "authorization", credential: claudeKey(client.id) });
      expect(writes.at(-1)).toBe("Bearer sk-ant-oat-max");

      // An account whose secret can't be read leaves the slot as it was, under its own header.
      await setPool({ kind: "client", id: client.id }, [{ accountId: lost.id }]);
      expect(await model()).toEqual({ header: "authorization", credential: claudeKey(client.id) });
      expect(writes).toHaveLength(3);
    } finally {
      if (before === undefined) delete process.env.AFK_CELLS_OPENBAO_ADDR;
      else process.env.AFK_CELLS_OPENBAO_ADDR = before;
      setGatewayWriterFetchForTests(null);
    }
  });
});

describe("a client's Claude slot on its pool (AFK-2754)", () => {
  it("keeps the slot's account while it has room, moves it to the pool's next once it's held, and leaves it where the whole pool is", async () => {
    const { createAccount, markProviderStop, clearProviderStop } = await import("../store/bound/accounts");
const { addCell } = await import("../store/bound/cells");
const { createClient } = await import("../store/bound/clients");
const { setPool } = await import("../store/bound/pools");
    const { setGatewayWriterFetchForTests } = await import("./writer");
    const dir = mkdtempSync(join(tmpdir(), "afk-gw-pool-"));
    writeFileSync(join(dir, "first.token"), JSON.stringify({ apiKey: "sk-ant-api-first" }));
    writeFileSync(join(dir, "second.token"), JSON.stringify({ apiKey: "sk-ant-api-second" }));
    const tag = Math.random().toString(36).slice(2, 8);
    const cell = await addCell(`cell-${tag}`, "Test cell");
    const client = await createClient(`Pooled ${tag}`);
    const first = await createAccount(`First ${tag}`, join(dir, "first.token"), { provider: "anthropic" });
    const second = await createAccount(`Second ${tag}`, join(dir, "second.token"), { provider: "anthropic" });
    const { updateClient } = await import("../store/bound/clients");
    await updateClient(client.id, { cellId: cell.id });
    await setPool({ kind: "client", id: client.id }, [{ accountId: first.id }, { accountId: second.id }]);
    const writes: string[] = [];
    setGatewayWriterFetchForTests((async (url: string, init: RequestInit) => {
      if (url.includes("/v1/gateway/data/")) writes.push(JSON.parse(init.body as string).data.value);
      const body = url.endsWith("/auth/jwt-cells/login") ? { auth: { client_token: "hvs.writer" } } : {};
      return new Response(JSON.stringify(body), { status: 200 });
    }) as never);
    const before = { bao: process.env.AFK_CELLS_OPENBAO_ADDR, hub: process.env.AFK_HUB };
    process.env.AFK_CELLS_OPENBAO_ADDR = "http://bao:8200";
    process.env.AFK_HUB = "1";
    const slot = async () => {
      await gatewayOrders(cell.id);
      return (await writtenCredentials())[claudeKey(client.id)]?.account;
    };
    try {
      // A dispatch on the second writes the slot: the poll keeps it there while it has room.
      await writeGatewayCredentials({ clientId: client.id, productId: null, productSlug: null, job: "do", account: second, credentials: {} });
      expect(await slot()).toBe(second.id);
      expect(writes).toEqual(["sk-ant-api-second"]);
      // Held, the client's one pick moves, and the slot with it.
      await markProviderStop(second.id, "spend limit reached");
      expect(await slot()).toBe(first.id);
      expect(writes.at(-1)).toBe("sk-ant-api-first");
      // Every account held: the slot stays as it was written.
      await markProviderStop(first.id, "spend limit reached");
      expect(await slot()).toBe(first.id);
      expect(writes).toHaveLength(2);
    } finally {
      await clearProviderStop(first.id);
      await clearProviderStop(second.id);
      for (const [k, v] of [["AFK_CELLS_OPENBAO_ADDR", before.bao], ["AFK_HUB", before.hub]] as const) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      setGatewayWriterFetchForTests(null);
    }
  });
});

describe("a credential naming todos, at the gateway (AFK-1780)", () => {
  it("is never written for injection, and a copy written before it named them leaves the orders", async () => {
    const { createAccount } = await import("../store/bound/accounts");
const { addCell } = await import("../store/bound/cells");
const { createClient, updateClient } = await import("../store/bound/clients");
const { createCredential, lapseTodoCredentials, setCredentialJobs } = await import("../store/bound/credentials");
const { putEgressEntry } = await import("../store/bound/egress");
const { setPool } = await import("../store/bound/pools");
const { createProduct } = await import("../store/bound/products");
const { createTodo } = await import("../store/bound/todo-writes");
    const { BY_HUMAN } = await import("../domain/todos");
    const { setGatewayWriterFetchForTests } = await import("./writer");
    const dir = mkdtempSync(join(tmpdir(), "afk-gw-todo-"));
    writeFileSync(join(dir, "api.token"), JSON.stringify({ apiKey: "sk-ant-api-key" }));
    writeFileSync(join(dir, "mac"), "mac-secret");
    const tag = Math.random().toString(36).slice(2, 8);
    const cell = await addCell(`cell-${tag}`, "Test cell");
    const client = await createClient(`Client ${tag}`);
    const api = await createAccount(`API ${tag}`, join(dir, "api.token"), { provider: "anthropic" });
    await updateClient(client.id, { cellId: cell.id });
    await setPool({ kind: "client", id: client.id }, [{ accountId: api.id }]);
    const product = await createProduct(`p-${tag}`, { clientId: client.id });
    const todo = await createTodo(product.id, "the rented Mac", BY_HUMAN);
    const mac = await createCredential({ productId: product.id }, "MAC_KEY", ["do"], join(dir, "mac"));
    await putEgressEntry(product.id, "api.mac.test", 443, { mode: "inspect", inject: [{ header: "x-auth-token", credential: "MAC_KEY" }] }, "", "x");

    const writes: string[] = [];
    setGatewayWriterFetchForTests((async (url: string, init: RequestInit) => {
      if (url.includes("/v1/gateway/data/")) writes.push(JSON.parse(init.body as string).data.value);
      const body = url.endsWith("/auth/jwt-cells/login") ? { auth: { client_token: "hvs.writer" } } : {};
      return new Response(JSON.stringify(body), { status: 200 });
    }) as never);
    const before = process.env.AFK_CELLS_OPENBAO_ADDR;
    process.env.AFK_CELLS_OPENBAO_ADDR = "http://bao:8200";
    const injected = async () => {
      const c = (await gatewayOrders(cell.id)).clients.find((c) => c.id === client.id)!;
      const doVariant = c.products.find((p) => p.id === product.id && p.job === "do");
      return doVariant?.entries.find((e) => e.host === "api.mac.test")?.inject ?? [];
    };
    const dispatch = () =>
      writeGatewayCredentials({ clientId: client.id, productId: product.id, productSlug: product.slug, job: "do", account: api, credentials: { MAC_KEY: join(dir, "mac") } });
    try {
      // Every Do's: written, and injected for the product's Dos.
      expect((await dispatch()).placeholders.size).toBe(1);
      expect(writes).toContain("mac-secret");
      expect(await injected()).toHaveLength(1);

      // Named to one todo: the copy already written leaves the orders, and no dispatch writes it again.
      await setCredentialJobs(mac.id, ["do"], [todo.ref]);
      expect(await injected()).toEqual([]);
      writes.length = 0;
      expect((await dispatch()).placeholders.size).toBe(0);
      expect(writes).not.toContain("mac-secret");

      // Its todo closed (AFK-11139): the retired row still keeps the copy written before the naming out of the orders.
      await lapseTodoCredentials(todo.id);
      expect(await injected()).toEqual([]);
      // Nor does a live row giving the variable to another job let the Dos' copy back in.
      writeFileSync(join(dir, "mac-ops"), "mac-ops-secret");
      await createCredential({ productId: product.id }, "MAC_KEY", ["ops_manager"], join(dir, "mac-ops"));
      expect(await injected()).toEqual([]);

      // A live row for every Do beside it (AFK-12269): written, injected, and kept by the dropped sweep.
      writeFileSync(join(dir, "mac-live"), "mac-secret");
      await createCredential({ productId: product.id }, "MAC_KEY", ["do"], join(dir, "mac-live"));
      writes.length = 0;
      expect((await dispatch()).placeholders.size).toBe(1);
      expect(writes).toContain("mac-secret");
      expect(await injected()).toHaveLength(1);
      const macKeys = Object.entries(await writtenCredentials()).filter(([, w]) => w.product === product.id && w.envVar === "MAC_KEY").map(([key]) => key);
      expect(macKeys).not.toEqual([]);
      const cleared = await clearDroppedSlots();
      expect(cleared.filter((key) => macKeys.includes(key))).toEqual([]);
      expect(await injected()).toHaveLength(1);
    } finally {
      if (before === undefined) delete process.env.AFK_CELLS_OPENBAO_ADDR;
      else process.env.AFK_CELLS_OPENBAO_ADDR = before;
      setGatewayWriterFetchForTests(null);
    }
  });
});

describe("a kubeconfig reaching two clusters, at the gateway (AFK-1933)", () => {
  it("writes each cluster's token as its own slot, injects each on its own host, and leaves the pod neither", async () => {
    const { createAccount } = await import("../store/bound/accounts");
const { addCell } = await import("../store/bound/cells");
const { createClient, updateClient } = await import("../store/bound/clients");
const { createCredential } = await import("../store/bound/credentials");
const { putEgressEntry } = await import("../store/bound/egress");
const { setPool } = await import("../store/bound/pools");
const { createProduct } = await import("../store/bound/products");
    const { setGatewayWriterFetchForTests } = await import("./writer");
    const dir = mkdtempSync(join(tmpdir(), "afk-gw-kube-"));
    writeFileSync(join(dir, "api.token"), JSON.stringify({ apiKey: "sk-ant-api-key" }));
    const kubeconfig = [
      "apiVersion: v1",
      "kind: Config",
      "clusters:",
      "  - name: one",
      "    cluster: { server: 'https://one.k8s.test' }",
      "  - name: two",
      "    cluster: { server: 'https://two.k8s.test' }",
      "users:",
      "  - name: one",
      "    user: { token: one-sa-token }",
      "  - name: two",
      "    user: { token: two-sa-token }",
      "",
    ].join("\n");
    writeFileSync(join(dir, "kube"), kubeconfig);
    const tag = Math.random().toString(36).slice(2, 8);
    const cell = await addCell(`cell-${tag}`, "Test cell");
    const client = await createClient(`Client ${tag}`);
    const api = await createAccount(`API ${tag}`, join(dir, "api.token"), { provider: "anthropic" });
    await updateClient(client.id, { cellId: cell.id });
    await setPool({ kind: "client", id: client.id }, [{ accountId: api.id }]);
    const product = await createProduct(`p-${tag}`, { clientId: client.id });
    await createCredential({ productId: product.id }, "KUBECONFIG", ["do"], join(dir, "kube"));
    const bind = (field: string) => ({ mode: "inspect" as const, upgrades: ["websocket"], inject: [{ header: "authorization", credential: "KUBECONFIG", prefix: "Bearer ", field }] });
    await putEgressEntry(product.id, "one.k8s.test", 443, bind("users.0.user.token"), "", "x");
    await putEgressEntry(product.id, "two.k8s.test", 443, bind("users.1.user.token"), "", "x");

    const writes: { path: string; value: string }[] = [];
    setGatewayWriterFetchForTests((async (url: string, init: RequestInit) => {
      if (url.includes("/v1/gateway/data/")) writes.push({ path: url, value: JSON.parse(init.body as string).data.value });
      const body = url.endsWith("/auth/jwt-cells/login") ? { auth: { client_token: "hvs.writer" } } : {};
      return new Response(JSON.stringify(body), { status: 200 });
    }) as never);
    const before = process.env.AFK_CELLS_OPENBAO_ADDR;
    process.env.AFK_CELLS_OPENBAO_ADDR = "http://bao:8200";
    try {
      const { placeholders } = await writeGatewayCredentials({ clientId: client.id, productId: product.id, productSlug: product.slug, job: "do", account: api, credentials: { KUBECONFIG: join(dir, "kube") } });
      const kube = writes.filter((w) => w.path.includes("/KUBECONFIG"));
      expect(kube.map((w) => w.value).sort()).toEqual(["Bearer one-sa-token", "Bearer two-sa-token"]);
      expect(new Set(kube.map((w) => w.path)).size).toBe(2);

      // The pod keeps both clusters' servers, and neither token.
      const pod = placeholders.get(join(dir, "kube"))!;
      expect(pod).not.toMatch(/one-sa-token|two-sa-token/);
      const read = parseYaml(pod);
      expect(read.users.map((u: { user: { token: string } }) => u.user.token)).toEqual([placeholderFor("KUBECONFIG"), placeholderFor("KUBECONFIG")]);
      expect(read.clusters.map((c: { cluster: { server: string } }) => c.cluster.server)).toEqual(["https://one.k8s.test", "https://two.k8s.test"]);

      // Each host is given its own cluster's slot, and only the Do's variant has them.
      const c = (await gatewayOrders(cell.id)).clients.find((c) => c.id === client.id)!;
      const inject = (job: string | undefined, host: string) => c.products.find((p) => p.id === product.id && p.job === job)?.entries.find((e) => e.host === host)?.inject ?? [];
      const one = inject("do", "one.k8s.test");
      const two = inject("do", "two.k8s.test");
      expect(one).toHaveLength(1);
      expect(two).toHaveLength(1);
      expect(one[0].credential).not.toBe(two[0].credential);
      expect(inject(undefined, "one.k8s.test")).toEqual([]);
    } finally {
      if (before === undefined) delete process.env.AFK_CELLS_OPENBAO_ADDR;
      else process.env.AFK_CELLS_OPENBAO_ADDR = before;
      setGatewayWriterFetchForTests(null);
    }
  });
});

describe("a credential lacking a field an entry binds (AFK-4544)", () => {
  it("skips that one binding, writes its earlier slot empty and forgets it, says so, and still writes the session's other credentials", async () => {
    const { createAccount } = await import("../store/bound/accounts");
const { addCell } = await import("../store/bound/cells");
const { createClient, updateClient } = await import("../store/bound/clients");
const { createCredential } = await import("../store/bound/credentials");
const { putEgressEntry } = await import("../store/bound/egress");
const { setPool } = await import("../store/bound/pools");
const { createProduct } = await import("../store/bound/products");
    const { setGatewayWriterFetchForTests } = await import("./writer");
    const dir = mkdtempSync(join(tmpdir(), "afk-gw-short-"));
    writeFileSync(join(dir, "api.token"), JSON.stringify({ apiKey: "sk-ant-api-key" }));
    const kubeconfig = (n: number) =>
      [
        "apiVersion: v1",
        "kind: Config",
        "clusters:",
        ...["one", "two"].slice(0, n).flatMap((c) => [`  - name: ${c}`, `    cluster: { server: 'https://${c}.k8s.test' }`]),
        "users:",
        ...["one", "two"].slice(0, n).flatMap((c) => [`  - name: ${c}`, `    user: { token: ${c}-sa-token }`]),
        "",
      ].join("\n");
    writeFileSync(join(dir, "kube"), kubeconfig(2));
    writeFileSync(join(dir, "mac"), "mac-key\n");
    const tag = Math.random().toString(36).slice(2, 8);
    const cell = await addCell(`cell-${tag}`, "Test cell");
    const client = await createClient(`Client ${tag}`);
    const api = await createAccount(`API ${tag}`, join(dir, "api.token"), { provider: "anthropic" });
    await updateClient(client.id, { cellId: cell.id });
    await setPool({ kind: "client", id: client.id }, [{ accountId: api.id }]);
    const product = await createProduct(`p-${tag}`, { clientId: client.id });
    await createCredential({ productId: product.id }, "KUBECONFIG", ["do"], join(dir, "kube"));
    await createCredential({ productId: product.id }, "MAC_KEY", ["do"], join(dir, "mac"));
    const bind = (field: string) => ({ mode: "inspect" as const, inject: [{ header: "authorization", credential: "KUBECONFIG", prefix: "Bearer ", field }] });
    await putEgressEntry(product.id, "one.k8s.test", 443, bind("users.0.user.token"), "", "x");
    await putEgressEntry(product.id, "two.k8s.test", 443, bind("users.1.user.token"), "", "x");
    await putEgressEntry(product.id, "mac.test", 443, { mode: "inspect", inject: [{ header: "x-api-key", credential: "MAC_KEY" }] }, "", "x");

    const writes: { path: string; value: string }[] = [];
    setGatewayWriterFetchForTests((async (url: string, init: RequestInit) => {
      if (url.includes("/v1/gateway/data/")) writes.push({ path: url, value: JSON.parse(init.body as string).data.value });
      const body = url.endsWith("/auth/jwt-cells/login") ? { auth: { client_token: "hvs.writer" } } : {};
      return new Response(JSON.stringify(body), { status: 200 });
    }) as never);
    const before = process.env.AFK_CELLS_OPENBAO_ADDR;
    process.env.AFK_CELLS_OPENBAO_ADDR = "http://bao:8200";
    const write = () =>
      writeGatewayCredentials({ clientId: client.id, productId: product.id, productSlug: product.slug, job: "do", account: api, credentials: { KUBECONFIG: join(dir, "kube"), MAC_KEY: join(dir, "mac") } });
    const inject = async (host: string) =>
      (await gatewayOrders(cell.id)).clients.find((c) => c.id === client.id)!.products.find((p) => p.id === product.id && p.job === "do")?.entries.find((e) => e.host === host)?.inject ?? [];
    try {
      // Both clusters' slots written while the kubeconfig had both contexts.
      expect((await write()).skipped).toEqual([]);
      expect(await inject("two.k8s.test")).toHaveLength(1);

      // Pasted again with one context: the second binding is skipped, and nothing else is.
      writeFileSync(join(dir, "kube"), kubeconfig(1));
      writes.length = 0;
      const { skipped, placeholders } = await write();
      expect(skipped.map((m) => [m.envVar, m.field])).toEqual([["KUBECONFIG", "users.1.user.token"]]);
      expect(writes.filter((w) => /KUBECONFIG|MAC_KEY/.test(w.path)).map((w) => w.value).sort()).toEqual(["", "Bearer one-sa-token", "mac-key"]);
      // The skipped binding's earlier value is written empty in the same batch (AFK-7954), and only while it was recorded.
      expect(writes.filter((w) => w.value === "").map((w) => w.path)).toEqual([expect.stringMatching(/\/KUBECONFIG--users-1-user-token$/)]);
      writes.length = 0;
      await write();
      expect(writes.filter((w) => w.value === "")).toEqual([]);
      expect(await inject("one.k8s.test")).toHaveLength(1);
      expect(await inject("mac.test")).toHaveLength(1);
      // The host whose field is gone is left uninjected: its earlier slot is forgotten.
      expect(await inject("two.k8s.test")).toEqual([]);
      // The pod keeps the one cluster's server, and not its token.
      const pod = placeholders.get(join(dir, "kube"))!;
      expect(pod).not.toMatch(/one-sa-token/);
      expect(parseYaml(pod).users.map((u: { user: { token: string } }) => u.user.token)).toEqual([placeholderFor("KUBECONFIG")]);

      // Pasted as one line, its line breaks lost (AFK-12132): both bindings skipped, said without its content, and the
      // pod given the placeholder alone, while the session's other credential is still written.
      writeFileSync(join(dir, "kube"), kubeconfig(2).replace(/\n/g, " "));
      writes.length = 0;
      const flat = await write();
      expect(flat.skipped.map((m) => m.message)).toEqual(["KUBECONFIG doesn't parse as YAML", "KUBECONFIG doesn't parse as YAML"]);
      expect(flat.placeholders.get(join(dir, "kube"))).toBe(`${placeholderFor("KUBECONFIG")}\n`);
      expect(writes.filter((w) => /MAC_KEY/.test(w.path)).map((w) => w.value)).toEqual(["mac-key"]);
      expect(JSON.stringify(writes)).not.toMatch(/sa-token/);

      // A bound field holding something other than a value: skipped, and the pod given none of it.
      writeFileSync(join(dir, "kube"), "users:\n  - user:\n      token: 1234567890123\n  - user:\n      token: { secret: nested-s3cr3t }\n");
      const odd = await write();
      expect(odd.skipped.map((m) => m.message)).toEqual(["KUBECONFIG has no value at field users.0.user.token", "KUBECONFIG has no value at field users.1.user.token"]);
      expect(odd.placeholders.get(join(dir, "kube"))).toBe(`${placeholderFor("KUBECONFIG")}\n`);
    } finally {
      if (before === undefined) delete process.env.AFK_CELLS_OPENBAO_ADDR;
      else process.env.AFK_CELLS_OPENBAO_ADDR = before;
      setGatewayWriterFetchForTests(null);
    }
  });
});

describe("a slot per account on a cell that routes by account (AFK-2758)", () => {
  it("holds a slot per (client, account) its pools hold or a live session runs on, matched on both, and freezes the client's one slot", async () => {
    const { createAccount } = await import("../store/bound/accounts");
const { addCell, reportCell } = await import("../store/bound/cells");
const { createClient, updateClient } = await import("../store/bound/clients");
const { setPool } = await import("../store/bound/pools");
const { createProduct } = await import("../store/bound/products");
const { createSession, setSessionSpawnAccount, setSessionStatus } = await import("../store/bound/sessions");
    const { setGatewayWriterFetchForTests } = await import("./writer");
    const dir = mkdtempSync(join(tmpdir(), "afk-gw-acct-"));
    writeFileSync(join(dir, "max.token"), "sk-ant-oat-max\n");
    writeFileSync(join(dir, "api.token"), JSON.stringify({ apiKey: "sk-ant-api-key" }));
    writeFileSync(join(dir, "own.token"), JSON.stringify({ apiKey: "sk-ant-api-own" }));
    writeFileSync(join(dir, "other.token"), JSON.stringify({ apiKey: "sk-ant-api-other" }));
    const tag = Math.random().toString(36).slice(2, 8);
    const cell = await addCell(`cell-${tag}`, "Test cell");
    const client = await createClient(`Accounts ${tag}`);
    const max = await createAccount(`Max ${tag}`, join(dir, "max.token"), { provider: "subscription" });
    const api = await createAccount(`API ${tag}`, join(dir, "api.token"), { provider: "anthropic" });
    const own = await createAccount(`Own ${tag}`, join(dir, "own.token"), { provider: "anthropic" });
    const other = await createAccount(`Other ${tag}`, join(dir, "other.token"), { provider: "anthropic" });
    await updateClient(client.id, { cellId: cell.id });
    await setPool({ kind: "client", id: client.id }, [{ accountId: max.id }, { accountId: api.id }]);
    const product = await createProduct(`p-${tag}`, { clientId: client.id });
    const report = (accountSlots?: boolean) =>
      reportCell(cell.id, {
        name: "Test cell",
        provider: null,
        cluster: null,
        poolType: null,
        sessionBudget: 2,
        chartVersion: null,
        agentVersion: null,
        architectures: [],
        environments: null,
        gatewayConfig: { bytes: 1, largest: "lds.yaml", largestBytes: 1, at: new Date().toISOString(), ...(accountSlots ? { accountSlots } : {}) },
      });
    const writes: { path: string; value: string }[] = [];
    setGatewayWriterFetchForTests((async (url: string, init: RequestInit) => {
      if (url.includes("/v1/gateway/data/")) writes.push({ path: url.slice(url.indexOf("/v1/gateway/data/") + 17), value: JSON.parse(init.body as string).data.value });
      const body = url.endsWith("/auth/jwt-cells/login") ? { auth: { client_token: "hvs.writer" } } : {};
      return new Response(JSON.stringify(body), { status: 200 });
    }) as never);
    const before = process.env.AFK_CELLS_OPENBAO_ADDR;
    process.env.AFK_CELLS_OPENBAO_ADDR = "http://bao:8200";
    const ofClient = async () => (await gatewayOrders(cell.id)).clients.find((c) => c.id === client.id)!;
    const slot = (a: { id: string }, header: "authorization" | "x-api-key") => ({ account: a.id, header, credential: claudeAccountKey(client.id, a.id) });
    const byId = <T extends { account: string }>(xs: T[]) => [...xs].sort((a, b) => a.account.localeCompare(b.account));
    try {
      // An agent that hasn't said it routes by account: one slot for the client, as before, and the token names none.
      await report(false);
      const old = await writeGatewayCredentials({ clientId: client.id, productId: null, productSlug: null, job: "do", account: max, credentials: {}, byAccount: false });
      expect(old.byAccount).toBe(false);
      expect((await ofClient()).accounts).toBeUndefined();
      expect(writes).toHaveLength(1);

      // It says so: each account in the client's pool gets its own slot at the poll, under its own header, before any session runs on it.
      await report(true);
      const c = await ofClient();
      expect(c.accounts).toEqual(byId([slot(max, "authorization"), slot(api, "x-api-key")]));
      expect(writes.slice(1).map((w) => w.value).sort()).toEqual(["Bearer sk-ant-oat-max", "sk-ant-api-key"]);
      expect(writes.slice(1).every((w) => w.path.includes(`/clients/${client.id}/claude-accounts/`))).toBe(true);
      const orders = await gatewayOrders(cell.id);
      for (const a of [max, api]) expect(orders.credentials.map((x) => x.key)).toContain(claudeAccountKey(client.id, a.id));
      expect(writes).toHaveLength(3);

      // A dispatch writes its account's own slot, and says so for its token.
      const w = await writeGatewayCredentials({ clientId: client.id, productId: null, productSlug: null, job: "do", account: api, credentials: {}, byAccount: true });
      expect(w.byAccount).toBe(true);
      expect(writes.at(-1)!.path).toContain(`/claude-accounts/${api.id}`);

      // The client's one slot is frozen as last written, for tokens that name no account.
      expect(c.model).toEqual({ header: "authorization", credential: claudeKey(client.id) });
      await setPool({ kind: "client", id: client.id }, [{ accountId: api.id }]);
      expect((await ofClient()).model).toEqual({ header: "authorization", credential: claudeKey(client.id) });
      expect((await writtenCredentials())[claudeKey(client.id)]).toMatchObject({ account: max.id });

      // Out of the pool and with no live session, an account's slot leaves the orders; a product's own pool brings its own.
      await setPool({ kind: "product", id: product.id }, [{ accountId: own.id }]);
      expect(byId((await ofClient()).accounts!).map((a) => a.account)).toEqual([api.id, own.id].sort());
      // A live session keeps its account's slot after the account leaves the pools.
      const session = await createSession("product", product.id, "Live");
      await setSessionSpawnAccount(session.id, max.id);
      expect(byId((await ofClient()).accounts!).map((a) => a.account)).toEqual([api.id, max.id, own.id].sort());
      await setSessionStatus(session.id, "ended");
      expect((await ofClient()).accounts!.map((a) => a.account)).not.toContain(max.id);
      // An account in no pool of the client's, with no live session, never gets one.
      expect(Object.keys(await writtenCredentials())).not.toContain(claudeAccountKey(client.id, other.id));

      // An agent that rolls back drops the slots per account again.
      await report(false);
      expect((await ofClient()).accounts).toBeUndefined();
    } finally {
      if (before === undefined) delete process.env.AFK_CELLS_OPENBAO_ADDR;
      else process.env.AFK_CELLS_OPENBAO_ADDR = before;
      setGatewayWriterFetchForTests(null);
    }
  });
});

describe("a slot per Bedrock account on a cell that signs Bedrock by account (AFK-3059)", () => {
  it("gives each Bedrock account its own signed runtime host, and its token names it, only where the agent says so", async () => {
    const { createAccount } = await import("../store/bound/accounts");
const { addCell, reportCell } = await import("../store/bound/cells");
const { createClient, updateClient } = await import("../store/bound/clients");
const { setPool } = await import("../store/bound/pools");
    const { setGatewayWriterFetchForTests } = await import("./writer");
    const dir = mkdtempSync(join(tmpdir(), "afk-gw-bedrock-"));
    writeFileSync(join(dir, "keys.json"), JSON.stringify({ accessKeyId: "AKIAONE", secretAccessKey: "secret-one" }));
    writeFileSync(join(dir, "bearer.json"), JSON.stringify({ bearerToken: "bedrock-bearer-two" }));
    writeFileSync(join(dir, "api.token"), JSON.stringify({ apiKey: "sk-ant-api-key" }));
    const tag = Math.random().toString(36).slice(2, 8);
    const cell = await addCell(`cell-${tag}`, "Test cell");
    const client = await createClient(`Bedrock ${tag}`);
    const one = await createAccount(`One ${tag}`, join(dir, "keys.json"), { provider: "bedrock", providerSettings: { region: "eu-west-2" } });
    const two = await createAccount(`Two ${tag}`, join(dir, "bearer.json"), { provider: "bedrock", providerSettings: { region: "us-east-1" } });
    const api = await createAccount(`API ${tag}`, join(dir, "api.token"), { provider: "anthropic" });
    await updateClient(client.id, { cellId: cell.id });
    await setPool({ kind: "client", id: client.id }, [{ accountId: one.id }, { accountId: two.id }, { accountId: api.id }]);
    const report = (said: { accountSlots?: boolean; bedrockSlots?: boolean }) =>
      reportCell(cell.id, {
        name: "Test cell",
        provider: null,
        cluster: null,
        poolType: null,
        sessionBudget: 2,
        chartVersion: null,
        agentVersion: null,
        architectures: [],
        environments: null,
        gatewayConfig: { bytes: 1, largest: "lds.yaml", largestBytes: 1, at: new Date().toISOString(), ...said },
      });
    const writes: { path: string; data: Record<string, string> }[] = [];
    setGatewayWriterFetchForTests((async (url: string, init: RequestInit) => {
      if (url.includes("/v1/gateway/data/")) writes.push({ path: url.slice(url.indexOf("/v1/gateway/data/") + 17), data: JSON.parse(init.body as string).data });
      const body = url.endsWith("/auth/jwt-cells/login") ? { auth: { client_token: "hvs.writer" } } : {};
      return new Response(JSON.stringify(body), { status: 200 });
    }) as never);
    const before = process.env.AFK_CELLS_OPENBAO_ADDR;
    process.env.AFK_CELLS_OPENBAO_ADDR = "http://bao:8200";
    const ofClient = async () => (await gatewayOrders(cell.id)).clients.find((c) => c.id === client.id)!;
    const dispatch = (a: Account) =>
      writeGatewayCredentials({ clientId: client.id, productId: null, productSlug: null, job: "do", account: a, credentials: {}, byAccount: true, bedrockByAccount: true });
    try {
      // An agent that routes model calls by account but not Bedrock: a Bedrock session fills the client's one slot, and its token names no account.
      await report({ accountSlots: true });
      const shared = await writeGatewayCredentials({ clientId: client.id, productId: null, productSlug: null, job: "do", account: one, credentials: {}, byAccount: true });
      expect(shared.byAccount).toBe(false);
      expect(writes.at(-1)!.path).toMatch(new RegExp(`/clients/${client.id}/claude$`));
      const before3059 = await ofClient();
      expect(before3059.bedrock).toBeUndefined();
      expect(before3059.accounts!.map((a) => a.account)).toEqual([api.id]);

      // It says it signs Bedrock by account: each Bedrock account in the pool has its own slot at the poll, on its own region's host.
      await report({ accountSlots: true, bedrockSlots: true });
      const c = await ofClient();
      const keyOne = claudeAccountKey(client.id, one.id);
      const keyTwo = claudeAccountKey(client.id, two.id);
      expect([...c.bedrock!].sort((a, b) => a.account.localeCompare(b.account))).toEqual(
        [
          { account: one.id, entry: { host: "bedrock-runtime.eu-west-2.amazonaws.com", mode: "inspect", sigv4: { service: "bedrock", region: "eu-west-2", credential: keyOne } } },
          { account: two.id, entry: { host: "bedrock-runtime.us-east-1.amazonaws.com", mode: "inspect", inject: [{ header: "authorization", credential: keyTwo }] } },
        ].sort((a, b) => a.account.localeCompare(b.account)),
      );
      // The model listener's slots are only the accounts it serves; the client's one slot is named, for tokens that name no account.
      expect(c.accounts!.map((a) => a.account)).toEqual([api.id]);
      expect(c.slot).toBe(claudeKey(client.id));
      const ofOne = writes.find((w) => w.path.endsWith(`/claude-accounts/${one.id}`))!;
      expect(ofOne.data.credentials).toContain("aws_access_key_id = AKIAONE");
      expect(writes.find((w) => w.path.endsWith(`/claude-accounts/${two.id}`))!.data.value).toBe("Bearer bedrock-bearer-two");
      const keys = (await gatewayOrders(cell.id)).credentials.map((x) => x.key);
      expect(keys).toContain(keyOne);
      expect(keys).toContain(keyTwo);

      // A Bedrock dispatch writes its own account's slot, never the client's, and its token names the account.
      const at = writes.length;
      const w = await dispatch(two);
      expect(w.byAccount).toBe(true);
      expect(writes.slice(at).map((x) => x.path)).toEqual([expect.stringMatching(new RegExp(`/claude-accounts/${two.id}$`))]);
      expect((await writtenCredentials())[claudeKey(client.id)]).toMatchObject({ account: one.id });

      // An agent that rolls back loses the Bedrock slots, and the client's one slot signs as before.
      await report({ accountSlots: true });
      const back = await ofClient();
      expect(back.bedrock).toBeUndefined();
      expect(back.slot).toBeUndefined();
    } finally {
      if (before === undefined) delete process.env.AFK_CELLS_OPENBAO_ADDR;
      else process.env.AFK_CELLS_OPENBAO_ADDR = before;
      setGatewayWriterFetchForTests(null);
    }
  });
});

describe("a Kiro account's slot on a cell that takes Kiro slots (AFK-6740)", () => {
  it("puts its key on its region's two hosts through its own slot alone, and refuses a cell that can't, research and evals", async () => {
    const { createAccount } = await import("../store/bound/accounts");
    const { addCell, reportCell } = await import("../store/bound/cells");
    const { createClient, updateClient } = await import("../store/bound/clients");
    const { setPool } = await import("../store/bound/pools");
    const { setGatewayWriterFetchForTests } = await import("./writer");
    const dir = mkdtempSync(join(tmpdir(), "afk-gw-kiro-"));
    writeFileSync(join(dir, "kiro.json"), JSON.stringify({ apiKey: "ksk_fixture_real_key_0123456789" }));
    writeFileSync(join(dir, "api.token"), JSON.stringify({ apiKey: "sk-ant-api-key" }));
    const tag = Math.random().toString(36).slice(2, 8);
    const cell = await addCell(`cell-${tag}`, "Test cell");
    const client = await createClient(`Kiro ${tag}`);
    const seat = await createAccount(`Seat ${tag}`, join(dir, "kiro.json"), { provider: "kiro", providerSettings: { region: "eu-central-1" } });
    const api = await createAccount(`API ${tag}`, join(dir, "api.token"), { provider: "anthropic" });
    await updateClient(client.id, { cellId: cell.id });
    await setPool({ kind: "client", id: client.id }, [{ accountId: seat.id }, { accountId: api.id }]);
    const report = (said: { accountSlots?: boolean; kiroSlots?: boolean }) =>
      reportCell(cell.id, {
        name: "Test cell",
        provider: null,
        cluster: null,
        poolType: null,
        sessionBudget: 2,
        chartVersion: null,
        agentVersion: null,
        architectures: [],
        environments: null,
        gatewayConfig: { bytes: 1, largest: "lds.yaml", largestBytes: 1, at: new Date().toISOString(), ...said },
      });
    const writes: { path: string; data: Record<string, string> }[] = [];
    setGatewayWriterFetchForTests((async (url: string, init: RequestInit) => {
      if (url.includes("/v1/gateway/data/")) writes.push({ path: url.slice(url.indexOf("/v1/gateway/data/") + 17), data: JSON.parse(init.body as string).data });
      const body = url.endsWith("/auth/jwt-cells/login") ? { auth: { client_token: "hvs.writer" } } : {};
      return new Response(JSON.stringify(body), { status: 200 });
    }) as never);
    const before = process.env.AFK_CELLS_OPENBAO_ADDR;
    process.env.AFK_CELLS_OPENBAO_ADDR = "http://bao:8200";
    const ofClient = async () => (await gatewayOrders(cell.id)).clients.find((c) => c.id === client.id)!;
    const dispatch = (job: string, kiro: boolean, kiroResearch = false) =>
      writeGatewayCredentials({ clientId: client.id, productId: null, productSlug: null, job, account: seat, credentials: {}, byAccount: true, bedrockByAccount: true, kiro, kiroResearch });
    const key = claudeAccountKey(client.id, seat.id);
    try {
      // An agent older than Kiro's route: no Kiro slot in its orders, nothing written, and a Kiro session's dispatch refused, saying so.
      await report({ accountSlots: true });
      const old = await ofClient();
      expect(old.kiro).toBeUndefined();
      expect(old.accounts!.map((a) => a.account)).toEqual([api.id]);
      expect(writes.some((w) => w.path.endsWith(`/claude-accounts/${seat.id}`))).toBe(false);
      await expect(dispatch("do", false)).rejects.toThrow(/older than Kiro's gateway route: upgrade the cell/);
      expect(writes.some((w) => w.path.endsWith(`/claude-accounts/${seat.id}`))).toBe(false);

      // It says it takes Kiro slots: the pooled seat has its own slot at the poll, on exactly its region's two hosts and its cloud config's (AFK-7095).
      await report({ accountSlots: true, kiroSlots: true });
      const c = await ofClient();
      expect(c.kiro).toEqual([
        {
          account: seat.id,
          entries: [
            { host: "management.eu-central-1.kiro.dev", mode: "inspect", inject: [{ header: "authorization", credential: key }] },
            { host: "runtime.eu-central-1.kiro.dev", mode: "inspect", inject: [{ header: "authorization", credential: key }] },
            {
              host: "app.kiro.dev",
              mode: "inspect",
              inject: [{ header: "authorization", credential: key }],
              rules: [{ methods: ["POST"], path: "^/service/KiroWebBearerService/operation/(GetResolvedConfigManifest|GetResolvedConfigContents)$" }],
            },
          ],
          // Its engine's collector, for the telemetry listener alone (AFK-7065): never an entry the proxy meets.
          telemetry: { host: "telemetry.eu-central-1.kiro.dev", credential: key },
        },
      ]);
      // Never on the model listener, the client's one slot, or any product's or the client's own variant.
      expect(c.accounts!.map((a) => a.account)).toEqual([api.id]);
      expect(c.model).toBeNull();
      expect(JSON.stringify(c.products)).not.toContain(key);
      expect(JSON.stringify(c.products)).not.toContain("kiro.dev");
      const slot = writes.find((w) => w.path.endsWith(`/claude-accounts/${seat.id}`))!;
      expect(slot.data).toEqual({ value: "Bearer ksk_fixture_real_key_0123456789" });
      expect((await writtenCredentials())[key]).toMatchObject({ account: seat.id, provider: "kiro", region: "eu-central-1", property: "value" });
      expect((await gatewayOrders(cell.id)).credentials.filter((x) => x.key === key)).toHaveLength(1);

      // A Do's dispatch writes the account's own slot alone, and its token names the account; the client's one slot is never written.
      const at = writes.length;
      const w = await dispatch("do", true);
      expect(w.byAccount).toBe(true);
      expect(w.route).toMatchObject({ kind: "kiro", region: "eu-central-1" });
      expect(writes.slice(at).map((x) => x.path)).toEqual([expect.stringMatching(new RegExp(`/claude-accounts/${seat.id}$`))]);
      expect(writes.some((x) => x.path.endsWith(`/clients/${client.id}/claude`))).toBe(false);
      expect((await writtenCredentials())[claudeKey(client.id)]).toBeUndefined();

      // Research runs on the Kiro account where the cell's gateway lets it through (AFK-7049), on the account's own slot alone;
      // a cell whose agent is older refuses it, saying so, and evals never run on one (plan 8e923f6d's decision 12).
      await expect(dispatch("research", true)).rejects.toThrow(/older than research on Kiro: upgrade the cell/);
      const r = writes.length;
      const research = await dispatch("research", true, true);
      expect(research.byAccount).toBe(true);
      expect(research.route).toMatchObject({ kind: "kiro", region: "eu-central-1" });
      expect(research.placeholders.size).toBe(0);
      expect(writes.slice(r).map((x) => x.path)).toEqual([expect.stringMatching(new RegExp(`/claude-accounts/${seat.id}$`))]);
      await expect(dispatch("eval", true, true)).rejects.toThrow(/eval never runs on one/);
      // Nor does a cell that routes no model call by account.
      await expect(writeGatewayCredentials({ clientId: client.id, productId: null, productSlug: null, job: "do", account: seat, credentials: {}, kiro: true })).rejects.toThrow(/upgrade the cell/);

      // An agent that rolls back loses the Kiro slot, and its key leaves the orders.
      await report({ accountSlots: true });
      expect((await ofClient()).kiro).toBeUndefined();
      expect((await gatewayOrders(cell.id)).credentials.some((x) => x.key === key)).toBe(false);
    } finally {
      if (before === undefined) delete process.env.AFK_CELLS_OPENBAO_ADDR;
      else process.env.AFK_CELLS_OPENBAO_ADDR = before;
      setGatewayWriterFetchForTests(null);
    }
  });
});

describe("a Kiro account on its holder's sign-in (AFK-8027)", () => {
  it("sends a cell its hour's access token alone, only where the cell's gateway takes a sign-in, renewed before the hour ends", async () => {
    const { readFileSync } = await import("node:fs");
    const { createAccount, getAccount } = await import("../store/bound/accounts");
    const { addCell, reportCell } = await import("../store/bound/cells");
    const { createClient, updateClient } = await import("../store/bound/clients");
    const { setPool } = await import("../store/bound/pools");
    const { setGatewayWriterFetchForTests } = await import("./writer");
    const { dropAccountSignIn, forgetAccessToken, heldAccessToken, renewKiroSignIns } = await import("../kiro-signin");
    const { IDC_STANDIN_PROFILE_ARN, idcStubFetch } = await import("../idc-stub");
    const dir = mkdtempSync(join(tmpdir(), "afk-gw-kiro-signin-"));
    // Both shapes a Kiro secret takes: a key, and a sign-in, flat beside its mark.
    const signIn = {
      signIn: "true",
      clientId: "standin-client-gw",
      clientSecret: "client-secret-never-in-a-cell",
      refreshToken: "aorStandinXrefresh-never-in-a-cell",
      idcRegion: "eu-west-2",
      startUrl: "https://fixture.awsapps.com/start",
      profileArn: IDC_STANDIN_PROFILE_ARN,
      clientSecretExpiresAt: "2027-02-14T00:00:00.000Z",
    };
    writeFileSync(join(dir, "signin.json"), JSON.stringify(signIn));
    const tag = Math.random().toString(36).slice(2, 8);
    const cell = await addCell(`cell-${tag}`, "Test cell");
    const client = await createClient(`Kiro sign-in ${tag}`);
    const holder = { id: `person-${tag}`, name: "Seat holder" };
    const mark = { startUrl: signIn.startUrl, idcRegion: "eu-west-2", profileName: "Stand-in seat", by: holder.id, at: "2026-11-18T00:00:00.000Z" };
    const seat = await createAccount(`Signed in ${tag}`, join(dir, "signin.json"), { provider: "kiro", providerSettings: { region: "eu-central-1", signIn: mark }, holder });
    await updateClient(client.id, { cellId: cell.id });
    await setPool({ kind: "client", id: client.id }, [{ accountId: seat.id }]);
    const report = (said: { kiroSignIn?: boolean }) =>
      reportCell(cell.id, {
        name: "Test cell",
        provider: null,
        cluster: null,
        poolType: null,
        sessionBudget: 2,
        chartVersion: null,
        agentVersion: null,
        architectures: [],
        environments: null,
        gatewayConfig: { bytes: 1, largest: "lds.yaml", largestBytes: 1, at: new Date().toISOString(), accountSlots: true, kiroSlots: true, ...said },
      });
    const writes: { path: string; data: Record<string, string> }[] = [];
    setGatewayWriterFetchForTests((async (url: string, init: RequestInit) => {
      if (url.includes("/v1/gateway/data/")) writes.push({ path: url.slice(url.indexOf("/v1/gateway/data/") + 17), data: JSON.parse(init.body as string).data });
      const body = url.endsWith("/auth/jwt-cells/login") ? { auth: { client_token: "hvs.writer" } } : {};
      return new Response(JSON.stringify(body), { status: 200 });
    }) as never);
    const before = process.env.AFK_CELLS_OPENBAO_ADDR;
    process.env.AFK_CELLS_OPENBAO_ADDR = "http://bao:8200";
    const ofClient = async () => (await gatewayOrders(cell.id)).clients.find((c) => c.id === client.id)!;
    const dispatch = (kiroSignIn: boolean) =>
      writeGatewayCredentials({ clientId: client.id, productId: null, productSlug: null, job: "do", account: seat, credentials: {}, byAccount: true, kiro: true, kiroSignIn });
    const slotWrites = () => writes.filter((w) => w.path.endsWith(`/claude-accounts/${seat.id}`));
    const neither = () => {
      for (const secret of [signIn.clientSecret, signIn.refreshToken, signIn.clientId]) expect(JSON.stringify(writes)).not.toContain(secret);
    };
    // The slot as written and the version the orders carry on it (AFK-11195): `value` stays the token, as any agent reads it.
    const versioned = async (data: Record<string, string>) => expect([data, (await gatewayOrders(cell.id)).credentials.find((x) => x.key === claudeAccountKey(client.id, seat.id))?.version]).toEqual([{ value: expect.stringMatching(/^Bearer aoaStandinX/), version: expect.stringMatching(/^[0-9a-f]{16}$/) }, data.version]);
    try {
      forgetAccessToken(seat.id);
      // A cell whose gateway can't put a sign-in in: no slot in its orders, and a session's dispatch refused in the plan's words.
      await report({});
      expect((await ofClient()).kiro ?? []).toEqual([]);
      await expect(dispatch(false)).rejects.toThrow(
        new Error(`Signed in ${tag} runs on a sign-in, and this cell's gateway can't put one in yet: upgrade the cell before its sessions run on it`),
      );
      expect(slotWrites()).toEqual([]);

      // One that can: the slot holds the hour's access token alone, traded on the hub from the refresh token.
      await report({ kiroSignIn: true });
      expect((await ofClient()).kiro?.map((k) => k.account)).toEqual([seat.id]);
      const [first] = slotWrites();
      await versioned(first.data);
      neither();
      const w = await dispatch(true);
      expect(w.route).toMatchObject({ kind: "kiro", region: "eu-central-1" });
      neither();

      // The renewal, before the hour ends: a new access token, written to the same slot and nothing else.
      const at = writes.length;
      await renewKiroSignIns(Date.now() + 45 * 60_000);
      const renewed = writes.slice(at);
      expect(renewed.map((x) => x.path)).toEqual([first.path]);
      await versioned(renewed[0].data);
      expect([renewed[0].data.value === first.data.value, renewed[0].data.version === first.data.version]).toEqual([false, false]);
      neither();
      // Within the hour's first part, nothing is written again.
      const quiet = writes.length;
      await renewKiroSignIns(Date.now() + 46 * 60_000);
      expect(writes.length).toBe(quiet);

      // Dropping the sign-in (a holder change) deletes its client secret and refresh token at once, and its slot leaves the orders,
      // even while a renewal waits on Identity Center: the token it gets back is never held or written (term 4.7).
      let reached!: () => void;
      const asked = new Promise<void>((r) => (reached = r));
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      const slow = (async (url: string, init: RequestInit) => {
        reached();
        await gate;
        return idcStubFetch(url, init);
      }) as typeof fetch;
      const atDrop = writes.length;
      const later = Date.now() + 100 * 60_000;
      // The stand-in is reached through `slow` alone where the test env doesn't pick it.
      const vitest = process.env.VITEST;
      process.env.VITEST = "";
      try {
        const renewing = renewKiroSignIns(later, slow);
        await asked;
        await dropAccountSignIn((await getAccount(seat.id))!);
        release();
        await renewing;
      } finally {
        process.env.VITEST = vitest;
      }
      // The one write after the drop is its slot written empty (AFK-9290): the old holder's hour token is never left there.
      const emptied = [{ path: expect.stringContaining(`/claude-accounts/${seat.id}`), data: { value: "" } }];
      expect(writes.slice(atDrop)).toEqual(emptied);
      expect(heldAccessToken(seat.id)).toBeNull();
      expect(heldAccessToken(seat.id, later)).toBeNull();
      // A dispatch on the account as it was read before the drop finds no sign-in to put in.
      await expect(dispatch(true)).rejects.toThrow();
      expect(writes.slice(atDrop)).toEqual(emptied);
      const left = JSON.parse(readFileSync(join(dir, "signin.json"), "utf8")) as Record<string, string>;
      expect(left).toEqual({ signIn: "true", idcRegion: "eu-west-2", startUrl: signIn.startUrl, profileArn: IDC_STANDIN_PROFILE_ARN });
      expect((await getAccount(seat.id))!.providerSettings.signIn).toMatchObject({ by: null, at: null });
      expect((await gatewayOrders(cell.id)).credentials.some((x) => x.key === claudeAccountKey(client.id, seat.id))).toBe(false);
    } finally {
      if (before === undefined) delete process.env.AFK_CELLS_OPENBAO_ADDR;
      else process.env.AFK_CELLS_OPENBAO_ADDR = before;
      setGatewayWriterFetchForTests(null);
    }
  });
});

describe("a holder change on a Kiro sign-in (AFK-9290)", () => {
  it("forgets the old holder's slot even where its empty write is refused, says so, and still ends the sign-in", async () => {
    const { vi } = await import("vitest");
    const { log } = await import("../log");
    const { createAccount, getAccount } = await import("../store/bound/accounts");
    const { setGatewayWriterFetchForTests } = await import("./writer");
    const { recordWritten } = await import("./written");
    const { dropAccountSignIn } = await import("../kiro-signin");
    const dir = mkdtempSync(join(tmpdir(), "afk-gw-kiro-holder-"));
    writeFileSync(join(dir, "signin.json"), JSON.stringify({ signIn: "true", clientId: "c", clientSecret: "s", refreshToken: "aorStandinXr", idcRegion: "eu-west-2", startUrl: "https://fixture.awsapps.com/start" }));
    const tag = Math.random().toString(36).slice(2, 8);
    const mark = { startUrl: "https://fixture.awsapps.com/start", idcRegion: "eu-west-2", profileName: "Stand-in seat", by: `person-${tag}`, at: "2026-11-18T00:00:00.000Z" };
    const seat = await createAccount(`Held ${tag}`, join(dir, "signin.json"), { provider: "kiro", providerSettings: { region: "eu-central-1", signIn: mark }, holder: { id: `person-${tag}`, name: "Old holder" } });
    const key = claudeAccountKey(`client-${tag}`, seat.id);
    await recordWritten(key, { client: `client-${tag}`, remoteKey: `board/clients/client-${tag}/claude-accounts/${seat.id}`, property: "value", account: seat.id, provider: "kiro", region: "eu-central-1" });
    const asked: string[] = [];
    setGatewayWriterFetchForTests((async (url: string) => {
      if (url.endsWith("/auth/jwt-cells/login")) return new Response(JSON.stringify({ auth: { client_token: "hvs.writer" } }), { status: 200 });
      if (url.includes("/v1/gateway/data/")) {
        asked.push(url);
        return new Response("sealed", { status: 503 });
      }
      return new Response("{}", { status: 200 });
    }) as never);
    const warned = vi.spyOn(log, "warn");
    const before = process.env.AFK_CELLS_OPENBAO_ADDR;
    process.env.AFK_CELLS_OPENBAO_ADDR = "http://bao:8200";
    try {
      await dropAccountSignIn((await getAccount(seat.id))!);
      expect(asked).toHaveLength(1);
      // Out of the orders at once (term 4.7), its token left to lapse within its hour.
      expect((await writtenCredentials())[key]).toBeUndefined();
      expect(warned.mock.calls.some(([, line]) => String(line).startsWith(`${key} wasn't written empty`))).toBe(true);
      expect(warned.mock.calls.some(([, line]) => String(line).includes("forgotten without being written empty"))).toBe(true);
      expect((await getAccount(seat.id))!.providerSettings.signIn).toMatchObject({ by: null, at: null });
    } finally {
      warned.mockRestore();
      if (before === undefined) delete process.env.AFK_CELLS_OPENBAO_ADDR;
      else process.env.AFK_CELLS_OPENBAO_ADDR = before;
      setGatewayWriterFetchForTests(null);
    }
  });
});

describe("the gateway puts a Kiro sign-in in (AFK-8028)", () => {
  it("names the profile on the slot's three entries and its telemetry, only in the orders of a cell that serves the account's client and takes a sign-in", async () => {
    const { createAccount } = await import("../store/bound/accounts");
    const { addCell, reportCell } = await import("../store/bound/cells");
    const { createClient, updateClient } = await import("../store/bound/clients");
    const { setPool } = await import("../store/bound/pools");
    const { setGatewayWriterFetchForTests } = await import("./writer");
    const { forgetAccessToken } = await import("../kiro-signin");
    const { IDC_STANDIN_PROFILE_ARN } = await import("../idc-stub");
    const { KIRO_CLOUD_CONFIG_PATH } = await import("./orders");
    const dir = mkdtempSync(join(tmpdir(), "afk-gw-kiro-signin-8028-"));
    const signIn = {
      signIn: "true",
      clientId: "standin-client-8028",
      clientSecret: "client-secret-never-in-a-cell",
      refreshToken: "aorStandinXrefresh-never-in-a-cell",
      idcRegion: "eu-west-2",
      startUrl: "https://fixture.awsapps.com/start",
      profileArn: IDC_STANDIN_PROFILE_ARN,
      clientSecretExpiresAt: "2027-02-14T00:00:00.000Z",
    };
    writeFileSync(join(dir, "signin.json"), JSON.stringify(signIn));
    const tag = Math.random().toString(36).slice(2, 8);
    // The account's client's cell, and another cell serving a client whose pool doesn't hold the account.
    const [cell, other] = [await addCell(`cell-${tag}`, "Test cell"), await addCell(`other-${tag}`, "Other cell")];
    const [client, stranger] = [await createClient(`Kiro sign-in 8028 ${tag}`), await createClient(`Stranger ${tag}`)];
    const holder = { id: `person-${tag}`, name: "Seat holder" };
    const mark = { startUrl: signIn.startUrl, idcRegion: "eu-west-2", profileName: "Stand-in seat", by: holder.id, at: "2026-11-18T00:00:00.000Z" };
    const seat = await createAccount(`Signed in 8028 ${tag}`, join(dir, "signin.json"), { provider: "kiro", providerSettings: { region: "eu-central-1", signIn: mark }, holder });
    await updateClient(client.id, { cellId: cell.id });
    await updateClient(stranger.id, { cellId: other.id });
    await setPool({ kind: "client", id: client.id }, [{ accountId: seat.id }]);
    const report = (id: string, kiroSignIn: boolean) =>
      reportCell(id, {
        name: "Test cell",
        provider: null,
        cluster: null,
        poolType: null,
        sessionBudget: 2,
        chartVersion: null,
        agentVersion: null,
        architectures: [],
        environments: null,
        gatewayConfig: { bytes: 1, largest: "lds.yaml", largestBytes: 1, at: new Date().toISOString(), accountSlots: true, kiroSlots: true, ...(kiroSignIn ? { kiroSignIn } : {}) },
      });
    const writes: { path: string; data: Record<string, string> }[] = [];
    setGatewayWriterFetchForTests((async (url: string, init: RequestInit) => {
      if (url.includes("/v1/gateway/data/")) writes.push({ path: url.slice(url.indexOf("/v1/gateway/data/") + 17), data: JSON.parse(init.body as string).data });
      const body = url.endsWith("/auth/jwt-cells/login") ? { auth: { client_token: "hvs.writer" } } : {};
      return new Response(JSON.stringify(body), { status: 200 });
    }) as never);
    const before = process.env.AFK_CELLS_OPENBAO_ADDR;
    process.env.AFK_CELLS_OPENBAO_ADDR = "http://bao:8200";
    const key = claudeAccountKey(client.id, seat.id);
    try {
      forgetAccessToken(seat.id);
      await report(cell.id, true);
      await report(other.id, true);
      const orders = await gatewayOrders(cell.id);
      const [slot] = orders.clients.find((c) => c.id === client.id)!.kiro!;
      expect(slot.account).toBe(seat.id);
      expect(slot.entries.map((e) => [e.host, e.kiroSignIn])).toEqual([
        ["management.eu-central-1.kiro.dev", { profileArn: IDC_STANDIN_PROFILE_ARN }],
        ["runtime.eu-central-1.kiro.dev", { profileArn: IDC_STANDIN_PROFILE_ARN }],
        // The stand-in's profile is in eu-central-1, where Kiro's web service has no cell (AFK-10541).
        ["app.kiro.dev", { profileArn: IDC_STANDIN_PROFILE_ARN, cbor: true, web: true, noCloudCell: true }],
      ]);
      expect(slot.entries[2].rules).toEqual([{ methods: ["POST"], path: KIRO_CLOUD_CONFIG_PATH }]);
      expect(slot.telemetry).toEqual({ host: kiroTelemetryHost("eu-central-1"), credential: key, signIn: true });
      expect(orders.credentials.map((x) => x.key)).toContain(key);
      expect((await writtenCredentials())[key]).toMatchObject({ account: seat.id, provider: "kiro", region: "eu-central-1", kiroProfileArn: IDC_STANDIN_PROFILE_ARN });
      // The token was written for the account's client alone, and the other cell's orders name nothing of it (term 4.10).
      expect(writes.length).toBeGreaterThan(0);
      for (const w of writes) expect(w.path).toMatch(new RegExp(`/clients/${client.id}/claude-accounts/${seat.id}$`));
      const elsewhere = await gatewayOrders(other.id);
      expect(elsewhere.clients.map((c) => c.id)).not.toContain(client.id);
      expect(JSON.stringify(elsewhere)).not.toContain(seat.id);
      expect(JSON.stringify(elsewhere)).not.toContain(IDC_STANDIN_PROFILE_ARN);

      // Dispatch on it runs where the cell takes a sign-in (part 1's refusal lifted), and records the profile with the slot.
      const w = await writeGatewayCredentials({ clientId: client.id, productId: null, productSlug: null, job: "do", account: seat, credentials: {}, byAccount: true, kiro: true, kiroSignIn: true });
      expect(w.route).toMatchObject({ kind: "kiro", region: "eu-central-1", profileArn: IDC_STANDIN_PROFILE_ARN });

      // A cell that stops saying it takes a sign-in loses the slot, recorded as it is, rather than sending the token as a key.
      await report(cell.id, false);
      expect((await gatewayOrders(cell.id)).clients.find((c) => c.id === client.id)!.kiro ?? []).toEqual([]);
      expect((await gatewayOrders(cell.id)).credentials.some((x) => x.key === key)).toBe(false);
    } finally {
      forgetAccessToken(seat.id);
      if (before === undefined) delete process.env.AFK_CELLS_OPENBAO_ADDR;
      else process.env.AFK_CELLS_OPENBAO_ADDR = before;
      setGatewayWriterFetchForTests(null);
    }
  });
});

describe("an entry's own upstream CA, in the orders (AFK-1933)", () => {
  it("is carried to the cell for the host, in every variant that lists it", async () => {
    const { addCell } = await import("../store/bound/cells");
const { createClient, updateClient } = await import("../store/bound/clients");
const { putEgressEntry } = await import("../store/bound/egress");
const { createProduct } = await import("../store/bound/products");
    const tag = Math.random().toString(36).slice(2, 8);
    const cell = await addCell(`cell-${tag}`, "Test cell");
    const client = await createClient(`Client ${tag}`);
    // The orders carry a product's entries whatever account its client runs on, so this one runs on none.
    await updateClient(client.id, { cellId: cell.id });
    const product = await createProduct(`p-${tag}`, { clientId: client.id });
    const pem = "-----BEGIN CERTIFICATE-----\nfixture\n-----END CERTIFICATE-----\n";
    await putEgressEntry(product.id, "api.fixture.test", 443, { mode: "inspect", upstreamCa: pem }, "", "x");
    const c = (await gatewayOrders(cell.id)).clients.find((c) => c.id === client.id)!;
    const listed = c.products.filter((p) => p.id === product.id).flatMap((p) => p.entries.filter((e) => e.host === "api.fixture.test"));
    expect(listed.length).toBeGreaterThan(0);
    for (const e of listed) expect(e.upstreamCa).toBe(pem);
  });
});
