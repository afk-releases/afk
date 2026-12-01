import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { log } from "../log";
import { clearDroppedSlots, gatewayOrders } from "./orders";
import { claudeAccountKey, claudeAccountRemote, productCredentialKey, productCredentialRemote, recordWritten, writtenCredentials, type Written } from "./written";

const pools = vi.hoisted(() => ({ fail: false }));
vi.mock("../pool-read", async (real) => {
  const mod = await real<typeof import("../pool-read")>();
  return { ...mod, readPools: (...a: Parameters<typeof mod.readPools>) => (pools.fail ? Promise.reject(new Error("the pools weren't read")) : mod.readPools(...a)) };
});

/**
 * The slots the orders drop, written empty and forgotten on the egress
 * sweep (AFK-7954): each record judged by the orders' own test, an account's
 * uses read again just before its write, and a record forgotten only once
 * its write succeeds.
 */

type Write = { path: string; data: Record<string, string> };

let writes: Write[] = [];
let refuse: (path: string) => boolean = () => false;
let onWrite: (path: string) => Promise<void> = async () => {};
const env = { addr: process.env.AFK_CELLS_OPENBAO_ADDR, hub: process.env.AFK_HUB };

beforeEach(async () => {
  writes = [];
  refuse = () => false;
  onWrite = async () => {};
  pools.fail = false;
  process.env.AFK_CELLS_OPENBAO_ADDR = "http://bao:8200";
  const { setGatewayWriterFetchForTests } = await import("./writer");
  setGatewayWriterFetchForTests((async (url: string, init: RequestInit) => {
    if (url.includes("/v1/gateway/data/")) {
      const path = url.slice(url.indexOf("/v1/gateway/data/") + 17);
      if (refuse(path)) return new Response("sealed", { status: 503 });
      await onWrite(path);
      writes.push({ path, data: JSON.parse(init.body as string).data });
    }
    const body = url.endsWith("/auth/jwt-cells/login") ? { auth: { client_token: "hvs.writer" } } : {};
    return new Response(JSON.stringify(body), { status: 200 });
  }) as never);
});

afterEach(async () => {
  const { setGatewayWriterFetchForTests } = await import("./writer");
  setGatewayWriterFetchForTests(null);
  for (const [k, v] of [["AFK_CELLS_OPENBAO_ADDR", env.addr], ["AFK_HUB", env.hub]] as const) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  vi.restoreAllMocks();
});

async function world(name: string) {
  const { createAccount } = await import("../store/bound/accounts");
  const { addCell, reportCell } = await import("../store/bound/cells");
  const { createClient, updateClient } = await import("../store/bound/clients");
  const { createProduct } = await import("../store/bound/products");
  const dir = mkdtempSync(join(tmpdir(), "afk-gw-dropped-"));
  const tag = Math.random().toString(36).slice(2, 8);
  const cell = await addCell(`cell-${tag}`, "Test cell");
  const client = await createClient(`${name} ${tag}`);
  await updateClient(client.id, { cellId: cell.id });
  const product = await createProduct(`p-${tag}`, { clientId: client.id });
  const account = async (label: string) => {
    writeFileSync(join(dir, `${label}.token`), JSON.stringify({ apiKey: `sk-ant-${label}` }));
    return createAccount(`${label} ${tag}`, join(dir, `${label}.token`), { provider: "anthropic" });
  };
  const report = (said: Record<string, boolean>) =>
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
  const slot = async (id: string, extra: Partial<Written> = {}) => {
    const key = claudeAccountKey(client.id, id);
    await recordWritten(key, { client: client.id, remoteKey: claudeAccountRemote(client.id, id), property: "value", account: id, provider: "anthropic", ...extra });
    return key;
  };
  const copy = async (envVar: string, job = "do") => {
    const key = productCredentialKey(client.id, product.id, job, envVar);
    await recordWritten(key, { client: client.id, remoteKey: productCredentialRemote(client.id, product.id, job, envVar), property: "value", product: product.id, job, envVar });
    return key;
  };
  const ofClient = () => writes.filter((w) => w.path.includes(`/clients/${client.id}/`));
  return { dir, cell, client, product, account, report, slot, copy, ofClient };
}

const keys = async () => Object.keys(await writtenCredentials());

describe("a by-account slot the orders drop (AFK-7954)", () => {
  it("keeps a pooled, a live-only, a held and a product's own-pool account, even on a cell whose report says no, and writes the rest empty and forgets them", async () => {
    const { setPool } = await import("../store/bound/pools");
    const { createSession, setSessionSpawnAccount } = await import("../store/bound/sessions");
    const { holdAccountSlot, releaseAccountSlot } = await import("./slots");
    process.env.AFK_HUB = "1";
    const w = await world("Dropped");
    const [pooled, live, held, own, gone, viaRolesAnywhere] = await Promise.all(["pooled", "live", "held", "own", "gone", "ra"].map(w.account));
    // A cell whose agent doesn't say it routes by account: `poolOf` hands a product the client's pool, and the product's own still counts.
    await w.report({});
    await setPool({ kind: "client", id: w.client.id }, [{ accountId: pooled.id }]);
    await setPool({ kind: "product", id: w.product.id }, [{ accountId: own.id }]);
    const session = await createSession("product", w.product.id, "Live");
    await setSessionSpawnAccount(session.id, live.id);
    holdAccountSlot(`research-${w.client.id}`, w.client.id, held.id);
    const kept = await Promise.all([pooled, live, held, own].map((a) => w.slot(a.id)));
    const goneKey = await w.slot(gone.id);
    // Roles Anywhere's slot holds a certificate and its key: the empty write replaces both.
    const raKey = await w.slot(viaRolesAnywhere.id, {
      property: "rolesAnywhere",
      provider: "bedrock",
      region: "eu-west-2",
      trust: { trustAnchorArn: "arn:aws:rolesanywhere:eu-west-2:000000000000:trust-anchor/x", profileArn: "arn:aws:rolesanywhere:eu-west-2:000000000000:profile/x", roleArn: "arn:aws:iam::000000000000:role/x" },
      cell: w.cell.id,
      notAfter: "2026-12-01T00:00:00.000Z",
    });
    const said = vi.spyOn(log, "info");
    try {
      const cleared = await clearDroppedSlots();
      expect(cleared).toEqual(expect.arrayContaining([goneKey, raKey]));
      expect(cleared).not.toEqual(expect.arrayContaining([kept[0]]));
      expect(w.ofClient()).toEqual([
        { path: claudeAccountRemote(w.client.id, gone.id), data: { value: "" } },
        { path: claudeAccountRemote(w.client.id, viaRolesAnywhere.id), data: { value: "" } },
      ]);
      const left = await keys();
      for (const k of kept) expect(left).toContain(k);
      expect(left).not.toContain(goneKey);
      expect(left).not.toContain(raKey);
      // One line names the keys written empty, and no value.
      const line = said.mock.calls.find(([mod, message]) => mod === "gateway" && String(message).includes(goneKey));
      expect(line?.[1]).toContain(raKey);
      expect(line?.[1]).toMatch(/^wrote empty and forgot the slots the orders no longer name: /);
      expect(String(line?.[1])).not.toMatch(/sk-ant/);

      // Nothing left to drop: the next tick writes nothing.
      writes.length = 0;
      await clearDroppedSlots();
      expect(w.ofClient()).toEqual([]);
    } finally {
      releaseAccountSlot(`research-${w.client.id}`);
    }
  });

  it("keeps a slot whose account a session was spawned on after the tick's first read", async () => {
    const { createSession, setSessionSpawnAccount } = await import("../store/bound/sessions");
    const w = await world("Racing");
    const [first, second] = await Promise.all(["first", "second"].map(w.account));
    const firstKey = await w.slot(first.id);
    const secondKey = await w.slot(second.id);
    // A dispatch onto `second` records its spawn account while the sweep writes `first` empty.
    onWrite = async (path) => {
      if (!path.endsWith(`/claude-accounts/${first.id}`)) return;
      const session = await createSession("product", w.product.id, "Dispatched");
      await setSessionSpawnAccount(session.id, second.id);
    };
    await clearDroppedSlots();
    expect(w.ofClient().map((x) => x.path)).toEqual([claudeAccountRemote(w.client.id, first.id)]);
    const left = await keys();
    expect(left).not.toContain(firstKey);
    expect(left).toContain(secondKey);
  });

  it("forgets nothing it couldn't write, stops at the first refusal with one line, reads nothing it can't, and forgets alone where there's nowhere to write", async () => {
    const w = await world("Refused");
    const [one, two] = await Promise.all(["one", "two"].map(w.account));
    const oneKey = await w.slot(one.id);
    const twoKey = await w.slot(two.id);
    const warned = vi.spyOn(log, "warn");

    // A read that fails blanks nothing.
    pools.fail = true;
    expect(await clearDroppedSlots()).toEqual([]);
    expect(writes).toEqual([]);
    expect(await keys()).toEqual(expect.arrayContaining([oneKey, twoKey]));
    pools.fail = false;

    // OpenBao refuses: the first refusal stops the tick, and both records wait for the next.
    warned.mockClear();
    refuse = () => true;
    expect(await clearDroppedSlots()).toEqual([]);
    expect(await keys()).toEqual(expect.arrayContaining([oneKey, twoKey]));
    const lines = warned.mock.calls.filter(([mod, message]) => mod === "gateway" && /wasn't written empty/.test(String(message)));
    expect(lines).toHaveLength(1);

    // OpenBao back: the next tick clears them.
    refuse = () => false;
    expect(await clearDroppedSlots()).toEqual(expect.arrayContaining([oneKey, twoKey]));
    expect(w.ofClient().map((x) => x.data)).toEqual([{ value: "" }, { value: "" }]);

    // A hub with nowhere to write forgets with no write.
    const three = await w.account("three");
    const threeKey = await w.slot(three.id);
    delete process.env.AFK_CELLS_OPENBAO_ADDR;
    writes.length = 0;
    expect(await clearDroppedSlots()).toContain(threeKey);
    expect(writes).toEqual([]);
    expect(await keys()).not.toContain(threeKey);
  });
});

describe("a product credential's copy the orders drop (AFK-7954)", () => {
  it("is written empty and forgotten once its credential names todos, is deleted, or no longer reaches the job; a reached one and a client's stay", async () => {
    const { createCredential, removeCredential, setCredentialJobs } = await import("../store/bound/credentials");
    const { putEgressEntry } = await import("../store/bound/egress");
    const { createTodo } = await import("../store/bound/todo-writes");
    const { BY_HUMAN } = await import("../domain/todos");
    const w = await world("Copies");
    const file = (name: string) => {
      writeFileSync(join(w.dir, name), `${name}-secret`);
      return join(w.dir, name);
    };
    const todo = await createTodo(w.product.id, "the rented Mac", BY_HUMAN);
    await createCredential({ productId: w.product.id }, "KEPT", ["do"], file("kept"));
    await createCredential({ clientId: w.client.id }, "CLIENTS", ["do"], file("clients"));
    const scoped = await createCredential({ productId: w.product.id }, "SCOPED", ["do"], file("scoped"));
    const deleted = await createCredential({ productId: w.product.id }, "DELETED", ["do"], file("deleted"));
    const narrowed = await createCredential({ productId: w.product.id }, "NARROWED", ["do", "verify"], file("narrowed"));
    await putEgressEntry(w.product.id, "api.narrowed.test", 443, { mode: "inspect", inject: [{ header: "x-api-key", credential: "NARROWED" }] }, "", "x");
    const [kept, clients, scopedKey, deletedKey, narrowedKey] = await Promise.all(["KEPT", "CLIENTS", "SCOPED", "DELETED", "NARROWED"].map((v) => w.copy(v)));
    const injected = async () =>
      (await gatewayOrders(w.cell.id)).clients
        .find((c) => c.id === w.client.id)!
        .products.find((p) => p.id === w.product.id && p.job === "do")
        ?.entries.find((e) => e.host === "api.narrowed.test")?.inject ?? [];

    // Before: nothing changed, nothing dropped.
    await clearDroppedSlots();
    expect(w.ofClient()).toEqual([]);
    expect(await injected()).toHaveLength(1);

    await setCredentialJobs(scoped.id, ["do"], [todo.ref]);
    await removeCredential(deleted.id);
    await setCredentialJobs(narrowed.id, ["verify"]);
    // The orders still inject the narrowed copy for Do until the sweep forgets it.
    expect(await injected()).toHaveLength(1);

    const cleared = await clearDroppedSlots();
    expect(cleared.sort()).toEqual([scopedKey, deletedKey, narrowedKey].sort());
    expect(w.ofClient()).toEqual(
      expect.arrayContaining(["SCOPED", "DELETED", "NARROWED"].map((v) => ({ path: productCredentialRemote(w.client.id, w.product.id, "do", v), data: { value: "" } }))),
    );
    expect(w.ofClient()).toHaveLength(3);
    const left = await keys();
    expect(left).toEqual(expect.arrayContaining([kept, clients]));
    for (const k of [scopedKey, deletedKey, narrowedKey]) expect(left).not.toContain(k);
    expect(await injected()).toEqual([]);
  });
});

describe("a Kiro sign-in's slot the orders drop (AFK-7954)", () => {
  it("is written empty and forgotten, and the hour's renewal writes it no more", async () => {
    const { createAccount } = await import("../store/bound/accounts");
    const { setPool } = await import("../store/bound/pools");
    const { forgetAccessToken, renewKiroSignIns } = await import("../kiro-signin");
    const { IDC_STANDIN_PROFILE_ARN } = await import("../idc-stub");
    const w = await world("Kiro");
    const signIn = {
      signIn: "true",
      clientId: "standin-client-dropped",
      clientSecret: "client-secret-never-in-a-cell",
      refreshToken: "aorStandinXrefresh-never-in-a-cell",
      idcRegion: "eu-west-2",
      startUrl: "https://fixture.awsapps.com/start",
      profileArn: IDC_STANDIN_PROFILE_ARN,
      clientSecretExpiresAt: "2027-02-14T00:00:00.000Z",
    };
    writeFileSync(join(w.dir, "signin.json"), JSON.stringify(signIn));
    const holder = { id: `person-${w.client.id}`, name: "Seat holder" };
    const mark = { startUrl: signIn.startUrl, idcRegion: "eu-west-2", profileName: "Stand-in seat", by: holder.id, at: "2026-11-18T00:00:00.000Z" };
    const seat = await createAccount(`Signed in ${w.client.id}`, join(w.dir, "signin.json"), { provider: "kiro", providerSettings: { region: "eu-central-1", signIn: mark }, holder });
    const other = await w.account("other");
    forgetAccessToken(seat.id);
    await w.report({ accountSlots: true, kiroSlots: true, kiroSignIn: true });
    await setPool({ kind: "client", id: w.client.id }, [{ accountId: seat.id }]);
    const path = claudeAccountRemote(w.client.id, seat.id);
    // The orders write the seat's slot, and the renewal writes it again before the hour ends.
    await gatewayOrders(w.cell.id);
    expect(w.ofClient().filter((x) => x.path === path)).toHaveLength(1);
    await renewKiroSignIns(Date.now() + 45 * 60_000);
    expect(w.ofClient().filter((x) => x.path === path)).toHaveLength(2);

    // Out of the pool, with no live session: written empty and forgotten.
    await setPool({ kind: "client", id: w.client.id }, [{ accountId: other.id }]);
    writes.length = 0;
    expect(await clearDroppedSlots()).toContain(claudeAccountKey(w.client.id, seat.id));
    expect(w.ofClient().filter((x) => x.path === path)).toEqual([{ path, data: { value: "" } }]);

    // The next renewal mints a new token and writes no slot of the seat's.
    writes.length = 0;
    await renewKiroSignIns(Date.now() + 100 * 60_000);
    expect(w.ofClient().filter((x) => x.path === path)).toEqual([]);
  });
});
