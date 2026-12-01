import { afterEach, describe, expect, it, vi } from "vitest";

const { writes } = vi.hoisted(() => ({ writes: vi.fn(async (..._args: unknown[]) => {}) }));
vi.mock("../hub", async (real) => ({ ...(await real<typeof import("../hub")>()), onHub: () => true }));
vi.mock("../environments/place", async (real) => ({
  ...(await real<typeof import("../environments/place")>()),
  placeOfClientNow: async () => ({ kind: "cell", cellId: "c", environments: { cell: "test", domain: "envs.example.com", ingress: "gateway", gateway: null } }),
}));
vi.mock("./writer", async (real) => ({ ...(await real<typeof import("./writer")>()), gatewayWritable: () => true, writeForClient: writes }));

import { renderGateway } from "../../../cell-agent/gateway.mts";
import { ordersDigest, ordersReported, ordersSent } from "../cells/gateway-applied";
import { GATEWAY_WAIT_MS } from "../cells/ask";
import { createAccount } from "../store/bound/accounts";
import { addCell } from "../store/bound/cells";
import { putDeliveryChain } from "../store/bound/chains";
import { createClient, updateClient } from "../store/bound/clients";
import { putDeliveryTarget } from "../store/bound/deliveries";
import { setPool } from "../store/bound/pools";
import { createProduct } from "../store/bound/products";
import { createTodo } from "../store/bound/todo-writes";
import { createSession } from "../store/bound/sessions";
import { refreshCopyTokens } from "./copy-driver";
import { readEnvironmentToken } from "./environment-driver";
import { COPY_TOKEN_TTL_S, environmentKey } from "./environment-token";
import { gatewayOrders } from "./orders";
import type { GatewayOrders } from "../cells/types";
import { endProofLease, forgetLapsedProofLeases, LAPSE_LEAD_S, leaseProofDriver, leaseRoute, proofStands } from "./proof-driver";
import { revokeGatewayTokens } from "./revocations";
import { REPLAY_JOB } from "./token";
import { proofCredentialKey, proofCredentialRemote, writtenCredentials } from "./written";

const n = () => Math.random().toString(36).slice(2, 8);
const helm = { kind: "helm", repo: "app", script: "deploy/hub/install.sh stg-hub", context: "c", credential: null, health: null };

afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

/**
 * The clocks a wait on the gateway reads (AFK-11440): `awaitGatewayRoute` reads `Date.now()` and looks
 * again 500 ms later by `setTimeout`, and `gateway-applied.ts` stamps what each poll sent and reported
 * with `Date.now()`, so a case steps them with `vi.advanceTimersByTimeAsync` rather than waiting them out.
 */
const fakeClock = () => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });

/** A millisecond on the faked clock, as a real one moves between the agent's last report and what the case asks next. */
const tick = () => vi.advanceTimersByTimeAsync(1);

/** Steps the faked clock `stepMs` at a time until `done()`, at most `mostMs` of it. */
async function stepUntil(done: () => boolean, stepMs: number, mostMs: number) {
  for (let ms = 0; !done() && ms < mostMs; ms += stepMs) await vi.advanceTimersByTimeAsync(stepMs);
}

/** afk's own product in a cell, with a staging step whose place names a URL, as Dev Squad's hub holds it. */
async function afkWithStaging() {
  const cell = await addCell(`cell-${n()}`, "Test cell");
  const client = await createClient(`Client ${n()}`);
  const account = await createAccount(`Acct ${n()}`, `/tokens/proof-${n()}.token`);
  await updateClient(client.id, { cellId: cell.id });
  await setPool({ kind: "client", id: client.id }, [{ accountId: account.id }]);
  const product = await createProduct(`afk-${n()}`, { clientId: client.id });
  vi.stubEnv("AFK_HISTORY_PLATFORM", product.slug);
  const host = `stg-${n()}.example.test`;
  await putDeliveryTarget(product.id, "stg-hub", { ...helm, place: { installation: "Staging", rung: "staging", group: "afk", url: `https://${host}/` } } as never);
  await putDeliveryTarget(product.id, "hub", { ...helm, place: { installation: "Live", rung: "production", group: "afk", url: "https://live.example.test/" } } as never);
  await putDeliveryChain(product.id, "hub", { artefact: "hub", steps: [{ target: "stg-hub", gates: [] }, { target: "hub", gates: [] }] }, "hub", "0".repeat(40));
  const ofProduct = async () => (await gatewayOrders(cell.id)).clients.find((c) => c.id === client.id)!.products.filter((p) => p.id === product.id);
  return { cell, client, product, host, ofProduct };
}

describe("a proof's read-only driver (AFK-6794)", () => {
  it("is put in for the session that leased it alone, on staging's host, GET and HEAD only, and lapses with its session's pod", async () => {
    const { cell, client, product, host, ofProduct } = await afkWithStaging();
    const reaching = async () => (await ofProduct()).filter((p) => p.entries.some((e) => e.host === host));
    expect(await reaching()).toEqual([]);

    const session = crypto.randomUUID();
    const now = Date.now();
    const lease = await leaseProofDriver(product, session, undefined, now);
    expect(lease).toEqual({ target: "stg-hub", kind: "reads", host, url: `https://${host}/`, expiresAt: new Date((Math.floor(now / 1000) + COPY_TOKEN_TTL_S - LAPSE_LEAD_S) * 1000).toISOString() });
    const key = proofCredentialKey(client.id, product.id, session, Math.floor(now / 1000));
    expect((await writtenCredentials())[key]).toMatchObject({ product: product.id, environmentHost: host, session, proof: "stg-hub", leasedAt: Math.floor(now / 1000) });
    const written = writes.mock.calls.at(-1)![1] as { key: string; data: { value: string } }[];
    expect(written[0].key).toBe(key);
    // A proof's kind, for staging's host, two hours.
    const read = readEnvironmentToken(written[0].data.value.replace(/^Bearer /, ""), environmentKey())!;
    expect(read).toMatchObject({ host, proof: true });
    expect(read.expires - read.issued).toBe(COPY_TOKEN_TTL_S);

    // That session's own variant alone reaches the host: no replay, product, check or other session's variant.
    const variants = await reaching();
    expect(variants.map((p) => [p.job ?? null, p.session ?? null])).toEqual([[null, session]]);
    expect(variants[0].entries.find((e) => e.host === host)).toEqual({
      host,
      mode: "inspect",
      rules: [{ methods: ["GET", "HEAD"] }],
      inject: [{ header: "authorization", credential: key }],
    });
    expect((await ofProduct()).find((p) => p.job === REPLAY_JOB)!.entries.some((e) => e.host === host)).toBe(false);
    expect((await gatewayOrders(cell.id)).credentials.some((c) => c.key === key)).toBe(true);

    // A pinned copy's sweep leaves the lease alone.
    await refreshCopyTokens();
    expect((await writtenCredentials())[key]).toBeDefined();

    // The session's pod leaves Running: its gateway tokens are revoked, and the lease with them.
    await revokeGatewayTokens(session, now + 1000);
    expect(await reaching()).toEqual([]);
    expect((await gatewayOrders(cell.id)).credentials.some((c) => c.key === key)).toBe(false);
    await forgetLapsedProofLeases(now + 1000);
    // Its slot written empty before the record goes (AFK-9290).
    expect(writes).toHaveBeenLastCalledWith(client.id, [{ path: proofCredentialRemote(client.id, product.id, session), key, data: { value: "" } }]);
    expect((await writtenCredentials())[key]).toBeUndefined();
  });

  it("lapses after two hours, and with its staging place", () => {
    const w = { proof: "stg-hub", session: "s1", leasedAt: 1_000_000, environmentHost: "stg.example.test" };
    const places = [{ target: "stg-hub", host: "stg.example.test" }];
    const at = (s: number) => s * 1000;
    // Five minutes short of its token's two hours (AFK-10400), so the gateway has stopped putting it in by its stated lapse.
    expect(LAPSE_LEAD_S).toBe(GATEWAY_WAIT_MS / 1000);
    expect(proofStands(w, places, {}, at(1_000_000 + COPY_TOKEN_TTL_S - LAPSE_LEAD_S - 1))).toBe(true);
    expect(proofStands(w, places, {}, at(1_000_000 + COPY_TOKEN_TTL_S - LAPSE_LEAD_S))).toBe(false);
    // A revocation before the lease is a session's earlier life: the lease, made since, stands.
    expect(proofStands(w, places, { s1: 999_999 }, at(1_000_001))).toBe(true);
    expect(proofStands(w, places, { s1: 1_000_000 }, at(1_000_001))).toBe(false);
    expect(proofStands(w, [], {}, at(1_000_001))).toBe(false);
    expect(proofStands(w, [{ target: "stg-hub", host: "moved.example.test" }], {}, at(1_000_001))).toBe(false);
    expect(proofStands({ ...w, proof: undefined }, places, {}, at(1_000_001))).toBe(false);
  });

  it("ends at once on asking, and is renewed by leasing again", async () => {
    const { client, product, host, ofProduct } = await afkWithStaging();
    const session = crypto.randomUUID();
    await leaseProofDriver(product, session);
    const before = writes.mock.calls.length;
    await leaseProofDriver(product, session, "stg-hub", Date.now() + 1000);
    // The lease it replaces is forgotten alone: its path is the new one's, so no empty write follows the new token's.
    const since = writes.mock.calls.slice(before).map(([, w]) => (w as { data: { value: string } }[])[0].data.value);
    expect(since).toHaveLength(1);
    expect(since[0]).toMatch(/^Bearer ./);
    expect((await ofProduct()).filter((p) => p.session === session && p.entries.some((e) => e.host === host))).toHaveLength(1);
    const [[key, w]] = Object.entries(await writtenCredentials()).filter(([, x]) => x.session === session && x.client === client.id);
    expect(await endProofLease(product, session)).toEqual({ ended: true });
    expect(writes).toHaveBeenLastCalledWith(client.id, [{ path: w.remoteKey, key, data: { value: "" } }]);
    expect(Object.values(await writtenCredentials()).some((w) => w.session === session && w.client === client.id)).toBe(false);
    expect((await ofProduct()).some((p) => p.entries.some((e) => e.host === host))).toBe(false);
    expect(await endProofLease(product, session)).toEqual({ ended: false });
  });

  it("is refused on any product but afk, and where afk has no staging place", async () => {
    const { product } = await afkWithStaging();
    await expect(leaseProofDriver(product, crypto.randomUUID(), "hub")).rejects.toThrow(/hub is none of .*'s staging places \(stg-hub\)/);
    vi.stubEnv("AFK_HISTORY_PLATFORM", "someone-else");
    await expect(leaseProofDriver(product, crypto.randomUUID())).rejects.toThrow(/is not afk/);
    const client = await createClient(`Client ${n()}`);
    const bare = await createProduct(`afk-${n()}`, { clientId: client.id });
    vi.stubEnv("AFK_HISTORY_PLATFORM", bare.slug);
    await expect(leaseProofDriver(bare, crypto.randomUUID())).rejects.toThrow(/has no staging place/);
  });
});

describe("a proof's steps (AFK-7224)", () => {
  it("are put in for the session that leased them alone, on staging's host, for any method, and lapse with its pod", async () => {
    const { cell, client, product, host, ofProduct } = await afkWithStaging();
    const session = crypto.randomUUID();
    const now = Date.now();
    const lease = await leaseProofDriver(product, session, undefined, now, true);
    expect(lease).toEqual({
      target: "stg-hub",
      kind: "steps",
      host,
      url: `https://${host}/`,
      expiresAt: new Date((Math.floor(now / 1000) + COPY_TOKEN_TTL_S - LAPSE_LEAD_S) * 1000).toISOString(),
      // No fixture writer App on this hub (AFK-9602): the steps alone.
      github: "No GitHub write: this hub has no fixture writer App, so the lease gives the steps alone.",
    });
    const key = proofCredentialKey(client.id, product.id, session, Math.floor(now / 1000));
    expect((await writtenCredentials())[key]).toMatchObject({ session, proof: "stg-hub", steps: true, leasedAt: Math.floor(now / 1000) });
    // A steps kind, for staging's host, two hours at most; the token is written for the cell, never handed back.
    const written = writes.mock.calls.at(-1)![1] as { key: string; data: { value: string } }[];
    const token = written[0].data.value.replace(/^Bearer /, "");
    const read = readEnvironmentToken(token, environmentKey())!;
    expect(read).toMatchObject({ host, proof: false, steps: true });
    expect(read.expires - read.issued).toBe(COPY_TOKEN_TTL_S);
    expect(JSON.stringify(lease)).not.toContain(token);

    const variants = (await ofProduct()).filter((p) => p.entries.some((e) => e.host === host));
    expect(variants.map((p) => [p.job ?? null, p.session ?? null])).toEqual([[null, session]]);
    expect(variants[0].entries.find((e) => e.host === host)).toEqual({ host, mode: "inspect", upgrades: ["websocket"], inject: [{ header: "authorization", credential: key }] });

    await revokeGatewayTokens(session, now + 1000);
    expect((await ofProduct()).some((p) => p.entries.some((e) => e.host === host))).toBe(false);
    expect((await gatewayOrders(cell.id)).credentials.some((c) => c.key === key)).toBe(false);
  });

  it("carry the leasing Do's ref, from the hub's own store, and none where the session has no row (AFK-9601)", async () => {
    const { product } = await afkWithStaging();
    const todo = await createTodo(product.id, "A proof on staging", { creator: "human" });
    const session = await createSession("todo", todo.id, "Do", "do");
    await leaseProofDriver(product, session.id, undefined, Date.now(), true);
    const tokenOf = () => (writes.mock.calls.at(-1)![1] as { data: { value: string } }[])[0].data.value.replace(/^Bearer /, "");
    expect(readEnvironmentToken(tokenOf(), environmentKey())).toMatchObject({ steps: true, session: todo.ref });
    // A proof's reads carry none.
    await leaseProofDriver(product, session.id, undefined, Date.now());
    expect(readEnvironmentToken(tokenOf(), environmentKey())?.session).toBeUndefined();
    // Nor do steps leased for a session the hub has no row of.
    await leaseProofDriver(product, crypto.randomUUID(), undefined, Date.now(), true);
    expect(readEnvironmentToken(tokenOf(), environmentKey())?.session).toBeUndefined();
  });

  it("replace the session's reads, and the reads replace them, one lease a session, each under a key of its own", async () => {
    const { client, product, host, ofProduct } = await afkWithStaging();
    const session = crypto.randomUUID();
    const now = Date.now();
    const at = (ms: number) => proofCredentialKey(client.id, product.id, session, Math.floor(ms / 1000));
    const mine = async () => Object.entries(await writtenCredentials()).filter(([, w]) => w.session === session && w.client === client.id);
    await leaseProofDriver(product, session, undefined, now);
    await leaseProofDriver(product, session, undefined, now + 1000, true);
    expect((await mine()).map(([k, w]) => [k, !!w.steps])).toEqual([[at(now + 1000), true]]);
    await leaseProofDriver(product, session, undefined, now + 2000);
    expect((await mine()).map(([k, w]) => [k, !!w.steps])).toEqual([[at(now + 2000), false]]);
    const entries = (await ofProduct()).filter((p) => p.session === session).flatMap((p) => p.entries.filter((e) => e.host === host));
    expect(entries).toEqual([{ host, mode: "inspect", rules: [{ methods: ["GET", "HEAD"] }], inject: [{ header: "authorization", credential: at(now + 2000) }] }]);
  });

  it("are refused on any product but afk", async () => {
    const { product } = await afkWithStaging();
    vi.stubEnv("AFK_HISTORY_PLATFORM", "someone-else");
    await expect(leaseProofDriver(product, crypto.randomUUID(), undefined, Date.now(), true)).rejects.toThrow(/is not afk/);
  });
});

describe("a lease answered once the gateway carries it (AFK-7658)", () => {
  /**
   * The cell's agent, as its hub hears it: each poll's orders sent, and what
   * every Ready replica serves of them, rendered from the credentials the
   * slowest replica holds, so a replica without the lease's file serves none of it.
   */
  function agentOf(cellId: string, host: string, holds: (key: string) => boolean) {
    return async () => {
      const { gatewayOrders: orders } = await import("./orders");
      const o = await orders(cellId);
      ordersSent(cellId, o);
      const { short } = renderGateway(o, new Set([host]), new Set(o.credentials.map((c) => c.key).filter(holds)));
      ordersReported(cellId, { applied: ordersDigest(o), served: { digest: ordersDigest(o), pending: short.filter((p) => p.credential) } });
    };
  }

  it("waits until every replica serves the new lease's token, so the first request after it is let through", async () => {
    fakeClock();
    const { cell, client, product, host } = await afkWithStaging();
    const session = crypto.randomUUID();
    const now = Date.now();
    const key = proofCredentialKey(client.id, product.id, session, Math.floor(now / 1000));
    // Every other credential held; the lease's own not yet, as on a replica whose Secret hasn't synced.
    let synced = false;
    const report = agentOf(cell.id, host, (k) => synced || k !== key);
    await report();
    await tick();
    let answered = false;
    const leased = leaseProofDriver(product, session, undefined, now, false, 20_000).then((l) => ((answered = true), l));
    for (let i = 0; i < 6; i++) {
      await vi.advanceTimersByTimeAsync(300);
      await report();
    }
    // The orders carry the lease, but a replica without its token is waited on.
    expect(answered).toBe(false);
    synced = true;
    await report();
    await stepUntil(() => answered, 100, 1_000);
    const lease = await leased;
    expect(lease.waitingOn).toBeUndefined();
    expect(lease.kind).toBe("reads");
  });

  it("says what the gateway still waits on where it gives up", async () => {
    fakeClock();
    const { cell, client, product, host } = await afkWithStaging();
    const session = crypto.randomUUID();
    const now = Date.now();
    const key = proofCredentialKey(client.id, product.id, session, Math.floor(now / 1000));
    const report = agentOf(cell.id, host, (k) => k !== key);
    await report();
    await tick();
    let answered = false;
    const leased = leaseProofDriver(product, session, undefined, now, true, 1_500).then((l) => ((answered = true), l));
    const timer = setInterval(() => void report(), 200);
    await stepUntil(() => answered, 100, 3_000);
    const lease = await leased.finally(() => clearInterval(timer));
    expect(lease.waitingOn).toContain(`credential ${key}`);
  });

  it("is the session's own variant of the product, as the gateway keys it", async () => {
    const { cell, product, host } = await afkWithStaging();
    const session = crypto.randomUUID();
    await leaseProofDriver(product, session, undefined, Date.now(), false, 0);
    const { gatewayOrders: orders } = await import("./orders");
    const { short } = renderGateway(await orders(cell.id), new Set([host]), new Set());
    const need = leaseRoute(product, session);
    expect(short.some((p) => p.credential && p.product === need.product && p.job === need.job)).toBe(true);
  });
});

describe("a lease's end answered once the gateway stops putting it in (AFK-10400)", () => {
  /**
   * The cell's agent, as its hub hears it, with a replica whose kubelet is
   * slow to sync its volumes: each poll sends the orders as they stand, but
   * every Ready replica serves the orders it last caught up on, until it
   * catches up again.
   */
  function laggingAgentOf(cellId: string, host: string) {
    let serving: GatewayOrders | null = null;
    const report = async (catchUp: boolean) => {
      const o = await gatewayOrders(cellId);
      ordersSent(cellId, o);
      if (catchUp || !serving) serving = o;
      const { short } = renderGateway(serving, new Set([host]), new Set(serving.credentials.map((c) => c.key)));
      ordersReported(cellId, { applied: ordersDigest(o), served: { digest: ordersDigest(serving), pending: short.filter((p) => p.credential) } });
    };
    return { poll: () => report(false), catchUp: () => report(true), serving: () => serving! };
  }

  /** Whether a gateway serving `orders` puts the lease's tokens in for the session: any entry of its variant that injects. */
  const injects = (orders: GatewayOrders, productId: string, session: string) =>
    orders.clients.flatMap((c) => c.products).some((p) => p.id === productId && p.session === session && p.entries.some((e) => (e.inject ?? []).length > 0));

  it("waits, after the end, until every replica serves orders that no longer put the lease's tokens in", async () => {
    fakeClock();
    const { cell, product, host } = await afkWithStaging();
    const session = crypto.randomUUID();
    await leaseProofDriver(product, session, undefined, Date.now(), true, 0);
    const agent = laggingAgentOf(cell.id, host);
    await agent.catchUp();
    expect(injects(agent.serving(), product.id, session)).toBe(true);

    await tick();
    let answered = false;
    const ended = endProofLease(product, session, 20_000).then((e) => ((answered = true), e));
    for (let i = 0; i < 6; i++) {
      await vi.advanceTimersByTimeAsync(300);
      await agent.poll();
    }
    // The orders name the lease no more, but a replica still on the older ones puts its tokens in, so the end waits.
    expect(injects(await gatewayOrders(cell.id), product.id, session)).toBe(false);
    expect(injects(agent.serving(), product.id, session)).toBe(true);
    expect(answered).toBe(false);
    await agent.catchUp();
    expect(injects(agent.serving(), product.id, session)).toBe(false);
    await stepUntil(() => answered, 100, 1_000);
    expect(await ended).toEqual({ ended: true });
  });

  it("says what the gateway still waits on where it gives up after the wait", async () => {
    fakeClock();
    const { cell, product, host } = await afkWithStaging();
    const session = crypto.randomUUID();
    await leaseProofDriver(product, session, undefined, Date.now(), true, 0);
    const agent = laggingAgentOf(cell.id, host);
    await agent.catchUp();
    await tick();
    const timer = setInterval(() => void agent.poll(), 200);
    let answered = false;
    const ending = endProofLease(product, session, 1_500).then((e) => ((answered = true), e));
    await stepUntil(() => answered, 100, 3_000);
    const ended = await ending.finally(() => clearInterval(timer));
    expect(ended).toEqual({ ended: true, waitingOn: ["every gateway replica serving orders sent since the lease ended"] });
  });

  it("lapses at the expiresAt it answered, the lead short of its token's own two hours", async () => {
    const { product, host } = await afkWithStaging();
    const session = crypto.randomUUID();
    const now = Date.now();
    const lease = await leaseProofDriver(product, session, undefined, now, false, 0);
    const lapse = Date.parse(lease.expiresAt);
    const token = (writes.mock.calls.at(-1)![1] as { data: { value: string } }[])[0].data.value.replace(/^Bearer /, "");
    expect(readEnvironmentToken(token, environmentKey())!.expires * 1000).toBe(lapse + LAPSE_LEAD_S * 1000);
    const [w] = Object.values(await writtenCredentials()).filter((x) => x.session === session);
    const staging = [{ target: "stg-hub", host }];
    expect(proofStands(w, staging, {}, lapse - 1000)).toBe(true);
    expect(proofStands(w, staging, {}, lapse)).toBe(false);
  });

  it("waits on nothing where there was no lease to end", async () => {
    const { cell, product, host } = await afkWithStaging();
    const agent = laggingAgentOf(cell.id, host);
    await agent.catchUp();
    expect(await endProofLease(product, crypto.randomUUID(), 20_000)).toEqual({ ended: false });
  });

  it("waits the same way where a read lease replaces the steps, until no replica takes the steps' writes", async () => {
    fakeClock();
    const { cell, product, host } = await afkWithStaging();
    const session = crypto.randomUUID();
    await leaseProofDriver(product, session, undefined, Date.now(), true, 0);
    const agent = laggingAgentOf(cell.id, host);
    await agent.catchUp();
    const stepsFor = (orders: GatewayOrders) =>
      orders.clients.flatMap((c) => c.products).some((p) => p.id === product.id && p.session === session && p.entries.some((e) => e.host === host && !e.rules));

    await tick();
    let answered = false;
    const leased = leaseProofDriver(product, session, undefined, Date.now() + 1000, false, 20_000).then((l) => ((answered = true), l));
    for (let i = 0; i < 6; i++) {
      await vi.advanceTimersByTimeAsync(300);
      await agent.poll();
    }
    expect(stepsFor(agent.serving())).toBe(true);
    expect(answered).toBe(false);
    await agent.catchUp();
    expect(stepsFor(agent.serving())).toBe(false);
    await stepUntil(() => answered, 100, 1_000);
    const lease = await leased;
    expect(lease.kind).toBe("reads");
    expect(lease.waitingOn).toBeUndefined();
  });
});
