import { afterEach, describe, expect, it, vi } from "vitest";

const { writes, files, withdrawn, refusedFile } = vi.hoisted(() => ({
  writes: vi.fn(async (..._args: unknown[]) => {}),
  files: new Map<string, string>(),
  withdrawn: [] as string[],
  refusedFile: { why: null as string | null },
}));
vi.mock("../hub", async (real) => ({ ...(await real<typeof import("../hub")>()), onHub: () => true }));
vi.mock("./writer", async (real) => ({ ...(await real<typeof import("./writer")>()), gatewayWritable: () => true, writeForClient: writes }));
vi.mock("../session-files", async (real) => ({
  ...(await real<typeof import("../session-files")>()),
  putSessionFile: async (session: string, name: string, content: string) => {
    if (refusedFile.why) return { refused: refusedFile.why };
    files.set(`${session}/${name}`, content);
    return { path: `/afk-secrets/files/${name}` };
  },
  withdrawSessionFile: async (session: string, name: string) => {
    withdrawn.push(`${session}/${name}`);
    return files.delete(`${session}/${name}`);
  },
}));

import { addCell } from "../store/bound/cells";
import { createClient, updateClient } from "../store/bound/clients";
import { putDeliveryTarget } from "../store/bound/deliveries";
import { createProduct } from "../store/bound/products";
import { createSession } from "../store/bound/sessions";
import { createTodo } from "../store/bound/todo-writes";
import { BY_HUMAN } from "../domain/todos";
import { stagingClusterTools } from "../tools/staging-reads";
import type { TextTool } from "../harness-tool";
import { writeDeliverySecret } from "../delivery/secrets";
import { refreshCopyTokens } from "./copy-driver";
import { gatewayOrders } from "./orders";
import { revokeGatewayTokens } from "./revocations";
import {
  endStagingClusterLease,
  forgetLapsedStagingClusterLeases,
  leaseStagingCluster,
  parseMinter,
  setStagingClusterDeps,
  STAGING_CLUSTER_TTL_S,
  stagingClusterStands,
} from "./staging-cluster";
import { stagingClusterCredentialKey, writtenCredentials } from "./written";

const n = () => Math.random().toString(36).slice(2, 8);
const helm = { kind: "helm", repo: "afk-deploy", context: "afk-stg", credential: null, health: null };
const CA = "-----BEGIN CERTIFICATE-----\nstaging's own\n-----END CERTIFICATE-----\n";
const minterKubeconfig = (host: string) =>
  [
    "apiVersion: v1",
    "kind: Config",
    "clusters:",
    "  - name: afk-stg",
    "    cluster:",
    `      server: https://${host}:443`,
    `      certificate-authority-data: ${Buffer.from(CA).toString("base64")}`,
    "users:",
    "  - name: afk-stg-reader-minter",
    "    user:",
    "      token: the-minters-token",
    "contexts:",
    "  - name: afk-stg",
    "    context: { cluster: afk-stg, user: afk-stg-reader-minter }",
    "current-context: afk-stg",
  ].join("\n");

const minted: { host: string; ttl: number; token: string }[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  setStagingClusterDeps(null);
  minted.length = 0;
});

/** afk's own product in a cell, with a staging cluster-base target and the minter's kubeconfig pasted, as Dev Squad's hub holds them. */
async function afkWithStagingCluster(o: { lapsesIn?: number } = {}) {
  const cell = await addCell(`cell-${n()}`, "Test cell");
  const client = await createClient(`Client ${n()}`);
  await updateClient(client.id, { cellId: cell.id });
  const product = await createProduct(`afk-${n()}`, { clientId: client.id });
  vi.stubEnv("AFK_HISTORY_PLATFORM", product.slug);
  const host = `${n()}.hcp.example.test`;
  await putDeliveryTarget(product.id, "stg-hub-bundle", { ...helm, script: "deploy/cluster-base/install.sh stg-hub", place: { installation: "Staging", rung: "staging", group: "afk" } } as never);
  await putDeliveryTarget(product.id, "stg-hub", { ...helm, script: "deploy/hub/install.sh stg-hub", place: { installation: "Staging", rung: "staging", group: "afk" } } as never);
  await putDeliveryTarget(product.id, "hub-bundle", { ...helm, context: "afk-live", script: "deploy/cluster-base/install.sh hub", place: { installation: "Live", rung: "production", group: "afk" } } as never);
  await writeDeliverySecret(client.id, "afk-stg-reader", { kubeconfig: minterKubeconfig(host) });
  setStagingClusterDeps({
    mint: async (m, ttl) => {
      const token = `reader-${n()}`;
      minted.push({ host: m.host, ttl, token });
      return { token, expiresAt: new Date(Date.now() + (o.lapsesIn ?? ttl) * 1000).toISOString() };
    },
  });
  const ofProduct = async () => (await gatewayOrders(cell.id)).clients.find((c) => c.id === client.id)!.products.filter((p) => p.id === product.id);
  return { cell, client, product, host, ofProduct };
}

describe("a staging cluster's read-only identity (AFK-7223)", () => {
  it("mints two hours for the session that leased it, put in for it alone on the API host against staging's own CA, reads and can-i alone", async () => {
    const { cell, client, product, host, ofProduct } = await afkWithStagingCluster();
    const reaching = async () => (await ofProduct()).filter((p) => p.entries.some((e) => e.host === host));
    expect(await reaching()).toEqual([]);

    const session = crypto.randomUUID();
    const now = Date.now();
    const lease = await leaseStagingCluster(product, session, undefined, now);
    expect(lease).toEqual({
      target: "stg-hub-bundle",
      context: "afk-stg",
      server: `https://${host}:443`,
      expiresAt: new Date((Math.floor(now / 1000) + STAGING_CLUSTER_TTL_S) * 1000).toISOString(),
    });
    // Minted with the minter's kubeconfig, for two hours, on the cluster it names.
    expect(minted.map((m) => [m.host, m.ttl])).toEqual([[host, 7200]]);
    const key = stagingClusterCredentialKey(client.id, product.id, session);
    expect((await writtenCredentials())[key]).toMatchObject({ product: product.id, environmentHost: host, upstreamCa: CA, session, stagingCluster: "stg-hub-bundle", leasedAt: Math.floor(now / 1000) });
    const written = writes.mock.calls.at(-1)![1] as { key: string; data: { value: string } }[];
    expect(written).toEqual([{ path: expect.stringContaining(`/staging-clusters/${session}`), key, data: { value: `Bearer ${minted[0].token}` } }]);

    // That session's own variant alone reaches the host: GET and HEAD, the two self-reviews, no upgrade.
    const variants = await reaching();
    expect(variants.map((p) => [p.job ?? null, p.session ?? null])).toEqual([[null, session]]);
    expect(variants[0].entries.find((e) => e.host === host)).toEqual({
      host,
      mode: "inspect",
      upstreamCa: CA,
      rules: [
        { methods: ["GET", "HEAD"] },
        { methods: ["POST"], path: "^/apis/authorization\\.k8s\\.io/v1/selfsubjectaccessreviews$" },
        { methods: ["POST"], path: "^/apis/authorization\\.k8s\\.io/v1/selfsubjectrulesreviews$" },
      ],
      inject: [{ header: "authorization", credential: key }],
    });
    expect((await gatewayOrders(cell.id)).credentials.some((c) => c.key === key)).toBe(true);

    // A pinned copy's sweep leaves the lease alone.
    await refreshCopyTokens();
    expect((await writtenCredentials())[key]).toBeDefined();

    // The session's pod leaves Running: the lease goes with its gateway tokens.
    await revokeGatewayTokens(session, now + 1000);
    expect(await reaching()).toEqual([]);
    expect((await gatewayOrders(cell.id)).credentials.some((c) => c.key === key)).toBe(false);
    await forgetLapsedStagingClusterLeases(now + 1000);
    // Its slot written empty before the record goes (AFK-9290).
    expect(writes).toHaveBeenLastCalledWith(client.id, [{ path: expect.stringContaining(`/staging-clusters/${session}`), key, data: { value: "" } }]);
    expect((await writtenCredentials())[key]).toBeUndefined();
  });

  it("lapses after two hours, and once afk no longer declares its cluster", () => {
    const w = { stagingCluster: "stg-hub-bundle", session: "s1", leasedAt: 1_000_000 };
    const clusters = [{ target: "stg-hub-bundle", context: "afk-stg", secret: "x" }];
    const at = (s: number) => s * 1000;
    expect(stagingClusterStands(w, clusters, {}, at(1_000_000 + STAGING_CLUSTER_TTL_S - 1))).toBe(true);
    expect(stagingClusterStands(w, clusters, {}, at(1_000_000 + STAGING_CLUSTER_TTL_S))).toBe(false);
    expect(stagingClusterStands(w, clusters, { s1: 999_999 }, at(1_000_001))).toBe(true);
    expect(stagingClusterStands(w, clusters, { s1: 1_000_000 }, at(1_000_001))).toBe(false);
    expect(stagingClusterStands(w, [], {}, at(1_000_001))).toBe(false);
    expect(stagingClusterStands({ ...w, stagingCluster: undefined }, clusters, {}, at(1_000_001))).toBe(false);
  });

  it("ends at once on asking, and is renewed by leasing again", async () => {
    const { client, product, host, ofProduct } = await afkWithStagingCluster();
    const session = crypto.randomUUID();
    await leaseStagingCluster(product, session);
    await leaseStagingCluster(product, session, "stg-hub-bundle");
    expect(minted).toHaveLength(2);
    expect((await ofProduct()).filter((p) => p.session === session && p.entries.some((e) => e.host === host))).toHaveLength(1);
    const key = stagingClusterCredentialKey(client.id, product.id, session);
    expect(await endStagingClusterLease(product, session)).toBe(true);
    expect(writes).toHaveBeenLastCalledWith(client.id, [{ path: expect.stringContaining(`/staging-clusters/${session}`), key, data: { value: "" } }]);
    expect((await writtenCredentials())[key]).toBeUndefined();
    expect((await ofProduct()).some((p) => p.entries.some((e) => e.host === host))).toBe(false);
    expect(await endStagingClusterLease(product, session)).toBe(false);
  });

  it("hands a Do through staging_cluster a mode-600 kubeconfig with no token, and takes it back on end", async () => {
    const { product, host } = await afkWithStagingCluster();
    const todo = await createTodo(product.id, "Reads staging", BY_HUMAN);
    const row = await createSession("todo", todo.id, "Do", "do");
    const tool = stagingClusterTools({ productId: product.id, sessionId: row.id }).find((t) => t.name === "staging_cluster") as TextTool;
    const answer = JSON.parse(await tool.run({} as never));
    expect(answer).toMatchObject({ target: "stg-hub-bundle", context: "afk-stg", kubeconfig: "/afk-secrets/files/afk-stg.kubeconfig" });
    // The API's address and the gateway's CA, and no token of any kind.
    const file = files.get(`${row.id}/afk-stg.kubeconfig`)!;
    expect(file).toContain(`server: https://${host}:443`);
    expect(file).toContain("certificate-authority: /afk-secrets/gateway-ca.crt");
    expect(file).toContain("token: put-in-by-the-gateway");
    expect(file).not.toContain(minted[0].token);
    expect(file).not.toContain("the-minters-token");
    expect(file).not.toContain("certificate-authority-data");
    expect(JSON.parse(await tool.run({ end: true } as never))).toEqual({ ended: true });
    expect(withdrawn).toContain(`${row.id}/afk-stg.kubeconfig`);
    expect(files.has(`${row.id}/afk-stg.kubeconfig`)).toBe(false);
  });

  it("says the missing kubeconfig where its own rollback's empty write is refused, the lease kept to lapse (AFK-9290)", async () => {
    const { client, product } = await afkWithStagingCluster();
    const todo = await createTodo(product.id, "Reads staging", BY_HUMAN);
    const row = await createSession("todo", todo.id, "Do", "do");
    const tool = stagingClusterTools({ productId: product.id, sessionId: row.id }).find((t) => t.name === "staging_cluster") as TextTool;
    refusedFile.why = "the session has no files yet";
    writes.mockImplementation(async (_client: unknown, w: unknown) => {
      if ((w as { data: { value: string } }[])[0].data.value === "") throw new Error("the hub's OpenBao refused POST gateway/data: 503");
    });
    try {
      await expect(tool.run({} as never)).rejects.toThrow("no kubeconfig for afk-stg: the session has no files yet");
    } finally {
      refusedFile.why = null;
      writes.mockImplementation(async () => {});
    }
    expect((await writtenCredentials())[stagingClusterCredentialKey(client.id, product.id, row.id)]).toBeDefined();
  });

  it("refuses a token the cluster stretched past two hours", async () => {
    const { client, product } = await afkWithStagingCluster({ lapsesIn: 365 * 24 * 3600 });
    const session = crypto.randomUUID();
    await expect(leaseStagingCluster(product, session)).rejects.toThrow(/past the two hours asked for/);
    expect((await writtenCredentials())[stagingClusterCredentialKey(client.id, product.id, session)]).toBeUndefined();
  });

  it("is refused on any product but afk, on a cluster that isn't staging's, and before the minter is pasted", async () => {
    const { product } = await afkWithStagingCluster();
    await expect(leaseStagingCluster(product, crypto.randomUUID(), "hub-bundle")).rejects.toThrow(/hub-bundle is none of .*'s staging clusters \(stg-hub-bundle\)/);
    await expect(leaseStagingCluster(product, crypto.randomUUID(), "stg-hub")).rejects.toThrow(/none of .*'s staging clusters/);
    vi.stubEnv("AFK_HISTORY_PLATFORM", "someone-else");
    await expect(leaseStagingCluster(product, crypto.randomUUID())).rejects.toThrow(/is not afk/);
    const client = await createClient(`Client ${n()}`);
    const bare = await createProduct(`afk-${n()}`, { clientId: client.id });
    vi.stubEnv("AFK_HISTORY_PLATFORM", bare.slug);
    await expect(leaseStagingCluster(bare, crypto.randomUUID())).rejects.toThrow(/has no staging target that installs the cluster-base bundle/);
    await putDeliveryTarget(bare.id, "stg-hub-bundle", { ...helm, script: "deploy/cluster-base/install.sh stg-hub", place: { installation: "Staging", rung: "staging", group: "afk" } } as never);
    await expect(leaseStagingCluster(bare, crypto.randomUUID())).rejects.toThrow(/afk-stg's reader has no minter yet/);
  });

  it("reads a minter's kubeconfig only where it is one https cluster with its CA and a token", () => {
    expect(parseMinter(minterKubeconfig("api.example.test"), "ref")).toEqual({ server: "https://api.example.test:443", host: "api.example.test", port: 443, ca: CA, token: "the-minters-token" });
    expect(() => parseMinter(minterKubeconfig("api.example.test").replace("https://", "http://"), "ref")).toThrow(/isn't https/);
    expect(() => parseMinter(minterKubeconfig("api.example.test").replace(/ {6}token: .*/, ""), "ref")).toThrow(/isn't a kubeconfig/);
    expect(() => parseMinter("not: [yaml", "ref")).toThrow(/isn't a kubeconfig/);
  });
});
