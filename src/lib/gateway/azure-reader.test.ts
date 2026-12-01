import { afterEach, describe, expect, it, vi } from "vitest";

const { writes } = vi.hoisted(() => ({ writes: vi.fn(async (..._args: unknown[]) => {}) }));
vi.mock("../hub", async (real) => ({ ...(await real<typeof import("../hub")>()), onHub: () => true }));
vi.mock("./writer", async (real) => ({ ...(await real<typeof import("./writer")>()), gatewayWritable: () => true, writeForClient: writes }));

import { addCell } from "../store/bound/cells";
import { createClient, updateClient } from "../store/bound/clients";
import { createProduct } from "../store/bound/products";
import { createSession } from "../store/bound/sessions";
import { azureReadsTools } from "../tools/azure-reads";
import type { TextTool } from "../harness-tool";
import { refreshCopyTokens } from "./copy-driver";
import { gatewayOrders } from "./orders";
import { revokeGatewayTokens } from "./revocations";
import {
  ARM_HOST,
  AZURE_READER_TTL_S,
  armRules,
  azureReaderStands,
  endAzureReaderLease,
  forgetLapsedAzureReaderLeases,
  leaseAzureReader,
  readerFromEnv,
  setAzureReaderDeps,
  type AzureReader,
} from "./azure-reader";
import { azureReaderCredentialKey, writtenCredentials } from "./written";
import { log } from "../log";

const n = () => Math.random().toString(36).slice(2, 8);
const READER: AzureReader = {
  tenantId: "00000000-0000-0000-0000-00000000aaaa",
  clientId: "00000000-0000-0000-0000-00000000bbbb",
  subscriptionId: "00000000-0000-0000-0000-00000000cccc",
  namespace: "afk",
  serviceAccount: "afk-azure-reader",
};
const SUB = `/subscriptions/${READER.subscriptionId}`;

/** Entra's token endpoint, stood in for: what each trade sent, and the token it answers, which lasts 4000 s. */
const traded: { url: string; form: URLSearchParams }[] = [];
const asked: { account: string; ttl: number }[] = [];
function entra(answer: (form: URLSearchParams) => { status: number; body: unknown } = () => ({ status: 200, body: { access_token: `arm-${n()}`, expires_in: 4000 } })): typeof fetch {
  return (async (url: string | URL | Request, init?: RequestInit) => {
    const form = new URLSearchParams(String(init?.body ?? ""));
    traded.push({ url: String(url), form });
    const { status, body } = answer(form);
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  setAzureReaderDeps(null);
  traded.length = 0;
  asked.length = 0;
});

/** afk's own product in a cell, on a hub whose chart names the reader, as Dev Squad's will. */
async function afkWithReader(o: { fetch?: typeof fetch } = {}) {
  const cell = await addCell(`cell-${n()}`, "Test cell");
  const client = await createClient(`Client ${n()}`);
  await updateClient(client.id, { cellId: cell.id });
  const product = await createProduct(`afk-${n()}`, { clientId: client.id });
  vi.stubEnv("AFK_HISTORY_PLATFORM", product.slug);
  setAzureReaderDeps({
    reader: () => READER,
    accountToken: async (r, ttl) => {
      asked.push({ account: `${r.namespace}/${r.serviceAccount}`, ttl });
      return "the-accounts-federated-token";
    },
    fetch: o.fetch ?? entra(),
  });
  const ofProduct = async () => (await gatewayOrders(cell.id)).clients.find((c) => c.id === client.id)!.products.filter((p) => p.id === product.id);
  return { cell, client, product, ofProduct };
}

/** What the gateway's Envoy does with a variant's rules for one request, as `routesFor` renders them: the first route whose method and whole path match, the path read without its query. */
function passes(rules: { methods: string[]; path?: string }[], method: string, url: string): boolean {
  const path = url.split("?")[0];
  return rules.some((r) => r.methods.includes(method) && (!r.path || new RegExp(r.path).test(path)));
}

describe("Azure's reader (AFK-5537)", () => {
  it("trades the account's token at Entra for Resource Manager, asking no claims, put in for the session that leased it alone", async () => {
    const { cell, client, product, ofProduct } = await afkWithReader();
    const reaching = async () => (await ofProduct()).filter((p) => p.entries.some((e) => e.host === ARM_HOST));
    expect(await reaching()).toEqual([]);

    const session = crypto.randomUUID();
    const now = Date.now();
    const lease = await leaseAzureReader(product, session, now);
    expect(lease).toEqual({ subscriptionId: READER.subscriptionId, host: ARM_HOST, expiresAt: new Date((Math.floor(now / 1000) + AZURE_READER_TTL_S) * 1000).toISOString() });
    // The account's token, for minutes, traded at the tenant's own endpoint for Resource Manager by the client-credentials grant, with no claims, so no continuous-access token of a day (AFK-9480).
    expect(asked).toEqual([{ account: "afk/afk-azure-reader", ttl: 600 }]);
    expect(traded).toHaveLength(1);
    expect(traded[0].url).toBe(`https://login.microsoftonline.com/${READER.tenantId}/oauth2/v2.0/token`);
    expect(Object.fromEntries(traded[0].form)).toEqual({
      client_id: READER.clientId,
      scope: "https://management.azure.com/.default",
      grant_type: "client_credentials",
      client_assertion_type: "urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
      client_assertion: "the-accounts-federated-token",
    });
    const key = azureReaderCredentialKey(client.id, product.id, session);
    expect((await writtenCredentials())[key]).toMatchObject({ product: product.id, environmentHost: ARM_HOST, session, azureReader: READER.subscriptionId, leasedAt: Math.floor(now / 1000) });
    const written = writes.mock.calls.at(-1)![1] as { key: string; data: { value: string } }[];
    expect(written).toEqual([{ path: expect.stringContaining(`/azure-reader/${session}`), key, data: { value: expect.stringMatching(/^Bearer arm-/) } }]);

    // That session's own variant alone reaches the host, inspected, its token put in.
    const variants = await reaching();
    expect(variants.map((p) => [p.job ?? null, p.session ?? null])).toEqual([[null, session]]);
    expect(variants[0].entries.find((e) => e.host === ARM_HOST)).toEqual({ host: ARM_HOST, mode: "inspect", rules: armRules(READER.subscriptionId), inject: [{ header: "authorization", credential: key }] });
    expect((await gatewayOrders(cell.id)).credentials.some((c) => c.key === key)).toBe(true);

    // A pinned copy's sweep leaves the lease alone.
    await refreshCopyTokens();
    expect((await writtenCredentials())[key]).toBeDefined();

    // The session's pod leaves Running: the lease goes with its gateway tokens.
    await revokeGatewayTokens(session, now + 1000);
    expect(await reaching()).toEqual([]);
    expect((await gatewayOrders(cell.id)).credentials.some((c) => c.key === key)).toBe(false);
    await forgetLapsedAzureReaderLeases(now + 1000);
    // Its slot written empty before the record goes (AFK-9290).
    expect(writes).toHaveBeenLastCalledWith(client.id, [{ path: expect.stringContaining(`/azure-reader/${session}`), key, data: { value: "" } }]);
    expect((await writtenCredentials())[key]).toBeUndefined();
  });

  it("lets through reads under the subscription and its cost query, and nothing else Resource Manager takes", () => {
    const rules = armRules(READER.subscriptionId);
    const reads = [
      `${SUB}?api-version=2022-12-01`,
      `${SUB}/providers/Microsoft.Insights/eventtypes/management/values?api-version=2015-04-01&$filter=eventTimestamp ge '2026-11-20'`,
      `${SUB}/resourceGroups/afk-hub-rg/providers/Microsoft.ContainerService/managedClusters/afk-devsquad?api-version=2024-09-01`,
      `${SUB}/providers/Microsoft.Compute/locations/uksouth/usages?api-version=2024-07-01`,
      `${SUB}/providers/Microsoft.Consumption/budgets?api-version=2023-05-01`,
    ];
    for (const url of reads) expect(passes(rules, "GET", url), url).toBe(true);
    expect(passes(rules, "HEAD", `${SUB}/resourceGroups?api-version=2021-04-01`)).toBe(true);
    expect(passes(rules, "POST", `${SUB}/providers/Microsoft.CostManagement/query?api-version=2023-11-01`)).toBe(true);
    const refused: [string, string][] = [
      // Writes, and the POSTs that read keys or run anything.
      ["PUT", `${SUB}/resourceGroups/new?api-version=2021-04-01`],
      ["PATCH", `${SUB}/resourceGroups/afk-hub-rg?api-version=2021-04-01`],
      ["DELETE", `${SUB}/resourceGroups/afk-hub-rg?api-version=2021-04-01`],
      ["POST", `${SUB}/resourceGroups/afk-hub-rg/providers/Microsoft.Storage/storageAccounts/afkstate/listKeys?api-version=2023-05-01`],
      ["POST", `${SUB}/resourceGroups/afk-hub-rg/providers/Microsoft.ContainerService/managedClusters/afk-devsquad/runCommand?api-version=2024-09-01`],
      ["POST", `${SUB}/resourceGroups/afk-hub-rg/providers/Microsoft.CostManagement/query?api-version=2023-11-01`],
      // Another subscription, the tenant, a batch, and paths that resolve elsewhere.
      ["GET", "/subscriptions/00000000-0000-0000-0000-00000000dddd/resourceGroups?api-version=2021-04-01"],
      ["GET", "/subscriptions?api-version=2022-12-01"],
      ["GET", "/providers/Microsoft.Management/managementGroups?api-version=2021-04-01"],
      ["POST", "/batch?api-version=2020-06-01"],
      ["GET", `${SUB}/../00000000-0000-0000-0000-00000000dddd/resourceGroups`],
      ["GET", `${SUB}/./resourceGroups`],
      ["GET", `${SUB}/%2e%2e/00000000-0000-0000-0000-00000000dddd`],
      ["GET", `${SUB}0/resourceGroups`],
    ];
    for (const [method, url] of refused) expect(passes(rules, method, url), `${method} ${url}`).toBe(false);
  });

  it("lapses after an hour, once revoked, and once the hub names another subscription or none", () => {
    const w = { azureReader: READER.subscriptionId, session: "s1", leasedAt: 1_000_000 };
    const at = (s: number) => s * 1000;
    expect(azureReaderStands(w, READER, {}, at(1_000_000 + AZURE_READER_TTL_S - 1))).toBe(true);
    expect(azureReaderStands(w, READER, {}, at(1_000_000 + AZURE_READER_TTL_S))).toBe(false);
    expect(azureReaderStands(w, READER, { s1: 999_999 }, at(1_000_001))).toBe(true);
    expect(azureReaderStands(w, READER, { s1: 1_000_000 }, at(1_000_001))).toBe(false);
    expect(azureReaderStands(w, { ...READER, subscriptionId: "00000000-0000-0000-0000-00000000dddd" }, {}, at(1_000_001))).toBe(false);
    expect(azureReaderStands(w, "this hub's chart names no Azure reader (azureReader)", {}, at(1_000_001))).toBe(false);
    expect(azureReaderStands({ ...w, azureReader: undefined }, READER, {}, at(1_000_001))).toBe(false);
  });

  it("logs the lifetime Entra gave the token in seconds, and nothing of the token (AFK-9480)", async () => {
    const said = vi.spyOn(log, "info");
    const { product } = await afkWithReader({ fetch: entra(() => ({ status: 200, body: { access_token: "arm-the-token-itself", expires_in: 5025 } })) });
    const session = crypto.randomUUID();
    await leaseAzureReader(product, session);
    const lines = said.mock.calls.filter(([, message]) => String(message).includes(`session ${session} leased Azure's reader`));
    expect(lines).toHaveLength(1);
    const [, message, fields] = lines[0];
    expect(message).toMatch(/; Entra gave its token a lifetime of 5025 s$/);
    expect(fields).toEqual({ tokenLifetimeS: 5025 });
    expect(JSON.stringify(said.mock.calls)).not.toContain("the-token-itself");

    // Entra naming none, or naming it as a string, as some of its endpoints do.
    said.mockClear();
    setAzureReaderDeps({ fetch: entra(() => ({ status: 200, body: { access_token: "arm-x" } })) });
    await leaseAzureReader(product, session);
    expect(said.mock.calls.at(-1)?.slice(1)).toEqual([expect.stringMatching(/; Entra named no lifetime for its token$/), { tokenLifetimeS: null }]);
    setAzureReaderDeps({ fetch: entra(() => ({ status: 200, body: { access_token: "arm-x", expires_in: "3599" } })) });
    await leaseAzureReader(product, session);
    expect(said.mock.calls.at(-1)?.[2]).toEqual({ tokenLifetimeS: 3599 });
  });

  it("ends at once on asking, and is renewed by leasing again", async () => {
    const { client, product, ofProduct } = await afkWithReader();
    const session = crypto.randomUUID();
    await leaseAzureReader(product, session);
    await leaseAzureReader(product, session);
    expect(traded).toHaveLength(2);
    expect((await ofProduct()).filter((p) => p.session === session && p.entries.some((e) => e.host === ARM_HOST))).toHaveLength(1);
    const key = azureReaderCredentialKey(client.id, product.id, session);
    expect(await endAzureReaderLease(product, session)).toBe(true);
    expect(writes).toHaveBeenLastCalledWith(client.id, [{ path: expect.stringContaining(`/azure-reader/${session}`), key, data: { value: "" } }]);
    expect((await writtenCredentials())[key]).toBeUndefined();
    expect((await ofProduct()).some((p) => p.entries.some((e) => e.host === ARM_HOST))).toBe(false);
    expect(await endAzureReaderLease(product, session)).toBe(false);
  });

  it("writes nothing where Entra refuses the trade, naming its error and nothing of the token", async () => {
    const { client, product } = await afkWithReader({ fetch: entra(() => ({ status: 400, body: { error: "invalid_client", error_description: "AADSTS700213: No matching federated identity record found.\nTrace ID: x" } })) });
    const session = crypto.randomUUID();
    const refusal = await leaseAzureReader(product, session).catch((e: Error) => e.message);
    expect(refusal).toBe("Entra refused the reader's trade (400): invalid_client AADSTS700213: No matching federated identity record found.");
    expect((await writtenCredentials())[azureReaderCredentialKey(client.id, product.id, session)]).toBeUndefined();
  });

  it("serves afk's ops manager alone through azure_reads, and is refused on any product but afk or a hub that names no reader", async () => {
    const { product } = await afkWithReader();
    const ops = await createSession("product", product.id, "Ops manager", "ops_manager");
    const tool = (id: string) => azureReadsTools({ productId: product.id, sessionId: id }).find((t) => t.name === "azure_reads") as TextTool;
    expect(JSON.parse(await tool(ops.id).run({} as never))).toMatchObject({ subscriptionId: READER.subscriptionId, host: ARM_HOST });
    expect(JSON.parse(await tool(ops.id).run({ end: true } as never))).toEqual({ ended: true });
    const lead = await createSession("product", product.id, "Tech lead", "tech_lead");
    await expect(tool(lead.id).run({} as never)).rejects.toThrow(/only afk's ops manager reads Azure as its reader/);
    vi.stubEnv("AFK_HISTORY_PLATFORM", "someone-else");
    await expect(leaseAzureReader(product, crypto.randomUUID())).rejects.toThrow(/is not afk/);
    vi.stubEnv("AFK_HISTORY_PLATFORM", product.slug);
    setAzureReaderDeps({ reader: () => readerFromEnv({}) });
    await expect(leaseAzureReader(product, crypto.randomUUID())).rejects.toThrow(/names no Azure reader/);
  });

  it("reads the reader from the hub chart's environment only where each id is a GUID and the account a name", () => {
    const env = {
      AFK_AZURE_READER_TENANT_ID: READER.tenantId,
      AFK_AZURE_READER_CLIENT_ID: READER.clientId,
      AFK_AZURE_READER_SUBSCRIPTION_ID: READER.subscriptionId,
      AFK_AZURE_READER_ACCOUNT: "afk/afk-azure-reader",
    };
    expect(readerFromEnv(env)).toEqual(READER);
    expect(readerFromEnv({})).toMatch(/names no Azure reader/);
    expect(readerFromEnv({ ...env, AFK_AZURE_READER_SUBSCRIPTION_ID: "Azure subscription 1" })).toMatch(/isn't a GUID/);
    expect(readerFromEnv({ ...env, AFK_AZURE_READER_ACCOUNT: "afk/afk-azure-reader/x" })).toMatch(/no ServiceAccount/);
    expect(readerFromEnv({ ...env, AFK_AZURE_READER_ACCOUNT: "" })).toMatch(/no ServiceAccount/);
  });
});
