import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../hub", async (real) => ({ ...(await real<typeof import("../hub")>()), onHub: () => true }));

import { createAccount, getAccount } from "../store/bound/accounts";
import { addCell } from "../store/bound/cells";
import { createClient, updateClient } from "../store/bound/clients";
import { createProduct } from "../store/bound/products";
import { dropAccountSignIn, forgetAccessToken, renewKiroSignIns } from "../kiro-signin";
import { IDC_STANDIN_PROFILE_ARN } from "../idc-stub";
import { endAzureReaderLease, leaseAzureReader, setAzureReaderDeps } from "./azure-reader";
import { clearDroppedSlots, writeGatewayCredentials } from "./orders";
import { setGatewayWriterFetchForTests, setGatewayWriterTimeoutForTests } from "./writer";
import { azureReaderCredentialKey, azureReaderCredentialRemote, claudeAccountKey, claudeAccountRemote, holdingSlots, recordWritten, writtenCredentials } from "./written";

/*
 * AFK-9370: a clear of a gateway slot and a write of the same slot each hold
 * the slot's claim across their steps, so neither lands inside the other's.
 * Each case below forces the interleaving the claim closes: OpenBao is a map
 * of path to value, and a write lands once its hook has returned.
 */

const n = () => Math.random().toString(36).slice(2, 8);
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** What OpenBao holds at each path, every write in the order it landed, and hooks run before a write or a login lands. */
let bao: Map<string, string>;
let landed: { path: string; value: string }[];
let beforeWrite: (path: string, value: string) => Promise<void>;
let beforeLogin: () => Promise<void>;
const env = { addr: process.env.AFK_CELLS_OPENBAO_ADDR };

beforeEach(() => {
  bao = new Map();
  landed = [];
  beforeWrite = async () => {};
  beforeLogin = async () => {};
  process.env.AFK_CELLS_OPENBAO_ADDR = "http://bao:8200";
  setGatewayWriterFetchForTests((async (url: string, init: RequestInit) => {
    if (url.endsWith("/auth/jwt-cells/login")) {
      await beforeLogin();
      return new Response(JSON.stringify({ auth: { client_token: "hvs.writer" } }), { status: 200 });
    }
    if (url.includes("/v1/gateway/data/")) {
      const path = url.slice(url.indexOf("/v1/gateway/data/") + 17);
      const value = String((JSON.parse(init.body as string).data as Record<string, string>).value ?? "");
      await beforeWrite(path, value);
      bao.set(path, value);
      landed.push({ path, value });
    }
    return new Response("{}", { status: 200 });
  }) as never);
});

afterEach(() => {
  setGatewayWriterFetchForTests(null);
  setGatewayWriterTimeoutForTests(null);
  setAzureReaderDeps(null);
  vi.unstubAllEnvs();
  if (env.addr === undefined) delete process.env.AFK_CELLS_OPENBAO_ADDR;
  else process.env.AFK_CELLS_OPENBAO_ADDR = env.addr;
});

/** Resolves once a write of a value other than empty lands at `path` after this is called. */
function written(path: string): Promise<void> {
  const from = landed.length;
  return new Promise<void>((resolve) => {
    const poll = () => (landed.slice(from).some((l) => l.path === path && l.value !== "") ? resolve() : setTimeout(poll, 1));
    poll();
  });
}

/** Run `step` and wait until it has written `path`, or for 50 ms where something holds it off: the claim, once there is one. */
async function landsOrWaits(path: string, step: () => Promise<unknown>): Promise<{ running: Promise<unknown> }> {
  const wrote = written(path);
  const running = step();
  running.catch(() => {});
  await Promise.race([wrote, sleep(50)]);
  // Wrapped, since an async function returning a promise would wait for it.
  return { running };
}

async function clientInCell(name: string) {
  const cell = await addCell(`cell-${n()}`, "Test cell");
  const client = await createClient(`${name} ${n()}`);
  await updateClient(client.id, { cellId: cell.id });
  const product = await createProduct(`p-${n()}`, { clientId: client.id });
  return { cell, client, product };
}

describe("a lease written again while its old lease is cleared (case 1)", () => {
  it("keeps the new lease's token where its write lands between the clear's re-read and its empty write", async () => {
    const { product } = await clientInCell("Leased");
    vi.stubEnv("AFK_HISTORY_PLATFORM", product.slug);
    let traded = 0;
    setAzureReaderDeps({
      reader: () => ({ tenantId: "t", clientId: "c", subscriptionId: "00000000-0000-0000-0000-00000000cccc", namespace: "afk", serviceAccount: "afk-azure-reader" }),
      accountToken: async () => "federated",
      fetch: (async () => new Response(JSON.stringify({ access_token: `arm-${++traded}`, expires_in: 4000 }), { status: 200 })) as typeof fetch,
    });
    const session = crypto.randomUUID();
    const path = azureReaderCredentialRemote(product.clientId, product.id, session);
    const key = azureReaderCredentialKey(product.clientId, product.id, session);
    const now = Date.now();
    await leaseAzureReader(product, session, now);
    expect(bao.get(path)).toBe("Bearer arm-1");

    // The end call has re-read the old lease's record; the session leases again before its empty write lands.
    let again: Promise<unknown> | null = null;
    beforeWrite = async (p, value) => {
      if (p !== path || value !== "" || again) return;
      again = (await landsOrWaits(path, () => leaseAzureReader(product, session, now + 60_000))).running;
    };
    await endAzureReaderLease(product, session);
    await again;

    expect(bao.get(path)).toBe("Bearer arm-2");
    expect((await writtenCredentials())[key]?.leasedAt).toBe(Math.floor((now + 60_000) / 1000));
  });
});

describe("a slot written again during the dropped-slot sweep (case 3)", () => {
  async function dropped() {
    const { client } = await clientInCell("Dropped");
    const dir = mkdtempSync(join(tmpdir(), "afk-gw-claims-"));
    writeFileSync(join(dir, "a.token"), JSON.stringify({ apiKey: "sk-ant-claims" }));
    // In no pool and on no live session, so the orders drop its slot.
    const account = await createAccount(`Dropped ${n()}`, join(dir, "a.token"), { provider: "anthropic" });
    const key = claudeAccountKey(client.id, account.id);
    const path = claudeAccountRemote(client.id, account.id);
    await recordWritten(key, { client: client.id, remoteKey: path, property: "value", account: account.id, provider: "anthropic" });
    bao.set(path, "sk-ant-claims");
    const dispatch = () => writeGatewayCredentials({ clientId: client.id, productId: null, productSlug: null, job: "do", account, credentials: {}, byAccount: true });
    return { key, path, dispatch };
  }

  it("keeps a dispatch's token and its record where the dispatch writes after the sweep's re-check", async () => {
    const { key, path, dispatch } = await dropped();
    let dispatching: Promise<unknown> | null = null;
    beforeWrite = async (p, value) => {
      if (p !== path || value !== "" || dispatching) return;
      dispatching = (await landsOrWaits(path, dispatch)).running;
    };
    expect(await clearDroppedSlots()).toContain(key);
    await dispatching;
    expect(bao.get(path)).not.toBe("");
    expect((await writtenCredentials())[key]).toBeDefined();
  });

  it("forgets a key only while its record is still the one it judged", async () => {
    const { key, path } = await dropped();
    const again = { client: (await writtenCredentials())[key].client, remoteKey: path, property: "value", account: "another", provider: "anthropic" as const };
    beforeWrite = async (p, value) => {
      if (p === path && value === "") await recordWritten(key, again);
    };
    await clearDroppedSlots();
    expect((await writtenCredentials())[key]).toEqual(again);
  });
});

describe("a Kiro sign-in dropped while its slot is written (case 2)", () => {
  async function seat() {
    const { client } = await clientInCell("Kiro");
    const dir = mkdtempSync(join(tmpdir(), "afk-gw-claims-kiro-"));
    writeFileSync(
      join(dir, "signin.json"),
      JSON.stringify({ signIn: "true", clientId: "standin-client-claims", clientSecret: "cs", refreshToken: "aorStandinXclaims", idcRegion: "eu-west-2", startUrl: "https://fixture.awsapps.com/start", profileArn: IDC_STANDIN_PROFILE_ARN, clientSecretExpiresAt: "2027-02-14T00:00:00.000Z" }),
    );
    const holder = { id: `person-${n()}`, name: "Old holder" };
    const mark = { startUrl: "https://fixture.awsapps.com/start", idcRegion: "eu-west-2", profileName: "Stand-in seat", by: holder.id, at: "2026-11-18T00:00:00.000Z" };
    const account = await createAccount(`Signed in ${n()}`, join(dir, "signin.json"), { provider: "kiro", providerSettings: { region: "eu-central-1", signIn: mark }, holder });
    forgetAccessToken(account.id);
    const key = claudeAccountKey(client.id, account.id);
    const path = claudeAccountRemote(client.id, account.id);
    const dispatch = () => writeGatewayCredentials({ clientId: client.id, productId: null, productSlug: null, job: "do", account, credentials: {}, byAccount: true, kiro: true, kiroSignIn: true });
    await dispatch();
    expect(bao.get(path)).toMatch(/^Bearer aoaStandinX/);
    const drop = async () => dropAccountSignIn((await getAccount(account.id))!);
    return { key, path, dispatch, drop };
  }

  it("leaves the path empty where a renewal held mid-write lands across the drop", async () => {
    const { key, path, drop } = await seat();
    let reached!: () => void;
    const holding = new Promise<void>((r) => (reached = r));
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    beforeWrite = async (p, value) => {
      if (p !== path || value === "") return;
      reached();
      await gate;
    };
    const renewing = renewKiroSignIns(Date.now() + 45 * 60_000);
    await holding;
    const dropping = drop();
    await sleep(50);
    release();
    await renewing;
    await dropping;
    expect(bao.get(path)).toBe("");
    expect((await writtenCredentials())[key]).toBeUndefined();
  });

  it("leaves the path empty where a dispatch writes while the drop runs", async () => {
    const { key, path, dispatch, drop } = await seat();
    let dropping: Promise<unknown> | null = null;
    beforeLogin = async () => {
      if (dropping) return;
      dropping = drop();
      await Promise.race([dropping, sleep(50)]);
    };
    const dispatching = dispatch().catch(() => {});
    await dispatching;
    await dropping;
    expect(bao.get(path)).toBe("");
    expect((await writtenCredentials())[key]).toBeUndefined();
  });

  it("writes nothing of a sign-in dropped after a dispatch read its token and before it took the slot", async () => {
    const { key, path, dispatch, drop } = await seat();
    let dispatching!: Promise<unknown>;
    let dropping!: Promise<unknown>;
    // Something else holds the slot, so the dispatch has its token and waits for the claim while the drop moves the sign-in.
    await holdingSlots([{ client: (await writtenCredentials())[key].client, path }], async () => {
      dispatching = dispatch();
      dispatching.catch(() => {});
      await sleep(30);
      dropping = drop();
      dropping.catch(() => {});
      // Until the drop has moved the sign-in and waits for the slot itself.
      await sleep(30);
    });
    await expect(dispatching).rejects.toThrow("sign-in changed before its slot was written");
    await dropping;
    const after = landed.findIndex((l) => l.path === path && l.value === "");
    expect(landed.slice(after + 1).filter((l) => l.path === path)).toEqual([]);
    expect(bao.get(path)).toBe("");
    expect((await writtenCredentials())[key]).toBeUndefined();
  });
});

describe("a write OpenBao never answers, under the slot's claim", () => {
  it("fails its writer, which records nothing, and lets the clear queued behind it run", async () => {
    const { product } = await clientInCell("Hung");
    vi.stubEnv("AFK_HISTORY_PLATFORM", product.slug);
    let traded = 0;
    setAzureReaderDeps({
      reader: () => ({ tenantId: "t", clientId: "c", subscriptionId: "00000000-0000-0000-0000-00000000cccc", namespace: "afk", serviceAccount: "afk-azure-reader" }),
      accountToken: async () => "federated",
      fetch: (async () => new Response(JSON.stringify({ access_token: `arm-${++traded}`, expires_in: 4000 }), { status: 200 })) as typeof fetch,
    });
    const session = crypto.randomUUID();
    const path = azureReaderCredentialRemote(product.clientId, product.id, session);
    const key = azureReaderCredentialKey(product.clientId, product.id, session);
    const now = Date.now();
    await leaseAzureReader(product, session, now);
    const first = (await writtenCredentials())[key];
    const from = landed.length;

    // The next token's POST never answers: it ends only when the call's signal aborts it.
    setGatewayWriterTimeoutForTests(100);
    let hung = false;
    let reached!: () => void;
    const hanging = new Promise<void>((r) => (reached = r));
    setGatewayWriterFetchForTests((async (url: string, init: RequestInit) => {
      if (url.endsWith("/auth/jwt-cells/login")) return new Response(JSON.stringify({ auth: { client_token: "hvs.writer" } }), { status: 200 });
      if (url.includes("/v1/gateway/data/")) {
        const p = url.slice(url.indexOf("/v1/gateway/data/") + 17);
        const value = String((JSON.parse(init.body as string).data as Record<string, string>).value ?? "");
        if (!hung && value !== "") {
          hung = true;
          reached();
          return new Promise<Response>((_, reject) => {
            const signal = init.signal;
            if (signal) signal.addEventListener("abort", () => reject(signal.reason), { once: true });
          });
        }
        bao.set(p, value);
        landed.push({ path: p, value });
      }
      return new Response("{}", { status: 200 });
    }) as never);

    const again = leaseAzureReader(product, session, now + 60_000);
    again.catch(() => {});
    await hanging;
    // An end call queues behind the hung write's claim.
    const ending = endAzureReaderLease(product, session);
    await expect(again).rejects.toThrow(/^the hub's OpenBao didn't answer POST gateway\/data within 0\.1 s$/);
    expect(await ending).toBe(true);
    expect(landed.slice(from).filter((l) => l.path === path)).toEqual([{ path, value: "" }]);
    expect(bao.get(path)).toBe("");
    // The hung lease recorded nothing, and the end call forgot the lease before it.
    expect(first).toBeDefined();
    expect((await writtenCredentials())[key]).toBeUndefined();
  });
});
