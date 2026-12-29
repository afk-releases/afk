import { execFileSync } from "node:child_process";
import { createPublicKey, createVerify, generateKeyPairSync } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { listAlertSources, recordAlertReading, upsertAlertSource } from "../store/bound/alert-poll";
import { addCell, forgetCell, getCell } from "../store/bound/cells";
import { createClient, getClient, updateClient } from "../store/bound/clients";
import { createProduct } from "../store/bound/products";
import { removeEnvironment, startEnvironmentDeploy } from "../store/bound/environments";
import { resourceUseOf } from "../store/bound/resource-use";
import { createSession } from "../store/bound/sessions";
import { createTodo } from "../store/bound/todo-writes";
import { whoIs } from "../sign-in";
import { chartFor, joinCell, slowPollLine, cellsView, gatewayViews, cellWildcard, nameWildcardDomain, clientMoved, copyInCell, forget, hello as helloOf, onClientMoved, openBaoJwt, poll as pollOf, releaseUnclaimed, reportTask } from "./coordinator";
import { askCell, cellBox } from "./ask";
import { cellInPool, join } from "./joining";
import { pauseCell, resumeCell } from "../capacity";
import { cellCommonName } from "./certificates";
import { gatewayReach, notReachedLine } from "../kill-switch-reach";
import { BEHIND_MS, GATEWAY_BEHIND_SOURCE_LABEL, gatewayBehind, gatewayRecord, gatewayBehindGroupKey, ordersDigest } from "./gateway-applied";
import { gatewayConfigGroupKey, readCellGatewayConfig } from "./gateway-config";
import { tradeFaultIn } from "./gateway-trades";
import { createAccount } from "../store/bound/accounts";
import { webhookPathGroupKey, webhookPathReadings } from "./webhook-path";
import { collectFromCredentials } from "../alert-poll-sweep";
import { setKubeForTests, type Kube } from "./kube";
import { cellsJwtPublicKey } from "./openbao-jwt";
import { cellOfToken, mintJoinToken, readJoinToken } from "./tokens";
import type { CellOrders, CellReport } from "./types";
import { SERVED_CHART } from "./release";
import { log } from "../log";
import { askAgainOnRestart } from "./sessions";
import { forgetAgentPods, keepAgentPod } from "./agent-restarts";
import { connection } from "../store/bound/connection";
import { Agent, HubAnswered, hubRefused, readConfig, ReportHold, type Kube as AgentKube } from "../../../cell-agent/agent.mts";
import { gatewayRevocations } from "../gateway/revocations";
import { POLL_ANSWER_MS } from "./poll-answer";

/**
 * The store's reads a poll's late parts make, each settling at once or, while
 * a test holds it, when the test steps it (AFK-5322): the egress entries the
 * gateway's orders read, and the sessions its verdicts judge.
 */
const stepped = vi.hoisted(() => {
  const waiting = new Map<string, (() => void)[]>();
  const held = new Set<string>();
  return {
    hold: (name: string) => void held.add(name),
    step(name: string) {
      held.delete(name);
      for (const settle of waiting.get(name) ?? []) settle();
      waiting.delete(name);
    },
    read: (name: string) => (held.has(name) ? new Promise<void>((settle) => waiting.set(name, [...(waiting.get(name) ?? []), settle])) : Promise.resolve()),
  };
});
vi.mock("../store/bound/egress", async (importOriginal) => {
  const real = await importOriginal<typeof import("../store/bound/egress")>();
  const listEgressEntries = async (...a: Parameters<typeof real.listEgressEntries>) => {
    await stepped.read("egress");
    return await real.listEgressEntries(...a);
  };
  return { ...real, listEgressEntries };
});
/** How many writes of a cell agent's pod record fail next, as a store that can't be reached fails them (AFK-12928). */
const keepFails = vi.hoisted(() => ({ next: 0 }));
vi.mock("../store/bound/cell-agent-pods", async (importOriginal) => {
  const real = await importOriginal<typeof import("../store/bound/cell-agent-pods")>();
  const keepCellAgentPod = async (...a: Parameters<typeof real.keepCellAgentPod>) => {
    if (keepFails.next > 0 && keepFails.next--) throw new Error("the store can't be reached");
    return await real.keepCellAgentPod(...a);
  };
  return { ...real, keepCellAgentPod };
});
vi.mock("../store/bound/sessions", async (importOriginal) => {
  const real = await importOriginal<typeof import("../store/bound/sessions")>();
  const sessionsByIds = async (...a: Parameters<typeof real.sessionsByIds>) => {
    await stepped.read("sessions");
    return await real.sessionsByIds(...a);
  };
  return { ...real, sessionsByIds };
});

/**
 * Cells (AFK-811), driven as a cell's agent drives its hub: a join token
 * traded once for a certificate and a token, a hello, polls that carry the
 * clients the cell serves, and a client moved from one cell to another.
 */

const report = (over: Partial<CellReport> = {}): CellReport => ({
  name: "Dev Squad's cell",
  provider: "Azure AKS",
  cluster: "afk-devsquad · UK South",
  poolType: "Standard_D2ps_v6, 0–1 nodes",
  sessionBudget: 2,
  chartVersion: "0.1.0",
  agentVersion: "test",
  architectures: ["arm64"],
  environments: null,
  ...over,
});

/**
 * cert-manager, as afk's server sees it through the cluster's API: a
 * CertificateRequest is signed by a CA here, with whatever subject the test
 * says cert-manager would put in it (cert-manager copies the CSR's).
 */
function fakeCertManager(subjectOf: (cellId: string) => string = cellCommonName) {
  const requests = new Map<string, Record<string, unknown>>();
  const removed: string[] = [];
  let n = 0;
  const kube: Kube = {
    async create(path, body) {
      const b = body as { metadata: { labels: Record<string, string> } };
      const name = `cr-${++n}`;
      const cellId = b.metadata.labels["afk.dev-squad.com/cell"];
      requests.set(`${path}/${name}`, {
        metadata: { name },
        status: { certificate: Buffer.from(selfSigned(subjectOf(cellId))).toString("base64"), ca: Buffer.from("CA").toString("base64") },
      });
      return { metadata: { name } };
    },
    async get(path) {
      return requests.get(path) ?? null;
    },
    async remove(path) {
      removed.push(path);
      requests.delete(path);
    },
  };
  return { kube, removed };
}

/** A real certificate with this common name, so the server's X509 check reads it. */
function selfSigned(cn: string): string {
  let pem = CERTS.get(cn);
  if (!pem) CERTS.set(cn, (pem = opensslCert(cn)));
  return pem;
}
const CERTS = new Map<string, string>();

const CSR = "-----BEGIN CERTIFICATE REQUEST-----\nMIIB\n-----END CERTIFICATE REQUEST-----\n";

afterEach(() => setKubeForTests(null));

// The orders of a cell its hub serves. These hubs name no chart, so no cell's is refused (AFK-3358) but where a test names one.
const poll = async (...a: Parameters<typeof pollOf>) => (await pollOf(...a)) as CellOrders;
const hello = async (...a: Parameters<typeof helloOf>) => (await helloOf(...a)) as CellOrders & { cellId: string };

describe("cell tokens", () => {
  it("trades a join token once, and an expired or foreign one never", () => {
    const { token, cellId } = mintJoinToken();
    expect(readJoinToken(token)).toEqual({ cellId });
    expect(readJoinToken(mintJoinToken(0).token)).toEqual({ refused: expect.stringMatching(/expired/) });
    expect(readJoinToken(`afkjoin.${cellId}.9999999999999.forged`)).toEqual({ refused: expect.stringMatching(/not this hub's/) });
    expect(cellOfToken("afkcell.x.forged")).toBeNull();
  });
});

describe("joining", () => {
  it("signs the cell's certificate through cert-manager, deletes the request, and refuses the token's second use", async () => {
    const { kube, removed } = fakeCertManager();
    setKubeForTests(kube);
    const { token } = mintJoinToken();
    const joined = await join(token, await csrFor(), "Fixture cell");
    expect(joined.certificate).toContain("BEGIN CERTIFICATE");
    expect(await cellInPool(joined.token)).toBe(joined.cellId);
    expect(removed).toHaveLength(1);
    await expect(join(token, await csrFor(), "Again")).rejects.toThrow(/has been used/);
  });

  it("refuses a certificate whose subject is not the joining cell's, and leaves the token unspent", async () => {
    setKubeForTests(fakeCertManager(() => "afk-cell:someone-else").kube);
    const { token, cellId } = mintJoinToken();
    await expect(join(token, await csrFor(), "Impostor")).rejects.toThrow(/subject must be CN=afk-cell:/);
    setKubeForTests(fakeCertManager().kube);
    expect((await join(token, await csrFor(), "Honest")).cellId).toBe(cellId);
  });

  it("takes every client, wherever it was, where the hub adopts all into the cell that joins (AFK-1210)", async () => {
    const before = await joinedCell("A cell before");
    const served = await createClient(`Served ${before.cellId.slice(0, 4)}`);
    const unserved = await createClient(`Unserved ${before.cellId.slice(0, 4)}`);
    await updateClient(served.id, { cellId: before.cellId });
    const moves: string[] = [];
    const off = onClientMoved("test-adopt", (m) => void moves.push(`${m.clientId}:${m.from}>${m.to}`));
    process.env.AFK_CELLS_ADOPT_ALL = "1";
    try {
      setKubeForTests(fakeCertManager().kube);
      const slim = await joinCell(mintJoinToken().token, await csrFor(), "Integration's cell");
      expect((await getClient(served.id))?.cellId).toBe(slim.cellId);
      expect((await getClient(unserved.id))?.cellId).toBe(slim.cellId);
      expect(moves).toContain(`${served.id}:${before.cellId}>${slim.cellId}`);
      expect(moves).toContain(`${unserved.id}:null>${slim.cellId}`);
    } finally {
      delete process.env.AFK_CELLS_ADOPT_ALL;
      off();
    }
    // Without the setting, a cell that joins serves nobody until a person says.
    setKubeForTests(fakeCertManager().kube);
    await joinCell(mintJoinToken().token, await csrFor(), "Another");
    expect((await getClient(served.id))?.cellId).not.toBeNull();
  });

  it("refuses something that is not a certificate request", async () => {
    setKubeForTests(fakeCertManager().kube);
    await expect(join(mintJoinToken().token, "hello", "x")).rejects.toThrow(/not a PEM certificate request/);
  });
});

async function joinedCell(name: string): Promise<{ cellId: string; token: string }> {
  setKubeForTests(fakeCertManager().kube);
  const j = await join(mintJoinToken().token, await csrFor(), name);
  await hello(j.cellId, report({ name }));
  return j;
}

describe("a cell's first hello (AFK-3927)", () => {
  it("pauses a cell at `turn` from its join, until an Admin resumes it", async () => {
    const a = await joinedCell("Unprobed cell");
    const cell = (await getCell(a.cellId))!;
    expect(cell.pause).toMatchObject({ strength: "turn", by: null, sinceJoin: true });
    expect(Date.parse(cell.pause!.at)).toBe(Date.parse(cell.joinedAt));
    await resumeCell(a.cellId);
    expect((await getCell(a.cellId))!.pause).toBeNull();
  });

  it("keeps whatever pause a cell has when it says hello again", async () => {
    const a = await joinedCell("Seen before");
    await resumeCell(a.cellId);
    await hello(a.cellId, report({ name: "Seen before" }));
    expect((await getCell(a.cellId))!.pause).toBeNull();
    await pauseCell(a.cellId, "now", "Laurence Hartgill");
    await hello(a.cellId, report({ name: "Seen before" }));
    expect((await getCell(a.cellId))!.pause).toMatchObject({ strength: "now", by: "Laurence Hartgill", sinceJoin: false });
  });

  it("leaves a person's pause before the first hello as it was", async () => {
    setKubeForTests(fakeCertManager().kube);
    const j = await join(mintJoinToken().token, await csrFor(), "Paused early");
    await pauseCell(j.cellId, "todos", "Laurence Hartgill");
    await hello(j.cellId, report({ name: "Paused early" }));
    expect((await getCell(j.cellId))!.pause).toMatchObject({ strength: "todos", by: "Laurence Hartgill", sinceJoin: false });
  });

  it("starts a tier's adopted slim cell unpaused, but never on the real board", async () => {
    process.env.AFK_CELLS_ADOPT_ALL = "1";
    try {
      const slim = await joinedCell("Integration's cell");
      expect((await getCell(slim.cellId))!.pause).toBeNull();
      vi.stubEnv("AFK_REAL_BOARD", "1");
      const real = await joinedCell("The real hub's cell");
      expect((await getCell(real.cellId))!.pause).toMatchObject({ strength: "turn", sinceJoin: true });
    } finally {
      delete process.env.AFK_CELLS_ADOPT_ALL;
      vi.unstubAllEnvs();
    }
  });
});

describe("serving clients", () => {
  it("tells a cell the clients it serves, and moves a client to another cell", async () => {
    const a = await joinedCell("Dev Squad's cell");
    const b = await joinedCell("Fixture cell");
    const personal = await createClient(`Personal ${a.cellId.slice(0, 4)}`);
    const fixture = await createClient(`Fixture ${a.cellId.slice(0, 4)}`);
    await updateClient(personal.id, { cellId: a.cellId });
    await updateClient(fixture.id, { cellId: a.cellId });
    expect((await poll(a.cellId, 0)).clients.map((c) => c.id).sort()).toEqual([personal.id, fixture.id].sort());
    expect((await poll(b.cellId, 0)).clients).toEqual([]);

    const moves: unknown[] = [];
    const stop = onClientMoved("test", (m) => void moves.push(m));
    // A held poll on the old cell answers at once when the client moves.
    const held = poll(a.cellId, 20_000);
    await updateClient(fixture.id, { cellId: b.cellId });
    await clientMoved({ clientId: fixture.id, from: a.cellId, to: b.cellId });
    expect((await held).clients.map((c) => c.id)).toEqual([personal.id]);
    expect((await poll(b.cellId, 0)).clients.map((c) => c.id)).toEqual([fixture.id]);
    expect(moves).toEqual([{ clientId: fixture.id, from: a.cellId, to: b.cellId }]);
    stop();
  });

  it("releases a client from the cell it moves away from, and lifts that once it comes back (AFK-3154)", async () => {
    const a = await joinedCell("Release A");
    const b = await joinedCell("Release B");
    const c = await createClient(`Moving ${a.cellId.slice(0, 4)}`);
    await updateClient(c.id, { cellId: a.cellId });
    await clientMoved({ clientId: c.id, from: null, to: a.cellId });
    expect((await poll(a.cellId, 0)).released).toEqual([]);
    await updateClient(c.id, { cellId: b.cellId });
    await clientMoved({ clientId: c.id, from: a.cellId, to: b.cellId });
    expect((await poll(a.cellId, 0)).released).toEqual([c.id]);
    expect((await poll(b.cellId, 0)).released).toEqual([]);
    await updateClient(c.id, { cellId: a.cellId });
    await clientMoved({ clientId: c.id, from: b.cellId, to: a.cellId });
    expect((await poll(a.cellId, 0)).released).toEqual([]);
    expect((await poll(b.cellId, 0)).released).toEqual([c.id]);
  });

  it("names each served client's products in its orders, which its reader on the cell's Zot reads, and no other client's (AFK-6259)", async () => {
    const a = await joinedCell("Readers cell");
    const tag = a.cellId.slice(0, 4);
    const mine = await createClient(`Readers mine ${tag}`);
    const theirs = await createClient(`Readers theirs ${tag}`);
    const empty = await createClient(`Readers empty ${tag}`);
    await updateClient(mine.id, { cellId: a.cellId });
    await updateClient(empty.id, { cellId: a.cellId });
    const shop = await createProduct(`Reader shop ${tag}`, { clientId: mine.id });
    const till = await createProduct(`Reader till ${tag}`, { clientId: mine.id });
    await createProduct(`Reader other ${tag}`, { clientId: theirs.id });
    const clients = (await poll(a.cellId, 0)).clients;
    expect(clients.find((c) => c.id === mine.id)?.products).toEqual([shop.slug, till.slug].sort());
    expect(clients.find((c) => c.id === empty.id)?.products).toEqual([]);
    expect(clients.some((c) => c.id === theirs.id)).toBe(false);
  });

  it("keeps what a cell holds unclaimed from its agent's hello, and drains a client only on a release (AFK-3154)", async () => {
    const a = await joinedCell("Unclaimed cell");
    const known = await createClient(`Known ${a.cellId.slice(0, 4)}`);
    const served = await createClient(`Served ${a.cellId.slice(0, 4)}`);
    await updateClient(served.id, { cellId: a.cellId });
    const unclaimed = [
      { clientId: known.id, namespaces: ["fixture-known"] },
      { clientId: "never-on-this-board", namespaces: ["fixture-other", "fixture-other-delivery"] },
    ];
    // A board that assigns it nothing releases nothing.
    const orders = await hello(a.cellId, report({ name: "Unclaimed cell", unclaimed }));
    expect(orders.released).toEqual([]);
    const card = () => cellsView().then((v) => v.cells.find((x) => x.id === a.cellId)!);
    expect((await card()).unclaimed).toEqual([
      { ...unclaimed[0], name: known.name },
      { ...unclaimed[1], name: null },
    ]);
    // A hello that says nothing of it, an older agent's, keeps what was said.
    await hello(a.cellId, report({ name: "Unclaimed cell" }));
    expect((await card()).unclaimed).toHaveLength(2);

    expect(await releaseUnclaimed(a.cellId, served.id)).toBe("serves");
    expect(await releaseUnclaimed("no-such-cell", known.id)).toBe("no-cell");
    expect(await releaseUnclaimed(a.cellId, "never-on-this-board")).toBe("released");
    expect((await poll(a.cellId, 0)).released).toEqual(["never-on-this-board"]);
    await hello(a.cellId, report({ name: "Unclaimed cell", unclaimed: [unclaimed[0]] }));
    expect((await card()).unclaimed).toEqual([{ ...unclaimed[0], name: known.name }]);
  });

  it("records an OOM kill a poll reports only for a session whose client the cell serves (AFK-1291)", async () => {
    const a = await joinedCell("Kills A");
    const b = await joinedCell("Kills B");
    const mine = await createClient(`OOM mine ${a.cellId.slice(0, 4)}`);
    const theirs = await createClient(`OOM theirs ${b.cellId.slice(0, 4)}`);
    await updateClient(mine.id, { cellId: a.cellId });
    await updateClient(theirs.id, { cellId: b.cellId });
    const sessionOf = async (clientId: string, run: string) => {
      const product = await createProduct(`OOM ${run}`, { clientId });
      const todo = await createTodo(product.id, "Run out of memory", { creator: "human" });
      return (await createSession("todo", todo.id, "Do it", "do")).id;
    };
    const ours = await sessionOf(mine.id, "oom-ours");
    const other = await sessionOf(theirs.id, "oom-other");
    const at = "2026-10-18T20:05:00.000Z";
    const kill = (session: string) => ({ session, container: "svc-db", at, limitBytes: 805306368, exitCode: 137 });
    await poll(a.cellId, 0, { budget: { memoryBytes: 1, reserveBytes: 0 }, server: "", sandboxes: [], oomKills: [kill(ours), kill(other)] });
    expect((await resourceUseOf(`oom:${ours}:${at}`, "session"))?.oomKills).toEqual([{ container: "svc-db", at, limitBytes: 805306368, exitCode: 137 }]);
    expect(await resourceUseOf(`oom:${other}:${at}`, "session")).toBeNull();
  });

  it("reads what a cell's gateway applied from its poll, against the orders it was sent (AFK-1710)", async () => {
    const notReached = (since: number) => gatewayReach(gatewayViews(), since).notReached.map(notReachedLine);
    const a = await joinedCell("Gateway cell");
    const report = (gateway: Record<string, unknown>) => ({ budget: { memoryBytes: 1, reserveBytes: 0 }, server: "", sandboxes: [], gateway: { host: "afk-gateway.cell.svc.cluster.local", ...gateway } });
    const sent = (await poll(a.cellId, 0, report({}))).gateway!;
    expect(sent).toBeTruthy();
    const since = Date.now() - 1;
    // Sent is not applied: it is the agent's report that counts.
    expect(notReached(0)).toContain(`${a.cellId} (its agent reports no applied orders)`);
    const next = (await poll(a.cellId, 0, report({ applied: ordersDigest(sent), error: "config not written: 1203012 bytes" }))).gateway!;
    expect(notReached(since)).toContain(`${a.cellId} (config not written: 1203012 bytes)`);
    // Unstopped orders applied are still not a stop.
    await poll(a.cellId, 0, report({ applied: ordersDigest(next) }));
    expect(notReached(since)).toContain(a.cellId);
    expect(gatewayBehind(a.cellId)).toBeNull();
  });

  it("keeps the Roles Anywhere trades a cell's poll says fail, and shows each holding one by its account's name (AFK-15210)", async () => {
    const a = await joinedCell("Trading cell");
    const account = await createAccount(`Bedrock ${a.cellId.slice(0, 4)}`, `/tokens/${a.cellId}`, { provider: "bedrock" });
    const report = (gateway: Record<string, unknown>) => ({ budget: { memoryBytes: 1, reserveBytes: 0 }, server: "", sandboxes: [], gateway: { host: "afk-gateway.cell.svc.cluster.local", ...gateway } });
    const trade = { credential: "c1-claude-a1-crt", account: account.id, why: "getaddrinfo EAI_AGAIN rolesanywhere.eu-west-2.amazonaws.com", since: "2026-12-24T11:04:00.000Z", live: false };
    const card = () => cellsView().then((v) => v.cells.find((x) => x.id === a.cellId)!);
    await poll(a.cellId, 0, report({ trades: [trade] }));
    expect(tradeFaultIn(a.cellId, account.id)).toEqual({ cell: "Trading cell", since: trade.since, why: trade.why });
    expect((await card()).gatewayTrades).toEqual([{ account: account.name, since: trade.since, why: trade.why }]);
    await poll(a.cellId, 0, report({ trades: [] }));
    expect((await card()).gatewayTrades).toEqual([]);
    await poll(a.cellId, 0, report({ trades: [trade] }));
    await forget(a.cellId);
    expect(tradeFaultIn(a.cellId, account.id)).toBeNull();
  });

  it("shows a cell behind once it hasn't applied what it was sent for a few minutes (AFK-1710)", async () => {
    const a = await joinedCell("Frozen gateway cell");
    const report = (gateway: Record<string, unknown>) => ({ budget: { memoryBytes: 1, reserveBytes: 0 }, server: "", sandboxes: [], gateway: { host: "afk-gateway.cell.svc.cluster.local", ...gateway } });
    await poll(a.cellId, 0, report({ applied: "0".repeat(64), error: "config not written: 1203012 bytes" }));
    expect(gatewayBehind(a.cellId)).toBeNull();
    expect(gatewayBehind(a.cellId, Date.now() + BEHIND_MS)).toMatchObject({ error: "config not written: 1203012 bytes" });
  });

  it("mints an OpenBao JWT only for a client the cell serves, with that client's claim", async () => {
    const a = await joinedCell("A");
    const b = await joinedCell("B");
    const mine = await createClient(`Mine ${a.cellId.slice(0, 4)}`);
    const theirs = await createClient(`Theirs ${b.cellId.slice(0, 4)}`);
    await updateClient(mine.id, { cellId: a.cellId });
    await updateClient(theirs.id, { cellId: b.cellId });
    const { jwt } = await openBaoJwt(a.cellId, mine.id, "eso");
    const [h, body, sig] = jwt.split(".");
    expect(createVerify("RSA-SHA256").update(`${h}.${body}`).verify(createPublicKey(cellsJwtPublicKey()), sig, "base64url")).toBe(true);
    expect(JSON.parse(Buffer.from(body, "base64url").toString())).toMatchObject({ client: mine.id, cell: a.cellId, purpose: "eso", aud: "openbao" });
    await expect(openBaoJwt(a.cellId, theirs.id, "eso")).rejects.toThrow(/does not serve that client/);
    await expect(openBaoJwt(a.cellId, theirs.id, "delivery")).rejects.toThrow(/does not serve that client/);
  });

  it("mints an eso JWT for one environment of the client's own product, its own entity (AFK-2529)", async () => {
    const a = await joinedCell("Env");
    const mine = await createClient(`Env mine ${a.cellId.slice(0, 4)}`);
    const theirs = await createClient(`Env theirs ${a.cellId.slice(0, 4)}`);
    await updateClient(mine.id, { cellId: a.cellId });
    await updateClient(theirs.id, { cellId: a.cellId });
    const shop = await createProduct(`Env shop ${a.cellId.slice(0, 4)}`, { clientId: mine.id });
    const other = await createProduct(`Env other ${a.cellId.slice(0, 4)}`, { clientId: theirs.id });
    const claims = (jwt: string) => JSON.parse(Buffer.from(jwt.split(".")[1], "base64url").toString());
    for (const name of ["do-afk-2529", "integration"] as const) await startEnvironmentDeploy(shop.id, name, { namespace: null, sha: null, requestedBy: "test" });
    const one = claims((await openBaoJwt(a.cellId, mine.id, "eso", { product: shop.slug, environment: "do-afk-2529" })).jwt);
    expect(one).toMatchObject({ client: mine.id, purpose: "eso", product: shop.id, environment: "do-afk-2529" });
    const two = claims((await openBaoJwt(a.cellId, mine.id, "eso", { product: shop.slug, environment: "integration" })).jwt);
    expect(two.sub).not.toBe(one.sub);
    expect(claims((await openBaoJwt(a.cellId, mine.id, "eso")).jwt)).not.toHaveProperty("product");
    await expect(openBaoJwt(a.cellId, mine.id, "eso", { product: other.slug, environment: "integration" })).rejects.toThrow(/no such product/);
    await expect(openBaoJwt(a.cellId, mine.id, "delivery", { product: shop.slug, environment: "integration" })).rejects.toThrow(/only an eso/);
  });

  it("refuses an eso JWT for an environment its product holds no row of, an ended one included (AFK-11770)", async () => {
    const a = await joinedCell("Rowless");
    const mine = await createClient(`Rowless ${a.cellId.slice(0, 4)}`);
    await updateClient(mine.id, { cellId: a.cellId });
    const shop = await createProduct(`Rowless shop ${a.cellId.slice(0, 4)}`, { clientId: mine.id });
    await expect(openBaoJwt(a.cellId, mine.id, "eso", { product: shop.slug, environment: "integration" })).rejects.toThrow(/has no integration environment/);
    const row = await startEnvironmentDeploy(shop.id, "do-copy-0ada684-6b47", { namespace: null, sha: null, requestedBy: "test" });
    expect((await openBaoJwt(a.cellId, mine.id, "eso", { product: shop.slug, environment: "do-copy-0ada684-6b47" })).jwt).toBeTruthy();
    await removeEnvironment(row.id);
    await expect(openBaoJwt(a.cellId, mine.id, "eso", { product: shop.slug, environment: "do-copy-0ada684-6b47" })).rejects.toThrow(/has no do-copy-0ada684-6b47 environment/);
    // The client's own JWTs, which name no environment, are minted as before.
    expect((await openBaoJwt(a.cellId, mine.id, "delivery")).jwt).toBeTruthy();
  });

  it("refuses a client a cell that isn't joined, and forgetting a cell leaves its clients in none", async () => {
    const a = await joinedCell("Doomed");
    const c = await createClient(`Client ${a.cellId.slice(0, 4)}`);
    await expect(async () => await updateClient(c.id, { cellId: "no-such-cell" })).rejects.toThrow(/no cell/);
    await updateClient(c.id, { cellId: a.cellId });
    expect(await forget(a.cellId)).toBe(true);
    expect((await getClient(c.id))?.cellId).toBeNull();
    expect(await cellInPool(a.token)).toBeNull();
    await expect(hello(a.cellId, report())).rejects.toThrow(/forgotten/);
    expect((await cellsView()).cells.find((x) => x.id === a.cellId)).toBeUndefined();
  });
});

describe("a store restored from another board (AFK-2540)", () => {
  // What the hub's switch does to a cell: its row is gone, its token and the
  // key that signed it are not, since the key is on the hub's volume.
  const loseRow = async (cellId: string) => {
    const conn = (globalThis as unknown as { __afkConnection: { db: { prepare(sql: string): { run(...a: unknown[]): Promise<unknown> } } } }).__afkConnection;
    await conn.db.prepare("DELETE FROM cells WHERE id = ?").run(cellId);
  };

  it("lets a joined cell in, and its next hello brings its row back for clients to be assigned", async () => {
    const a = await joinedCell("Dev Squad's cell");
    await loseRow(a.cellId);
    expect(await getCell(a.cellId)).toBeNull();
    expect(await cellInPool(a.token)).toBe(a.cellId);
    await hello(a.cellId, report({ name: "Dev Squad's cell" }));
    expect((await cellsView()).cells.find((x) => x.id === a.cellId)?.name).toBe("Dev Squad's cell");
    const c = await createClient(`Restored ${a.cellId.slice(0, 4)}`);
    await updateClient(c.id, { cellId: a.cellId });
    expect((await poll(a.cellId, 0)).clients.map((x) => x.id)).toContain(c.id);
  });

  it("keeps a forgotten cell refused once the row that said so is gone", async () => {
    const a = await joinedCell("Forgotten before the switch");
    expect(await forget(a.cellId)).toBe(true);
    await loseRow(a.cellId);
    expect(await cellInPool(a.token)).toBeNull();
    expect(cellOfToken(a.token)).toBeNull();
    expect(await forget(a.cellId)).toBe(false);
  });

  it("has a cell delete nothing for a release from before its client came back (AFK-3227)", async () => {
    type Raw = { prepare(sql: string): { run(...a: unknown[]): Promise<unknown>; all(...a: unknown[]): Promise<Record<string, any>[]> } };
    const raw = (globalThis as unknown as { __afkConnection: { db: Raw } }).__afkConnection.db;
    const a = await joinedCell("Restore A");
    const b = await joinedCell("Restore B");
    const c = await createClient(`Restored back ${a.cellId.slice(0, 4)}`);
    const move = async (from: string | null, to: string) => {
      await updateClient(c.id, { cellId: to });
      await clientMoved({ clientId: c.id, from, to });
    };
    // The cell's agent, against a cluster that keeps what it applies.
    const namespaces = new Map<string, Record<string, any>>();
    const removed: string[] = [];
    const kube: AgentKube = {
      get: async () => null,
      apply: async (p, body) => (body.kind === "Namespace" && namespaces.set(p, body), body),
      create: async (_p, body) => body,
      patch: async (_p, body) => body,
      remove: async (p) => void (namespaces.delete(p) && removed.push(p)),
      text: async () => "",
      list: async (p) => (p.startsWith("/api/v1/namespaces?") ? [...namespaces.values()].map((n) => ({ metadata: n.metadata, status: { phase: "Active" } })) : []),
    };
    const agentCfg = readConfig({
      CELL_NAME: "fixture",
      CELL_NAMESPACE: "afk-cell-fixture",
      HUB_MACHINES: "https://machines.example.test",
      HUB_JOIN: "https://join.example.test",
      CELL_ZOT_HOST: "zot.fixture.example.test",
      CELL_CLIENT_ROLE: "afk-cell-fixture-client",
    });
    const agentOf = () => Object.assign(new Agent(agentCfg, kube), { call: async () => ({ jwt: "jwt" }) });

    // Served by A, then moved to B: the backup is taken here, holding A's release.
    await move(null, a.cellId);
    await agentOf().apply(await poll(a.cellId, 0));
    expect(namespaces.size).toBeGreaterThan(0);
    await move(a.cellId, b.cellId);
    const backup = {
      client: await raw.prepare("SELECT cell_id, cell_since FROM clients WHERE id = ?").all(c.id),
      releases: await raw.prepare("SELECT cell_id, client_id, released_at FROM cell_releases WHERE client_id = ?").all(c.id),
    };
    expect(backup.releases.map((r) => r.cell_id)).toEqual([a.cellId]);
    // Moved back to A before A's agent polled, so it never removed anything, and served by A again.
    await move(b.cellId, a.cellId);
    await agentOf().apply(await poll(a.cellId, 0));
    const served = new Set(namespaces.keys());

    // The store is restored from the backup, and A's agent, restarted, polls the restored board.
    await raw.prepare("UPDATE clients SET cell_id = ?, cell_since = ? WHERE id = ?").run(backup.client[0].cell_id, backup.client[0].cell_since, c.id);
    await raw.prepare("DELETE FROM cell_releases WHERE client_id = ?").run(c.id);
    for (const r of backup.releases) await raw.prepare("INSERT INTO cell_releases (cell_id, client_id, released_at) VALUES (?, ?, ?)").run(r.cell_id, r.client_id, r.released_at);
    const restored = await poll(a.cellId, 0);
    expect(restored.released).toEqual([c.id]);
    const agent = agentOf();
    await agent.apply(restored);
    expect(removed).toEqual([]);
    expect(new Set(namespaces.keys())).toEqual(served);
    expect(agent.unclaimed?.map((u) => u.clientId)).toEqual([c.id]);

    // A move made on the restored board is newer than anything A was given, and its release holds.
    await move(b.cellId, a.cellId);
    await move(a.cellId, b.cellId);
    await agent.apply(await poll(a.cellId, 0));
    expect(removed.sort()).toEqual([...served].sort());
  });
});

describe("the oldest chart a hub serves (AFK-3358)", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("refuses an agent below the floor with nothing ordered, and serves one at it", async () => {
    vi.stubEnv("AFK_CELL_CHART_VERSION", "0.2.151");
    vi.stubEnv("AFK_CELL_CHART_DIGEST", "sha256:named");
    const old = await joinedCell("Below the floor");
    const atFloor = await joinedCell("At the floor");
    const kept = await createClient(`Kept ${old.cellId.slice(0, 4)}`);
    const gone = await createClient(`Gone ${old.cellId.slice(0, 4)}`);
    // The old cell serves one client and was released from another: a served agent would be told both.
    for (const c of [kept, gone]) {
      await updateClient(c.id, { cellId: old.cellId });
      await clientMoved({ clientId: c.id, from: null, to: old.cellId });
    }
    await updateClient(gone.id, { cellId: atFloor.cellId });
    await clientMoved({ clientId: gone.id, from: old.cellId, to: atFloor.cellId });

    // Its hello and poll carry why and the chart alone: no clients, releases, commands or other orders.
    // An agent that stamps, so it is named the hub's chart (AFK-7337).
    const said = await helloOf(old.cellId, report({ name: "Below the floor", chartVersion: "0.2.146", stampsAgentImage: true }));
    expect(Object.keys(said).sort()).toEqual(["cellId", "chart", "refused"]);
    expect(said).toMatchObject({ chart: { version: "0.2.151", digest: "sha256:named" }, refused: expect.stringContaining(`afk-cell ${SERVED_CHART} or later`) });
    const polled = await pollOf(old.cellId, 0);
    expect(Object.keys(polled).sort()).toEqual(["chart", "refused"]);
    // One that names no chart is refused too.
    expect(await helloOf(old.cellId, report({ name: "Below the floor", chartVersion: null }))).toHaveProperty("refused");
    await helloOf(old.cellId, report({ name: "Below the floor", chartVersion: "0.2.146", stampsAgentImage: true }));

    // Its agent, on that answer, deletes nothing and upgrades to the chart named.
    const namespaces = new Map<string, Record<string, any>>([["/api/v1/namespaces/afk-fixture-kept", { kind: "Namespace", metadata: { name: "afk-fixture-kept", labels: { "afk.dev-squad.com/client": kept.id } } }]]);
    const removed: string[] = [];
    const kube: AgentKube = {
      get: async () => null,
      apply: async (_p, body) => body,
      create: async (_p, body) => body,
      patch: async (_p, body) => body,
      remove: async (p) => void removed.push(p),
      text: async () => "",
      list: async (p) => (p.startsWith("/api/v1/namespaces?") ? [...namespaces.values()].map((n) => ({ metadata: n.metadata, status: { phase: "Active" } })) : []),
    };
    const cfg = readConfig({
      CELL_NAME: "fixture",
      CELL_NAMESPACE: "afk-cell-fixture",
      HUB_MACHINES: "https://machines.example.test",
      HUB_JOIN: "https://join.example.test",
      CELL_ZOT_HOST: "zot.fixture.example.test",
      CELL_CLIENT_ROLE: "afk-cell-fixture-client",
    });
    const upgradedTo: unknown[] = [];
    const agent = Object.assign(new Agent(cfg, kube), { call: async () => ({ jwt: "jwt" }), upgradeTo: async (c: unknown) => void upgradedTo.push(c) });
    await agent.apply(said);
    await agent.apply(polled);
    expect(removed).toEqual([]);
    expect(upgradedTo).toEqual([said.chart, said.chart]);

    // The Cells card says which is refused.
    const { cells } = await cellsView();
    expect(cells.find((c) => c.id === old.cellId)?.refused).toContain("0.2.146");

    // One at the floor is served its clients.
    const served = await helloOf(atFloor.cellId, report({ name: "At the floor", chartVersion: SERVED_CHART }));
    expect("refused" in served).toBe(false);
    expect((served as CellOrders).clients.map((c) => c.id)).toEqual([gone.id]);
    expect((await poll(atFloor.cellId, 0)).clients.map((c) => c.id)).toEqual([gone.id]);
    expect((await cellsView()).cells.find((c) => c.id === atFloor.cellId)?.refused).toBeNull();
  });

  it("serves every agent where its hub names no chart, as afk-integration's slim cell", async () => {
    const slim = await joinedCell("Slim");
    const said = await helloOf(slim.cellId, report({ name: "Slim", chartVersion: null }));
    expect("refused" in said).toBe(false);
    expect((await poll(slim.cellId, 0)).commands).toEqual([]);
  });
});

describe("a delivery's copy", () => {
  it("is handed to the cell that serves the client, on its poll, and answered by that cell alone", async () => {
    const a = await joinedCell("Copying");
    const other = await joinedCell("Other");
    const c = await createClient(`Delivered ${a.cellId.slice(0, 4)}`);
    await updateClient(c.id, { cellId: a.cellId });
    const copying = copyInCell({ clientId: c.id, source: `afk/x@sha256:${"a".repeat(64)}`, target: "registry.example/x", tags: ["v1"], credential: null });
    const { commands } = await poll(a.cellId, 0);
    expect(commands).toEqual([expect.objectContaining({ type: "task", action: "copy", args: expect.objectContaining({ clientId: c.id, target: "registry.example/x" }) })]);
    // Another cell can't answer this cell's task.
    reportTask(other.cellId, commands[0].taskId, { ok: true, result: { digest: "sha256:forged" } });
    reportTask(a.cellId, commands[0].taskId, { ok: true, result: { digest: `sha256:${"a".repeat(64)}`, output: "copied" } });
    expect(await copying).toEqual({ digest: `sha256:${"a".repeat(64)}`, output: "copied" });
  });

  it("is refused for a client no cell serves", async () => {
    const c = await createClient(`Homeless ${Date.now()}`);
    await expect(copyInCell({ clientId: c.id, source: "x@sha256:1", target: "r/x", tags: [], credential: null })).rejects.toThrow(/served by no cell/);
  });
});

describe("a task lost to the agent's restart (AFK-1273)", () => {
  it("fails at once when the agent's hello no longer holds a task it held, and leaves one it holds or wasn't handed yet", async () => {
    const a = await joinedCell("Restarting");
    const c = await createClient(`Restarted ${a.cellId.slice(0, 4)}`);
    await updateClient(c.id, { cellId: a.cellId });
    const copy = (tag: string) => copyInCell({ clientId: c.id, source: `afk/x@sha256:${"a".repeat(64)}`, target: "registry.example/x", tags: [tag], credential: null });
    const lost = copy("lost");
    const kept = copy("kept");
    const { commands } = await poll(a.cellId, 0);
    expect(commands).toHaveLength(2);
    // Its next poll says it holds both (AFK-4589): from then on, missing means lost.
    expect((await poll(a.cellId, 0, undefined, commands.map((t) => t.taskId))).commands).toEqual([]);
    const waiting = copy("waiting");
    // The agent restarted: it holds the second task still (its Job outlived it, say), and never had the third.
    await hello(a.cellId, report({ name: "Restarting" }), [commands[1].taskId]);
    await expect(lost).rejects.toThrow(/agent restarted while it ran this copy, and lost it/);
    const ok = { ok: true, result: { digest: `sha256:${"a".repeat(64)}`, output: "copied" } };
    reportTask(a.cellId, commands[1].taskId, ok);
    expect(await kept).toMatchObject({ output: "copied" });
    const next = await poll(a.cellId, 0);
    expect(next.commands).toHaveLength(1);
    reportTask(a.cellId, next.commands[0].taskId, ok);
    expect(await waiting).toMatchObject({ output: "copied" });
  });

  it("hands a task nothing to a dead agent's held poll once the new agent says hello (AFK-1794)", async () => {
    const a = await joinedCell("Redeployed");
    const c = await createClient(`Redeployed ${a.cellId.slice(0, 4)}`);
    await updateClient(c.id, { cellId: a.cellId });
    const dead = poll(a.cellId, 20_000);
    await new Promise((r) => setTimeout(r, 20));
    await hello(a.cellId, report({ name: "Redeployed" }), []);
    expect((await dead).commands).toEqual([]);
    const copying = copyInCell({ clientId: c.id, source: `afk/x@sha256:${"a".repeat(64)}`, target: "registry.example/x", tags: ["v1"], credential: null });
    const { commands } = await poll(a.cellId, 0, undefined, []);
    expect(commands).toHaveLength(1);
    reportTask(a.cellId, commands[0].taskId, { ok: true, result: { digest: `sha256:${"a".repeat(64)}`, output: "copied" } });
    expect(await copying).toMatchObject({ output: "copied" });
  });

  it("fails at once a task the agent held that its next poll doesn't hold (AFK-1794)", async () => {
    const a = await joinedCell("Dropped");
    const c = await createClient(`Dropped ${a.cellId.slice(0, 4)}`);
    await updateClient(c.id, { cellId: a.cellId });
    const copy = (tag: string) => copyInCell({ clientId: c.id, source: `afk/x@sha256:${"a".repeat(64)}`, target: "registry.example/x", tags: [tag], credential: null });
    const lost = copy("lost");
    const kept = copy("kept");
    const { commands } = await poll(a.cellId, 0, undefined, []);
    expect(commands).toHaveLength(2);
    await poll(a.cellId, 0, undefined, commands.map((t) => t.taskId));
    expect((await poll(a.cellId, 0, undefined, [commands[1].taskId])).commands).toEqual([]);
    await expect(lost).rejects.toThrow(/the cell's agent restarted before it ran this copy, and lost it/);
    reportTask(a.cellId, commands[1].taskId, { ok: true, result: { digest: `sha256:${"a".repeat(64)}`, output: "copied" } });
    expect(await kept).toMatchObject({ output: "copied" });
  });

  it("hands again a task whose answer the agent gave up on, then fails it only once it was held (AFK-4589)", async () => {
    const a = await joinedCell("Slow answers");
    const c = await createClient(`Slow ${a.cellId.slice(0, 4)}`);
    await updateClient(c.id, { cellId: a.cellId });
    const copy = copyInCell({ clientId: c.id, source: `afk/x@sha256:${"a".repeat(64)}`, target: "registry.example/x", tags: ["v1"], credential: null });
    let failed: unknown = null;
    void copy.catch((e: unknown) => (failed = e));
    const lost = await poll(a.cellId, 0, undefined, []);
    expect(lost.commands).toHaveLength(1);
    // The agent gave up on that answer, so it says hello holding nothing: the copy goes again rather than failing.
    await hello(a.cellId, report({ name: "Slow answers" }), []);
    await new Promise((r) => setTimeout(r, 0));
    expect(failed).toBeNull();
    const again = await poll(a.cellId, 0, undefined, []);
    expect(again.commands.map((t) => t.taskId)).toEqual([lost.commands[0].taskId]);
    // This time it starts it; a later hello that no longer holds it is a restart, and fails it.
    await poll(a.cellId, 0, undefined, [lost.commands[0].taskId]);
    await hello(a.cellId, report({ name: "Slow answers" }), []);
    await expect(copy).rejects.toThrow(/agent restarted while it ran this copy, and lost it/);
  });

  it("stops a check's pod after a lost answer carrying the stop, with no task lost and no pod left to its deadline (AFK-4589)", async () => {
    const a = await joinedCell("Lost stops");
    const c = await createClient(`Stops ${a.cellId.slice(0, 4)}`);
    await updateClient(c.id, { cellId: a.cellId });
    const warned = vi.spyOn(log, "warn");
    const stops = ["afk-check-1", "afk-check-2"].map((name) => askCell(a.cellId, { action: "check-stop", args: { clientId: c.id, name } }, 5_000));
    expect((await poll(a.cellId, 0, undefined, [])).commands).toHaveLength(2);
    await hello(a.cellId, report({ name: "Lost stops" }), []);
    const { commands } = await poll(a.cellId, 0, undefined, []);
    expect(commands.map((t) => (t.args as { name: string }).name)).toEqual(["afk-check-1", "afk-check-2"]);
    for (const t of commands) reportTask(a.cellId, t.taskId, { ok: true, result: { removed: true } });
    expect(await Promise.all(stops)).toEqual([{ removed: true }, { removed: true }]);
    const said = warned.mock.calls.map((call) => String(call[1]));
    expect(said.filter((m) => /no longer holds/.test(m))).toEqual([]);
    expect(said.filter((m) => /handed check-stop .* again: no held list named it/.test(m))).toHaveLength(2);
    warned.mockRestore();
  });

  it("says of a poll answered near its agent's 40 s timeout how long each part took, and nothing of a quick one (AFK-4589)", () => {
    expect(slowPollLine(0, 3_000, 28_000, 2, 34_999)).toBeNull();
    expect(slowPollLine(0, 3_000, 28_000, 12, 41_500)).toBe(
      "its poll was answered after 41.5 s (3.0 s before the hold, 25.0 s held, 13.5 s after), carrying 12 command(s); its agent gives up at 40.0 s",
    );
  });

  it("hands a command that came while its answer was made with that answer (AFK-5322)", async () => {
    const a = await joinedCell("Late command");
    const c = await createClient(`Late ${a.cellId.slice(0, 4)}`);
    await updateClient(c.id, { cellId: a.cellId });
    const real = cellBox.poll.bind(cellBox);
    const ask = () => askCell(a.cellId, { action: "check-stop", args: { clientId: c.id, name: "afk-check-late" } }, 5_000).catch(() => undefined);
    // The hold ends with nothing; the ask comes as the answer is made.
    const taken = vi.spyOn(cellBox, "poll").mockImplementationOnce(async (peer, holdMs) => {
      const out = await real(peer, holdMs);
      void ask();
      return out;
    });
    const { commands } = await poll(a.cellId, 0);
    expect(commands.map((t) => (t.args as { name: string }).name)).toEqual(["afk-check-late"]);
    taken.mockRestore();
  });

  it("waits as before for an agent whose hello reports no tasks", async () => {
    const a = await joinedCell("Older agent");
    const c = await createClient(`Older ${a.cellId.slice(0, 4)}`);
    await updateClient(c.id, { cellId: a.cellId });
    const copying = copyInCell({ clientId: c.id, source: `afk/x@sha256:${"a".repeat(64)}`, target: "registry.example/x", tags: ["v1"], credential: null });
    const { commands } = await poll(a.cellId, 0);
    await hello(a.cellId, report({ name: "Older agent" }));
    reportTask(a.cellId, commands[0].taskId, { ok: true, result: { digest: `sha256:${"a".repeat(64)}`, output: "late" } });
    expect(await copying).toMatchObject({ output: "late" });
  });
});

describe("a poll's answer at 113 sessions live (AFK-5322)", () => {
  it("goes by its deadline with all 17 commands, its late gateway orders carried by the next answer and its late verdicts' acts unmade", async () => {
    const a = await joinedCell("Busy cell");
    const c = await createClient(`Busy ${a.cellId.slice(0, 4)}`);
    await updateClient(c.id, { cellId: a.cellId });
    const warned = vi.spyOn(log, "warn");
    const stops = Array.from({ length: 17 }, (_, i) => askCell(a.cellId, { action: "check-stop", args: { clientId: c.id, name: `afk-check-${i}` } }, 60_000).catch(() => undefined));
    // Running pods of sessions this hub never knew: each a Delete, its gateway tokens revoked as an answer carries it.
    const sessions = { budget: { memoryBytes: 1, reserveBytes: 0 }, server: "", sandboxes: Array.from({ length: 113 }, (_, i) => ({ session: `busy-${a.cellId.slice(0, 4)}-${i}`, job: "do", mode: "Running" as const, memoryBytes: 2 * 1024 ** 3 })), gateway: { host: "afk-gateway.cell.svc.cluster.local" } };
    stepped.hold("egress");
    stepped.hold("sessions");
    // Its deadline already past as the poll arrives: the answer carries what has settled.
    const first = await poll(a.cellId, 25_000, sessions, [], Date.now() - POLL_ANSWER_MS);
    expect(first.commands).toHaveLength(17);
    expect(first.gateway).toBeUndefined();
    expect(first.sandboxes).toBeUndefined();
    const said = warned.mock.calls.map((call) => String(call[1]));
    expect(said).toContain(`${a.cellId}: its answer went without its gateway orders, still running after 0.0 s`);
    expect(said).toContain(`${a.cellId}: its answer went without its session verdicts, still running after 0.0 s`);
    expect(gatewayRecord(a.cellId)?.sent ?? []).toEqual([]);
    const built = Date.now();
    stepped.step("egress");
    stepped.step("sessions");
    // The first judging settles, unsent: none of its acts is made.
    const kept = (globalThis as unknown as { __afkPollAnswers: Map<string, { judging?: unknown }> }).__afkPollAnswers;
    await vi.waitFor(() => expect(kept.get(a.cellId)?.judging).toBeUndefined());
    expect(Object.keys(await gatewayRevocations()).filter((k) => k.startsWith(`busy-${a.cellId.slice(0, 4)}-`))).toEqual([]);
    const next = await poll(a.cellId, 0, sessions, first.commands.map((t) => t.taskId));
    expect(next.gateway).toBeTruthy();
    expect(gatewayRecord(a.cellId)?.sent).toEqual([expect.objectContaining({ builtAt: expect.any(Number) })]);
    expect(gatewayRecord(a.cellId)!.sent[0].builtAt).toBeLessThanOrEqual(built);
    // The second judging's, carried, were.
    expect(next.sandboxes).toHaveLength(113);
    expect(next.sandboxes!.every((v) => v.mode === "Delete")).toBe(true);
    expect(Object.keys(await gatewayRevocations()).filter((k) => k.startsWith(`busy-${a.cellId.slice(0, 4)}-`))).toHaveLength(113);
    for (const t of first.commands) reportTask(a.cellId, t.taskId, { ok: true, result: {} });
    await Promise.all(stops);
    warned.mockRestore();
  });
});

describe("a task's report the agent sends again (AFK-6104)", () => {
  /** An agent whose reports reach this hub's own `reportTask`, as the report route hands them on, after `fail` says how each try goes. */
  function reporting(cellId: string, fail: (n: number) => "before" | "after" | null) {
    const agent = new Agent(readConfig({ CELL_NAME: "fixture", CELL_NAMESPACE: "afk-cell-fixture", HUB_MACHINES: "https://m.test", HUB_JOIN: "https://j.test", CELL_ZOT_HOST: "zot.fixture.test", CELL_CLIENT_ROLE: "r" }), {} as AgentKube);
    const answers: string[] = [];
    let n = 0;
    const lost = () => new HubAnswered("/api/cells/agent/report: 503 upstream connect error or disconnect/reset before headers. reset reason: connection termination", 503);
    Object.assign(agent, {
      reportHold: new ReportHold(hubRefused, 1, 60_000, () => {}),
      probe: async () => ({ reached: true, status: 200 }),
      call: async (_origin: string, _route: string, b: { taskId: string; ok: boolean; result?: Record<string, unknown>; error?: string }) => {
        const how = fail(n++);
        if (how === "before") throw lost();
        answers.push(reportTask(cellId, b.taskId, { ok: b.ok, result: b.result, error: b.error }));
        if (how === "after") throw lost();
        return { ok: true };
      },
    });
    return { agent, answers };
  }

  it("records the task's own result where the door answered its first report with a 503", async () => {
    const a = await joinedCell("Reporting");
    const asked = askCell(a.cellId, { action: "probe", args: {} as never }, 60_000);
    const { commands } = await poll(a.cellId, 0);
    const { agent, answers } = reporting(a.cellId, (n) => (n === 0 ? "before" : null));
    await agent.task(commands[0]);
    expect(await asked).toEqual({ reached: true, status: 200 });
    expect(answers).toEqual(["taken"]);
  });

  it("records once a report that reached the hub and lost its answer, taking the agent's repeat as a repeat", async () => {
    const a = await joinedCell("Repeating");
    const asked = askCell(a.cellId, { action: "probe", args: {} as never }, 60_000);
    const { commands } = await poll(a.cellId, 0);
    const { agent, answers } = reporting(a.cellId, (n) => (n === 0 ? "after" : null));
    await agent.task(commands[0]);
    expect(await asked).toEqual({ reached: true, status: 200 });
    expect(answers).toEqual(["taken", "unknown"]);
  });
});

describe("a session start sent across its agent's restart (AFK-4382)", () => {
  it("asks the session task the restart lost again, and the agent that comes back makes its pod", async () => {
    const a = await joinedCell("Upgrading");
    let lost = 0;
    const failed: string[] = [];
    const ask = () => askCell(a.cellId, { action: "session", args: { session: "s-restart" } as never }, 60_000);
    const started = askAgainOnRestart(ask, async () => void lost++, (e) => failed.push(e.message));
    // The old agent takes it in its last poll, then is replaced holding nothing.
    const { commands } = await poll(a.cellId, 0, undefined, []);
    expect(commands).toHaveLength(1);
    // Its next poll says it holds it (AFK-4589: a task never listed is handed again, not lost).
    await poll(a.cellId, 0, undefined, [commands[0].taskId]);
    await hello(a.cellId, report({ name: "Upgrading" }), []);
    // The new agent's first poll is handed it again, as a task of its own.
    const again = await poll(a.cellId, 5_000, undefined, []);
    expect(again.commands).toHaveLength(1);
    expect(again.commands[0].taskId).not.toBe(commands[0].taskId);
    reportTask(a.cellId, again.commands[0].taskId, { ok: true, result: { applied: "resumed" } });
    expect(await started).toEqual({ applied: "resumed" });
    expect(lost).toBe(1);
    expect(failed).toEqual([]);
  });
});

describe("a cell's gateway as an alert source (AFK-2259)", () => {
  it("makes the source at the first poll that reports a gateway, and reads the cell bad once it is behind", async () => {
    const a = await joinedCell("Stuck gateway cell");
    const afk = await createProduct(`Gateway alerts ${a.cellId.slice(0, 4)}`);
    process.env.AFK_CELL_DISK_PRODUCT = afk.slug;
    try {
      const report = (gateway: Record<string, unknown>) => ({ budget: { memoryBytes: 1, reserveBytes: 0 }, server: "", sandboxes: [], gateway: { host: "afk-gateway.cell.svc.cluster.local", ...gateway } });
      await poll(a.cellId, 0, report({ applied: "0".repeat(64), error: "config not written: 1203012 bytes" }));
      await expect.poll(async () => (await listAlertSources(afk.id)).map((s) => s.kind)).toContain("gateway_behind");
      const source = (await listAlertSources(afk.id)).find((s) => s.kind === "gateway_behind")!;
      const mine = async () => (await collectFromCredentials(source))?.find((r) => r.groupKey === gatewayBehindGroupKey(a.cellId));
      expect(await mine()).toMatchObject({ bad: false });
      vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + BEHIND_MS });
      try {
        // Its agent still polls; only its gateway is stuck.
        await poll(a.cellId, 0, report({ applied: "0".repeat(64), error: "config not written: 1203012 bytes" }));
        expect(await mine()).toMatchObject({ bad: true, details: expect.objectContaining({ error: "config not written: 1203012 bytes" }) });
      } finally {
        vi.useRealTimers();
      }
    } finally {
      delete process.env.AFK_CELL_DISK_PRODUCT;
    }
  });
});

describe("a cell's gateway config size (AFK-1815)", () => {
  it("keeps what its agent last said, through a hello that says nothing, and clears it when the agent says none", async () => {
    const a = await joinedCell("Gateway cell");
    expect((await getCell(a.cellId))!.gatewayConfig).toBeNull();
    const config = { bytes: 529_408, largest: "listener.yaml", largestBytes: 420_000, at: "2026-10-26T07:00:00.000Z" };
    await hello(a.cellId, report({ name: "Gateway cell", gatewayConfig: config }));
    expect((await getCell(a.cellId))!.gatewayConfig).toEqual(config);
    // An older agent, or one that hasn't rendered since it restarted, says nothing: the last stands.
    await hello(a.cellId, report({ name: "Gateway cell" }));
    expect((await getCell(a.cellId))!.gatewayConfig).toEqual(config);
    // One the hub can't read, as a hub rolled back behind its agents reads it, keeps the last too (AFK-2339).
    await hello(a.cellId, report({ name: "Gateway cell", gatewayConfig: readCellGatewayConfig({ ...config, bytes: "big" }) }));
    expect((await getCell(a.cellId))!.gatewayConfig).toEqual(config);
    // One that runs no gateway says none.
    await hello(a.cellId, report({ name: "Gateway cell", gatewayConfig: null }));
    expect((await getCell(a.cellId))!.gatewayConfig).toBeNull();
  });

  it("reads into the gateway_behind source, held bad down to the clear line by the group's last state (AFK-6374)", async () => {
    const a = await joinedCell("Growing gateway cell");
    const afk = await createProduct(`Gateway config ${a.cellId.slice(0, 4)}`);
    const source = await upsertAlertSource({ productId: afk.id, kind: "gateway_behind", label: GATEWAY_BEHIND_SOURCE_LABEL });
    const at = "2026-11-21T00:30:00.000Z";
    const said = async (kb: number) => {
      await hello(a.cellId, report({ name: "Growing gateway cell", gatewayConfig: { bytes: kb * 1024, largest: "lds.yaml", largestBytes: 1, at } }));
      const r = (await collectFromCredentials(source))?.find((x) => x.groupKey === gatewayConfigGroupKey(a.cellId));
      if (r) await recordAlertReading(source.id, r);
      return r;
    };
    expect(await said(740)).toMatchObject({ bad: false });
    expect(await said(770)).toMatchObject({ bad: true, details: expect.objectContaining({ bytes: 770 * 1024, saidAt: at }) });
    expect(await said(740)).toMatchObject({ bad: true });
    expect(await said(700)).toMatchObject({ bad: false });
    await forgetCell(a.cellId);
    expect((await collectFromCredentials(source))?.find((x) => x.groupKey === gatewayConfigGroupKey(a.cellId))).toBeUndefined();
  });
});

describe("what a cell's cluster can do (AFK-2628)", () => {
  it("keeps what its agent last read, through a hello that says nothing, and shows it on the Cells card", async () => {
    const a = await joinedCell("Cluster cell");
    expect((await getCell(a.cellId))!.capabilities).toBeNull();
    const capabilities = {
      version: "1.36.4",
      nodes: [{ name: "n1", pool: "burst" as const, kubelet: "v1.36.4", capacityBytes: 12.5 * 2 ** 30, allocatableBytes: 12 * 2 ** 30, swapBytes: 0 }],
      swap: "none" as const,
      throttling: false,
      resize: true,
      unread: null,
      at: "2026-10-29T12:00:00.000Z",
    };
    // The hub keeps the room its node gave (AFK-6680).
    const kept = { ...capabilities, lastRoom: { burst: { bytes: 12 * 2 ** 30, daemons: false } } };
    await hello(a.cellId, report({ name: "Cluster cell", capabilities }));
    expect((await getCell(a.cellId))!.capabilities).toEqual(kept);
    // An agent older than the report says nothing of it, which leaves the last one standing.
    await hello(a.cellId, report({ name: "Cluster cell" }));
    expect((await getCell(a.cellId))!.capabilities).toEqual(kept);
    const card = (await cellsView()).cells.find((c) => c.id === a.cellId)!;
    expect(card.clusterLine).toBe("Kubernetes 1.36 · resize in place · no swap · no throttling · 1 node of 12 GiB · 0.5 GiB held back a node");
  });

  it("keeps the room its pool's node last gave through a hello whose pool has none, and takes a new node's in its place (AFK-6680)", async () => {
    const a = await joinedCell("Scaled cell");
    const node = (allocGiB: number) => ({ name: "n1", pool: "burst" as const, kubelet: "v1.36.4", capacityBytes: (allocGiB + 0.5) * 2 ** 30, allocatableBytes: allocGiB * 2 ** 30, daemonBytes: 2 ** 30, swapBytes: 0 });
    const capabilities = (nodes: ReturnType<typeof node>[]) => ({ version: "1.36.4", nodes, swap: "none" as const, throttling: false, resize: true, unread: null, at: "2026-11-11T12:00:00.000Z" });
    // An agent's word of it is dropped.
    await hello(a.cellId, report({ name: "Scaled cell", capabilities: { ...capabilities([]), lastRoom: { burst: { bytes: 64 * 2 ** 30, daemons: true } } } }));
    expect((await getCell(a.cellId))!.capabilities!.lastRoom).toBeUndefined();
    await hello(a.cellId, report({ name: "Scaled cell", capabilities: capabilities([node(14)]) }));
    await hello(a.cellId, report({ name: "Scaled cell", capabilities: capabilities([]) }));
    expect((await getCell(a.cellId))!.capabilities).toEqual({ ...capabilities([]), lastRoom: { burst: { bytes: 13 * 2 ** 30, daemons: true } } });
    // A smaller node replaces it, never a running maximum.
    await hello(a.cellId, report({ name: "Scaled cell", capabilities: capabilities([node(7)]) }));
    await hello(a.cellId, report({ name: "Scaled cell", capabilities: capabilities([]) }));
    expect((await getCell(a.cellId))!.capabilities!.lastRoom).toEqual({ burst: { bytes: 6 * 2 ** 30, daemons: true } });
  });
});

describe("a cell's Zot disk (AFK-1813)", () => {
  it("keeps what its agent last said, keeps it through a hello from an older agent, and makes the cells' alert source", async () => {
    const a = await joinedCell("Disk cell");
    expect((await getCell(a.cellId))!.registryDisk).toBeNull();
    const disk = { usedBytes: 25 * 2 ** 30, sizeBytes: 30 * 2 ** 30, at: "2026-10-22T10:00:00.000Z" };
    const afk = await createProduct(`Disk alerts ${a.cellId.slice(0, 4)}`);
    process.env.AFK_CELL_DISK_PRODUCT = afk.slug;
    await hello(a.cellId, report({ name: "Disk cell", registryDisk: disk }));
    expect((await getCell(a.cellId))!.registryDisk).toEqual(disk);
    // An agent older than the reading says nothing of it, which leaves the last one standing.
    await hello(a.cellId, report({ name: "Disk cell" }));
    expect((await getCell(a.cellId))!.registryDisk).toEqual(disk);
    // One that couldn't read it says so.
    await hello(a.cellId, report({ name: "Disk cell", registryDisk: null }));
    expect((await getCell(a.cellId))!.registryDisk).toBeNull();
    await expect.poll(async () => (await listAlertSources(afk.id)).map((s) => s.kind)).toContain("cell_disk");
    // And the hub's builds that keep failing, from the first hello (AFK-2140).
    await expect.poll(async () => (await listAlertSources(afk.id)).map((s) => s.kind)).toContain("build_failures");
    delete process.env.AFK_CELL_DISK_PRODUCT;
  });
});

describe("a cell's webhook path (AFK-10973)", () => {
  it("keeps what its agent's hello said, through a hello that says nothing of it, and makes the cells' alert source", async () => {
    const a = await joinedCell("Webhook cell");
    const afk = await createProduct(`Webhook alerts ${a.cellId.slice(0, 4)}`);
    process.env.AFK_CELL_DISK_PRODUCT = afk.slug;
    const cell = (await getCell(a.cellId))!;
    const webhookPath = { verdict: "unanswered" as const, namespace: "devsquad-acme", at: new Date().toISOString(), message: 'failed calling webhook "verify.devsquad.cells.afk.dev-squad.com"' };
    await hello(a.cellId, { ...report({ name: "Webhook cell" }), webhookPath });
    expect(webhookPathReadings([cell])).toMatchObject([{ groupKey: webhookPathGroupKey(a.cellId), bad: true }]);
    // An agent older than the watch says nothing of it, which leaves the last reading standing.
    await hello(a.cellId, report({ name: "Webhook cell" }));
    expect(webhookPathReadings([cell])).toMatchObject([{ bad: true }]);
    await hello(a.cellId, { ...report({ name: "Webhook cell" }), webhookPath: { ...webhookPath, verdict: "answered" as const } });
    expect(webhookPathReadings([cell])).toMatchObject([{ bad: false }]);
    await expect.poll(async () => (await listAlertSources(afk.id)).map((s) => s.kind)).toContain("webhook_path");
    delete process.env.AFK_CELL_DISK_PRODUCT;
  });
});

describe("a cell's BuildKits' disks (AFK-6222)", () => {
  it("keeps what its agent last said, through a hello that says nothing of them, and makes the cells' alert source", async () => {
    const a = await joinedCell("BuildKit cell");
    expect((await getCell(a.cellId))!.buildkitDisks).toEqual([]);
    const afk = await createProduct(`BuildKit alerts ${a.cellId.slice(0, 4)}`);
    process.env.AFK_CELL_DISK_PRODUCT = afk.slug;
    const disks = [
      { kind: "fenced" as const, clientId: "c1", usedBytes: 31 * 2 ** 30, sizeBytes: 32 * 2 ** 30, at: "2026-11-10T00:10:00.000Z", sharedBytes: 9 * 2 ** 30, privateBytes: 15 * 2 ** 30, ingestBytes: 2 ** 30, made: { by: "remake" as const, usedBytes: 0 } },
    ];
    await hello(a.cellId, report({ name: "BuildKit cell", buildkitDisks: disks }));
    expect((await getCell(a.cellId))!.buildkitDisks).toEqual(disks);
    // An agent older than the reading, or one that has built nothing since it started, says nothing, which leaves the last standing.
    await hello(a.cellId, report({ name: "BuildKit cell" }));
    expect((await getCell(a.cellId))!.buildkitDisks).toEqual(disks);
    await expect.poll(async () => (await listAlertSources(afk.id)).map((s) => s.kind)).toContain("cell_disk");
    delete process.env.AFK_CELL_DISK_PRODUCT;
  });
});

describe("a cell's code-back runs (AFK-11666)", () => {
  it("keeps whether its agent runs a code-back run, as each hello says, and reads an older agent's silence as no", async () => {
    const a = await joinedCell("Code-back cell");
    expect((await getCell(a.cellId))!.readsCodeBack).toBe(false);
    await hello(a.cellId, report({ name: "Code-back cell", readsCodeBack: true }));
    expect((await getCell(a.cellId))!.readsCodeBack).toBe(true);
    // A rolled-back agent says nothing of it, and no code-back run starts there again.
    await hello(a.cellId, report({ name: "Code-back cell" }));
    expect((await getCell(a.cellId))!.readsCodeBack).toBe(false);
  });
});

describe("a cell's probe forms (AFK-4639)", () => {
  it("keeps whether its agent runs the probe forms beyond a GET, as each hello says, and reads an older agent's silence as no", async () => {
    const a = await joinedCell("Probing cell");
    expect((await getCell(a.cellId))!.probeForms).toBe(false);
    await hello(a.cellId, report({ name: "Probing cell", probeForms: true }));
    expect((await getCell(a.cellId))!.probeForms).toBe(true);
    // A rolled-back agent says nothing of it, and is asked only GETs again.
    await hello(a.cellId, report({ name: "Probing cell" }));
    expect((await getCell(a.cellId))!.probeForms).toBe(false);
  });
});

describe("a cell's checks pool (AFK-5387)", () => {
  it("keeps whether its agent places check pods on a checks pool, as each hello says, and reads an older agent's silence as none", async () => {
    const a = await joinedCell("Pooled cell");
    expect((await getCell(a.cellId))!.checksPool).toBe(false);
    await hello(a.cellId, report({ name: "Pooled cell", checksPool: true }));
    expect((await getCell(a.cellId))!.checksPool).toBe(true);
    await hello(a.cellId, report({ name: "Pooled cell", checksPool: false }));
    expect((await getCell(a.cellId))!.checksPool).toBe(false);
    await hello(a.cellId, report({ name: "Pooled cell", checksPool: true }));
    // A rolled-back agent says nothing of it, and its trains take one landing at a time again.
    await hello(a.cellId, report({ name: "Pooled cell" }));
    expect((await getCell(a.cellId))!.checksPool).toBe(false);
  });
});

describe("a cell's agent image stamp (AFK-4677)", () => {
  it("keeps whether its agent stamps a release's chart with its own image, as each hello says, and reads an older agent's silence as no", async () => {
    const a = await joinedCell("Stamping cell");
    expect((await getCell(a.cellId))!.stampsAgentImage).toBe(false);
    await hello(a.cellId, report({ name: "Stamping cell", stampsAgentImage: true }));
    expect((await getCell(a.cellId))!.stampsAgentImage).toBe(true);
    // A rolled-back agent says nothing of it. The hub reads the column no longer, asking every agent for the stamp (AFK-7337).
    await hello(a.cellId, report({ name: "Stamping cell" }));
    expect((await getCell(a.cellId))!.stampsAgentImage).toBe(false);
  });
});

describe("the chart a cell is named (AFK-4677, AFK-7337)", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("names a cell the hub's chart only once its hello says its agent stamps, and none before", async () => {
    vi.stubEnv("AFK_CELL_CHART_VERSION", "0.2.300");
    vi.stubEnv("AFK_CELL_CHART_DIGEST", "sha256:image");
    const a = await joinedCell("Older agent");
    expect((await helloOf(a.cellId, report({ name: "Older agent", chartVersion: "0.2.299" }))).chart).toBeNull();
    expect((await pollOf(a.cellId, 0)).chart).toBeNull();
    expect((await helloOf(a.cellId, report({ name: "Older agent", chartVersion: "0.2.299", stampsAgentImage: true }))).chart).toEqual({ version: "0.2.300", digest: "sha256:image" });
    expect((await pollOf(a.cellId, 0)).chart).toEqual({ version: "0.2.300", digest: "sha256:image" });
    for (const cell of [null, {}, { stampsAgentImage: false }]) expect(chartFor(cell)).toBeNull();
  });
});

describe("the door", () => {
  const lookups = (path: string, method = "POST") => ({
    door: true,
    user: async () => null,
    runner: () => null,
    cell: (t: string) => (t === "afkcell.good" ? "cell-1" : null),
    request: { method, path },
  });
  const headers = (h: Record<string, string>) => ({ get: (n: string) => h[n.toLowerCase()] ?? null });

  it("lets the join hostname reach the join alone", async () => {
    expect(await whoIs(headers({ "x-afk-door": "join" }), null, lookups("/api/cells/join"))).toEqual({ ok: true, who: { kind: "joining" } });
    expect((await whoIs(headers({ "x-afk-door": "join" }), null, lookups("/api/clients"))).ok).toBe(false);
    expect((await whoIs(headers({ "x-afk-door": "join" }), null, lookups("/api/cells/join", "GET"))).ok).toBe(false);
  });

  it("lets the probe route reach the version alone, by GET or HEAD (AFK-2141, AFK-11492)", async () => {
    expect(await whoIs(headers({ "x-afk-door": "probe" }), null, lookups("/api/version", "GET"))).toEqual({ ok: true, who: { kind: "probe" } });
    // An outside monitor's HEAD, as UptimeRobot sends by default.
    expect(await whoIs(headers({ "x-afk-door": "probe" }), null, lookups("/api/version", "HEAD"))).toEqual({ ok: true, who: { kind: "probe" } });
    for (const method of ["POST", "PUT", "DELETE", "OPTIONS"]) expect([method, (await whoIs(headers({ "x-afk-door": "probe" }), null, lookups("/api/version", method))).ok]).toEqual([method, false]);
    expect((await whoIs(headers({ "x-afk-door": "probe" }), null, lookups("/api/status", "GET"))).ok).toBe(false);
    expect((await whoIs(headers({ "x-afk-door": "probe" }), null, lookups("/api/status", "HEAD"))).ok).toBe(false);
    expect((await whoIs(headers({ "x-afk-door": "probe" }), null, lookups("/api/version/x", "GET"))).ok).toBe(false);
    // A bearer on the probe route names nobody: it is still the probe.
    expect(await whoIs(headers({ "x-afk-door": "probe", authorization: "Bearer afkcell.good" }), null, lookups("/api/version", "GET"))).toEqual({ ok: true, who: { kind: "probe" } });
  });

  it("lets the issuer hostname reach afk's two issuer documents alone, by GET (AFK-2146)", async () => {
    const as = headers({ "x-afk-door": "issuer" });
    for (const p of ["/api/issuer/openid-configuration", "/api/issuer/jwks"]) {
      expect(await whoIs(as, null, lookups(p, "GET"))).toEqual({ ok: true, who: { kind: "issuer" } });
      expect((await whoIs(as, null, lookups(p, "POST"))).ok).toBe(false);
    }
    for (const p of ["/api/issuer", "/api/clients", "/.well-known/openid-configuration", "/jwks"]) expect((await whoIs(as, null, lookups(p, "GET"))).ok).toBe(false);
  });

  it("lets a cell's token reach its agent's routes and nothing else of afk's", async () => {
    const as = { "x-afk-door": "machines", authorization: "Bearer afkcell.good" };
    expect(await whoIs(headers(as), null, lookups("/api/cells/agent/poll"))).toEqual({ ok: true, who: { kind: "cell", cellId: "cell-1" } });
    expect(await whoIs(headers(as), null, lookups("/api/clients/x", "PATCH"))).toEqual({
      ok: false,
      reason: "a cell's token reaches only the routes of its agent",
    });
    expect((await whoIs(headers({ ...as, authorization: "Bearer afkcell.bad" }), null, lookups("/api/cells/agent/poll"))).ok).toBe(false);
  });
});

/** A CSR's stand-in: the fake cert-manager never parses it, only the server's PEM check does. */
async function csrFor(): Promise<string> {
  return CSR;
}

/** A real self-signed certificate with this common name, made by openssl, as `signing.test.ts` makes its own. */
function opensslCert(cn: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), "afk-cell-cert-"));
  try {
    const { privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    writeFileSync(path.join(dir, "k.pem"), privateKey.export({ type: "pkcs8", format: "pem" }));
    execFileSync("openssl", ["req", "-x509", "-new", "-key", path.join(dir, "k.pem"), "-subj", `/CN=${cn}`, "-days", "2", "-out", path.join(dir, "c.pem")], {
      cwd: dir,
      stdio: "ignore",
    });
    return readFileSync(path.join(dir, "c.pem"), "utf8");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("a cell's wildcard (AFK-813)", () => {
  it("hands a cell the wildcard the hub issued for it, and none it didn't", async () => {
    const asked: string[] = [];
    setKubeForTests({
      async get(p: string) {
        asked.push(p);
        if (!p.endsWith("/secrets/cell-wildcard-cell-a")) return null;
        return { data: { "tls.crt": Buffer.from("CERT").toString("base64"), "tls.key": Buffer.from("KEY").toString("base64") } };
      },
      async create() {
        return {};
      },
      async remove() {},
    } as Kube);
    expect(await cellWildcard("cell-a")).toEqual({ certificate: "CERT", key: "KEY" });
    expect(await cellWildcard("cell-b")).toBeNull();
    expect(asked.every((p) => p.startsWith("/api/v1/namespaces/"))).toBe(true);
  });
});

describe("a cell's wildcard by domain alone (AFK-7716)", () => {
  const wildcards = (secrets: Record<string, string>) => {
    const asked: string[] = [];
    setKubeForTests({
      async get(p: string) {
        asked.push(p);
        const name = p.split("/secrets/")[1];
        const cert = secrets[name];
        return cert ? { data: { "tls.crt": Buffer.from(cert).toString("base64"), "tls.key": Buffer.from("KEY").toString("base64") } } : null;
      },
      async create() {
        return {};
      },
      async remove() {},
    } as Kube);
    return asked;
  };
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("hands the domain's wildcard to the joined cell an Admin named it for, whatever its id", async () => {
    vi.stubEnv("AFK_CELL_WILDCARD_DOMAINS", "rehearsal.example.com");
    const asked = wildcards({ "cell-wildcard-rehearsal-example-com": "BY-DOMAIN" });
    const id = `bring-up-${Math.random().toString(36).slice(2, 8)}`;
    await nameWildcardDomain(id, "rehearsal.example.com");
    await addCell(id, "Rehearsal cell");
    expect(await cellWildcard(id)).toEqual({ certificate: "BY-DOMAIN", key: "KEY" });
    expect(asked).toEqual(["/api/v1/namespaces/afk/secrets/cell-wildcard-rehearsal-example-com"]);
    await forgetCell(id);

    // The next bring-up's cell, a new id under the same domain, takes it with no edit to the chart.
    const next = `${id}-next`;
    await nameWildcardDomain(next, "rehearsal.example.com");
    await addCell(next, "Rehearsal cell");
    expect(await cellWildcard(next)).toEqual({ certificate: "BY-DOMAIN", key: "KEY" });
  });

  it("hands a cell no domain's wildcard by what it reports, nor one named for a cell not joined", async () => {
    vi.stubEnv("AFK_CELL_WILDCARD_DOMAINS", "named.example.com");
    wildcards({ "cell-wildcard-named-example-com": "BY-DOMAIN" });
    const unnamed = `unnamed-${Math.random().toString(36).slice(2, 8)}`;
    await addCell(unnamed, "Another client's cell");
    await helloOf(unnamed, report({ environments: { cell: "other", domain: "named.example.com", ingress: "gateway", gateway: null } }));
    expect(await cellWildcard(unnamed)).toBeNull();
    const pending = `pending-${Math.random().toString(36).slice(2, 8)}`;
    await nameWildcardDomain(pending, "named.example.com");
    expect(await cellWildcard(pending)).toBeNull();
  });

  it("refuses a second joined cell the domain, and hands the wildcard to neither while both are joined", async () => {
    vi.stubEnv("AFK_CELL_WILDCARD_DOMAINS", "twice.example.com");
    wildcards({ "cell-wildcard-twice-example-com": "BY-DOMAIN" });
    const first = `first-${Math.random().toString(36).slice(2, 8)}`;
    const second = `second-${Math.random().toString(36).slice(2, 8)}`;
    await nameWildcardDomain(first, "twice.example.com");
    await nameWildcardDomain(second, "twice.example.com");
    await addCell(first, "First");
    await expect(nameWildcardDomain(`third-${first}`, "twice.example.com")).rejects.toThrow(/already named twice\.example\.com/);
    await addCell(second, "Second");
    await expect(cellWildcard(first)).rejects.toThrow(/2 joined cells were named twice\.example\.com/);
    await expect(cellWildcard(second)).rejects.toThrow(/2 joined cells/);
    await forgetCell(first);
    expect(await cellWildcard(second)).toEqual({ certificate: "BY-DOMAIN", key: "KEY" });
  });

  it("keeps a cell named by id on its own Secret where the chart names its domain by id", async () => {
    vi.stubEnv("AFK_CELL_WILDCARD_DOMAINS", "");
    const asked = wildcards({ "cell-wildcard-pinned-a": "BY-ID" });
    await nameWildcardDomain("pinned-a", "pinned.example.com");
    await addCell("pinned-a", "Pinned");
    expect(await cellWildcard("pinned-a")).toEqual({ certificate: "BY-ID", key: "KEY" });
    expect(asked).toEqual(["/api/v1/namespaces/afk/secrets/cell-wildcard-pinned-a"]);
  });
});

describe("a cell agent's pod record, kept in the store at its hello (AFK-12928)", () => {
  const pod = (restarts: number | null, name = "afk-cell-agent-7c9f-x2") => ({
    pod: name,
    startedAt: "2026-12-04T08:00:00.000Z",
    restarts,
    lastEnd: restarts ? { reason: "OOMKilled", exitCode: 137, startedAt: "2026-12-04T07:58:00.000Z", finishedAt: "2026-12-04T07:59:00.000Z" } : null,
    limitBytes: 2 ** 30,
  });
  const kept = async (cellId: string) =>
    ((await connection.db.prepare("SELECT pod, restarts FROM cell_agent_pods WHERE cell_id = ? ORDER BY heard_at, seq").all(cellId)) as { pod: string; restarts: number }[]).map(
      (r) => `${r.pod}:${Number(r.restarts)}`,
    );
  afterEach(() => {
    keepFails.next = 0;
    forgetAgentPods();
  });

  it("keeps a changed record once, none across a hub install, and none without a restart count", async () => {
    const a = await joinedCell("Kept pods");
    await hello(a.cellId, { ...report({ name: "Kept pods" }), agentPod: pod(null) });
    expect(await kept(a.cellId)).toEqual([]);
    await hello(a.cellId, { ...report({ name: "Kept pods" }), agentPod: pod(0) });
    await hello(a.cellId, { ...report({ name: "Kept pods" }), agentPod: pod(0) });
    // A hub install wipes the process's record; the same record said again adds no row.
    forgetAgentPods();
    await hello(a.cellId, { ...report({ name: "Kept pods" }), agentPod: pod(0) });
    await hello(a.cellId, { ...report({ name: "Kept pods" }), agentPod: pod(1) });
    expect(await kept(a.cellId)).toEqual(["afk-cell-agent-7c9f-x2:0", "afk-cell-agent-7c9f-x2:1"]);
  });

  it("answers a hello whose write fails, and writes the record at the next hello", async () => {
    const a = await joinedCell("Unkept pods");
    keepFails.next = 1;
    const said = await hello(a.cellId, { ...report({ name: "Unkept pods" }), agentPod: pod(2) });
    expect(said.cellId).toBe(a.cellId);
    expect(await kept(a.cellId)).toEqual([]);
    await hello(a.cellId, { ...report({ name: "Unkept pods" }), agentPod: pod(2) });
    expect(await kept(a.cellId)).toEqual(["afk-cell-agent-7c9f-x2:2"]);
  });

  it("prunes a superseded row past the week at a hello whose record hasn't changed", async () => {
    const c = "cell-prune-unchanged";
    const t0 = Date.parse("2026-12-04T09:00:00.000Z");
    const day = 24 * 3_600_000;
    await keepAgentPod(c, pod(0), t0 - 10 * day);
    await keepAgentPod(c, pod(1), t0 - day);
    expect(await kept(c)).toEqual(["afk-cell-agent-7c9f-x2:0", "afk-cell-agent-7c9f-x2:1"]);
    // A week on, the agent still says the same record: no row, but the first row goes.
    await keepAgentPod(c, pod(1), t0 + 7 * day);
    expect(await kept(c)).toEqual(["afk-cell-agent-7c9f-x2:1"]);
  });
});
