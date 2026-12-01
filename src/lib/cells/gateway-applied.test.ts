import { afterEach, describe, expect, it } from "vitest";
import { awaitGatewayRoute } from "./ask";
import {
  BEHIND_MS,
  forgetGatewayApplied,
  gatewayBehind,
  gatewayCarries,
  gatewayUnsynced,
  gatewayBehindGroupKey,
  gatewayBehindReadings,
  ordersDigest,
  ordersReported,
  ordersSent,
  UNSYNCED_QUIET_MS,
} from "./gateway-applied";
import type { Cell, GatewayOrders } from "./types";

const T0 = Date.parse("2026-10-24T08:00:00.000Z");
const MIN = 60_000;

const orders = (n: number) => ({ publicKey: "k", revoked: { [`s${n}`]: n } }) as unknown as GatewayOrders;

const cell = (id: string, lastSeenAt: number | null = T0): Cell => ({
  id,
  name: `Cell ${id}`,
  provider: null,
  cluster: null,
  poolType: null,
  sessionBudget: 1,
  chartVersion: null,
  agentVersion: null,
  architectures: [],
  environments: null,
  registryDisk: null,
  kind: "hosted",
  pause: null,
  joinedAt: new Date(T0 - 60 * MIN).toISOString(),
  lastSeenAt: lastSeenAt === null ? null : new Date(lastSeenAt).toISOString(),
  forgottenAt: null,
});

/** The readings at `now`, every cell a gateway cell and seen at `now`, as the poll reads them. */
const read = (ids: string[], now: number, known = new Set<string>()) =>
  gatewayBehindReadings(ids.map((id) => cell(id, now)), () => true, known, now);

afterEach(() => forgetGatewayApplied());

describe("a cell's gateway as an alert source (AFK-2259)", () => {
  it("turns bad once a failed apply has held it behind for 3 minutes, with the error, and good once it catches up", () => {
    ordersSent("a", orders(1), T0 - 10 * MIN);
    ordersReported("a", { applied: ordersDigest(orders(1)) }, T0 - 10 * MIN);
    expect(read(["a"], T0)).toEqual([expect.objectContaining({ groupKey: gatewayBehindGroupKey("a"), bad: false, label: "Cell a's gateway has applied its orders" })]);

    // New orders, and the agent can't apply them.
    ordersSent("a", orders(2), T0);
    ordersReported("a", { applied: ordersDigest(orders(1)), error: "config not written: 1203012 bytes" }, T0 + MIN);
    expect(read(["a"], T0 + 2 * MIN)).toEqual([expect.objectContaining({ bad: false, label: "Cell a's gateway is applying its orders" })]);

    const [behind] = read(["a"], T0 + BEHIND_MS + MIN);
    expect(behind).toMatchObject({
      bad: true,
      label: "Cell a's gateway behind its orders since 08:00 UTC",
      details: { since: new Date(T0).toISOString(), behindMinutes: 4, error: "config not written: 1203012 bytes" },
    });
    expect(behind.details!.runbook).toMatch(/`gateway:` lines/);
    expect(behind.details!.runbook).toMatch(/kill switch/);

    ordersReported("a", { applied: ordersDigest(orders(2)) }, T0 + 5 * MIN);
    expect(read(["a"], T0 + 5 * MIN)).toEqual([expect.objectContaining({ bad: false, label: "Cell a's gateway has applied its orders" })]);
  });

  it("reads a current gateway whose agent keeps reporting an error as credentials not syncing, bad from 3 minutes, and good once an apply passes (AFK-5918)", () => {
    ordersSent("a", orders(1), T0 - 10 * MIN);
    const refused = "credentials not synced: Internal error occurred: failed calling webhook";
    // Current, with the error from T0: good, and nothing on the card, for under 3 minutes.
    ordersReported("a", { applied: ordersDigest(orders(1)), error: refused }, T0);
    ordersReported("a", { applied: ordersDigest(orders(1)), error: refused }, T0 + 2 * MIN);
    expect(read(["a"], T0 + 2 * MIN)).toEqual([expect.objectContaining({ bad: false, label: "Cell a's gateway has applied its orders" })]);
    expect(gatewayUnsynced("a", T0 + 2 * MIN)).toBeNull();

    // Still reported at the next poll, 3 minutes after the first: bad, worded as its credentials, timed from the first report.
    ordersReported("a", { applied: ordersDigest(orders(1)), error: refused }, T0 + BEHIND_MS);
    const [unsynced] = read(["a"], T0 + BEHIND_MS);
    expect(unsynced).toMatchObject({
      groupKey: gatewayBehindGroupKey("a"),
      bad: true,
      label: "Cell a's gateway credentials not syncing since 08:00 UTC",
      details: { since: new Date(T0).toISOString(), unsyncedMinutes: 3, error: refused },
    });
    expect(unsynced.details!.runbook).toMatch(/ExternalSecret afk-gateway-credentials/);
    expect(unsynced.details!.runbook).toMatch(/webhook/);
    expect(unsynced.details!.runbook).not.toMatch(/keeps the last config it applied/);
    expect(gatewayUnsynced("a", T0 + BEHIND_MS)).toEqual({ since: new Date(T0).toISOString(), error: refused });
    // Never read as behind its orders: it stands on them.
    expect(gatewayBehind("a", T0 + BEHIND_MS)).toBeNull();

    // An apply passes: good at once, and the next error times afresh.
    ordersReported("a", { applied: ordersDigest(orders(1)) }, T0 + 5 * MIN);
    expect(read(["a"], T0 + 5 * MIN)).toEqual([expect.objectContaining({ bad: false, label: "Cell a's gateway has applied its orders" })]);
    expect(gatewayUnsynced("a", T0 + 5 * MIN)).toBeNull();
    ordersReported("a", { applied: ordersDigest(orders(1)), error: refused }, T0 + 6 * MIN);
    expect(read(["a"], T0 + 8 * MIN)).toEqual([expect.objectContaining({ bad: false })]);
    expect(gatewayUnsynced("a", T0 + 6 * MIN + BEHIND_MS)).toEqual({ since: new Date(T0 + 6 * MIN).toISOString(), error: refused });
  });

  it("reads a refusal with no credential short as good until it has lasted 30 minutes, then bad (AFK-8614)", () => {
    ordersSent("a", orders(1), T0 - 10 * MIN);
    const refused = "credentials not synced: apply externalsecrets/afk-gateway-credentials: 500 EOF";
    const report = (at: number) => ordersReported("a", { applied: ordersDigest(orders(1)), error: refused, credentialsShort: 0 }, at);
    for (let t = T0; t <= T0 + 29 * MIN; t += MIN) report(t);
    expect(UNSYNCED_QUIET_MS).toBe(30 * MIN);
    // At 3 and 29 minutes nothing waits on the refusal, so it wakes nobody.
    expect(read(["a"], T0 + 3 * MIN)).toEqual([expect.objectContaining({ bad: false, label: "Cell a's gateway has applied its orders" })]);
    expect(read(["a"], T0 + 29 * MIN)).toEqual([expect.objectContaining({ bad: false, label: "Cell a's gateway has applied its orders" })]);
    // The Cells card's chip keeps its 3 minutes: a chip wakes nobody.
    expect(gatewayUnsynced("a", T0 + 3 * MIN)).toEqual({ since: new Date(T0).toISOString(), error: refused });
    report(T0 + 30 * MIN);
    const [unsynced] = read(["a"], T0 + 30 * MIN);
    expect(unsynced).toMatchObject({
      bad: true,
      label: "Cell a's gateway credentials not syncing since 08:00 UTC",
      details: { since: new Date(T0).toISOString(), unsyncedMinutes: 30, thresholdMinutes: 30, credentialsWaiting: 0, error: refused },
    });
    // A clean report reads good at once.
    ordersReported("a", { applied: ordersDigest(orders(1)) }, T0 + 31 * MIN);
    expect(read(["a"], T0 + 31 * MIN)).toEqual([expect.objectContaining({ bad: false, label: "Cell a's gateway has applied its orders" })]);
  });

  it("reads a refusal with a credential short as bad at 3 minutes, saying how many wait, and a short one mid-refusal at once (AFK-8614)", () => {
    ordersSent("a", orders(1), T0 - 10 * MIN);
    const refused = "credentials not synced: apply externalsecrets/afk-gateway-credentials: 500 EOF";
    ordersReported("a", { applied: ordersDigest(orders(1)), error: refused, credentialsShort: 2 }, T0);
    expect(read(["a"], T0 + 2 * MIN)).toEqual([expect.objectContaining({ bad: false })]);
    ordersReported("a", { applied: ordersDigest(orders(1)), error: refused, credentialsShort: 2 }, T0 + 3 * MIN);
    expect(read(["a"], T0 + 3 * MIN)).toEqual([
      expect.objectContaining({ bad: true, details: expect.objectContaining({ unsyncedMinutes: 3, thresholdMinutes: 3, credentialsWaiting: 2 }) }),
    ]);

    // Nothing short at first, then a credential new to the gateway ten minutes in: bad at once, timed from the refusal's start.
    forgetGatewayApplied();
    ordersSent("a", orders(1), T0 - 10 * MIN);
    ordersReported("a", { applied: ordersDigest(orders(1)), error: refused, credentialsShort: 0 }, T0);
    ordersReported("a", { applied: ordersDigest(orders(1)), error: refused, credentialsShort: 0 }, T0 + 9 * MIN);
    expect(read(["a"], T0 + 9 * MIN)).toEqual([expect.objectContaining({ bad: false })]);
    ordersReported("a", { applied: ordersDigest(orders(1)), error: refused, credentialsShort: 1 }, T0 + 10 * MIN);
    expect(read(["a"], T0 + 10 * MIN)).toEqual([expect.objectContaining({ bad: true, details: expect.objectContaining({ unsyncedMinutes: 10, credentialsWaiting: 1 }) })]);
  });

  it("reads an error with no count, from an agent before AFK-8614 or beside any other error, as bad at 3 minutes as before", () => {
    ordersSent("a", orders(1), T0 - 10 * MIN);
    const other = "revocations not written: 1203012 bytes";
    ordersReported("a", { applied: ordersDigest(orders(1)), error: other }, T0);
    ordersReported("a", { applied: ordersDigest(orders(1)), error: other }, T0 + 3 * MIN);
    const [bad] = read(["a"], T0 + 3 * MIN);
    expect(bad).toMatchObject({ bad: true, details: { thresholdMinutes: 3, error: other } });
    expect(bad.details).not.toHaveProperty("credentialsWaiting");
    // A count reported with no error is no refusal, and kept as none.
    ordersReported("a", { applied: ordersDigest(orders(1)), credentialsShort: 0 }, T0 + 4 * MIN);
    ordersReported("a", { applied: ordersDigest(orders(1)), error: other }, T0 + 5 * MIN);
    ordersReported("a", { applied: ordersDigest(orders(1)), error: other }, T0 + 8 * MIN);
    expect(read(["a"], T0 + 8 * MIN)).toEqual([expect.objectContaining({ bad: true })]);
  });

  it("reads what every replica serves where its agent says so: bad once a replica hasn't loaded what was written for 3 minutes (AFK-3229)", () => {
    const pending: never[] = [];
    ordersSent("a", orders(1), T0 - 10 * MIN);
    ordersReported("a", { applied: ordersDigest(orders(1)), served: { digest: ordersDigest(orders(1)), pending } }, T0 - 10 * MIN);
    // New orders, written by the agent with no error, and a replica still on the old ones.
    ordersSent("a", orders(2), T0);
    ordersReported("a", { applied: ordersDigest(orders(2)), served: { digest: ordersDigest(orders(1)), pending } }, T0 + MIN);
    expect(read(["a"], T0 + 2 * MIN)).toEqual([expect.objectContaining({ bad: false, label: "Cell a's gateway is applying its orders" })]);
    expect(read(["a"], T0 + BEHIND_MS + MIN)).toEqual([expect.objectContaining({ bad: true, label: "Cell a's gateway behind its orders since 08:00 UTC" })]);
    expect(gatewayBehind("a", T0 + BEHIND_MS)).toEqual({ since: new Date(T0).toISOString(), error: null , rejected: [] });

    // Every replica loads them.
    ordersReported("a", { applied: ordersDigest(orders(2)), served: { digest: ordersDigest(orders(2)), pending } }, T0 + 4 * MIN);
    expect(read(["a"], T0 + 5 * MIN)).toEqual([expect.objectContaining({ bad: false, label: "Cell a's gateway has applied its orders" })]);
  });

  it("reads a gateway that serves its newest orders, where Envoy rejected a listener of them, as behind from the first report of it, naming the listener (AFK-10349)", () => {
    const pending: never[] = [];
    const served = { digest: ordersDigest(orders(1)), pending };
    const rejected = [{ replica: "afk-gateway-a", listener: "read-api.github.com", reason: "a regex's RE2 program size of 611 > max program size of 100" }];
    ordersSent("a", orders(1), T0 - 10 * MIN);
    ordersReported("a", { applied: ordersDigest(orders(1)), served, rejected: [] }, T0 - 10 * MIN);
    expect(read(["a"], T0)).toEqual([expect.objectContaining({ bad: false, label: "Cell a's gateway has applied its orders" })]);
    // Every replica answers the newest generation, and one says Envoy rejected a listener of it.
    ordersReported("a", { applied: ordersDigest(orders(1)), served, rejected }, T0);
    ordersReported("a", { applied: ordersDigest(orders(1)), served, rejected }, T0 + MIN);
    expect(gatewayBehind("a", T0 + BEHIND_MS - 1)).toBeNull();
    expect(gatewayBehind("a", T0 + BEHIND_MS)).toEqual({ since: new Date(T0).toISOString(), error: null, rejected });
    expect(read(["a"], T0 + BEHIND_MS)).toEqual([
      expect.objectContaining({
        bad: true,
        label: "Cell a's gateway behind its orders since 08:00 UTC",
        details: expect.objectContaining({ rejected: ["replica afk-gateway-a rejected listener read-api.github.com: a regex's RE2 program size of 611 > max program size of 100"] }),
      }),
    ]);
    // Nor does a session's start wait on it: what every replica serves still carries the route.
    expect(gatewayCarries("a", { client: "c", product: "p", job: "do", account: null }, T0 - 10 * MIN)).toEqual({ carried: true });
    // Orders that drop or mend the listener clear it.
    ordersReported("a", { applied: ordersDigest(orders(1)), served, rejected: [] }, T0 + 5 * MIN);
    expect(gatewayBehind("a", T0 + 10 * MIN)).toBeNull();
    expect(read(["a"], T0 + 10 * MIN)).toEqual([expect.objectContaining({ bad: false })]);
  });

  it("times an agent that can't say what every replica serves from the first of those reports", () => {
    ordersSent("a", orders(1), T0 - 10 * MIN);
    ordersReported("a", { applied: ordersDigest(orders(1)), served: null }, T0);
    ordersReported("a", { applied: ordersDigest(orders(1)), served: null }, T0 + MIN);
    expect(gatewayBehind("a", T0 + BEHIND_MS - 1)).toBeNull();
    expect(gatewayBehind("a", T0 + BEHIND_MS)).toEqual({ since: new Date(T0).toISOString(), error: null , rejected: [] });
  });

  it("reads an agent too old to say what it applied as unknown, never bad", () => {
    ordersSent("old", orders(1), T0 - 60 * MIN);
    ordersReported("old", {}, T0 - 60 * MIN);
    ordersSent("old", orders(2), T0 - 30 * MIN);
    ordersReported("old", {}, T0);
    expect(read(["old"], T0)).toEqual([]);
    expect(gatewayBehind("old", T0)).toBeNull();
    // Nor one this process hasn't heard from since it started.
    expect(read(["unheard"], T0)).toEqual([]);
  });

  it("times an agent that has applied nothing from its first report of it, not from orders built before", () => {
    ordersSent("fresh", orders(1), T0 - 60 * MIN);
    ordersReported("fresh", { applied: null, error: "credential unreadable" }, T0);
    ordersReported("fresh", { applied: null, error: "credential unreadable" }, T0 + MIN);
    expect(read(["fresh"], T0 + 2 * MIN)).toEqual([expect.objectContaining({ bad: false })]);
    expect(gatewayBehind("fresh", T0 + 2 * MIN)).toBeNull();
    expect(read(["fresh"], T0 + BEHIND_MS)).toEqual([
      expect.objectContaining({ bad: true, label: "Cell fresh's gateway behind its orders since 08:00 UTC", details: expect.objectContaining({ error: "credential unreadable" }) }),
    ]);
    // The Cells card says the same.
    expect(gatewayBehind("fresh", T0 + BEHIND_MS)).toEqual({ since: new Date(T0).toISOString(), error: "credential unreadable" , rejected: [] });
    // A null after an apply starts its own count.
    ordersReported("fresh", { applied: ordersDigest(orders(1)) }, T0 + 4 * MIN);
    ordersReported("fresh", { applied: null }, T0 + 10 * MIN);
    expect(gatewayBehind("fresh", T0 + 11 * MIN)).toBeNull();
  });

  it("reads a gateway cell whose agent has gone quiet as bad, whatever its version, and keeps a group it already has", () => {
    ordersSent("quiet", orders(1), T0 - 60 * MIN);
    ordersReported("quiet", {}, T0 - 60 * MIN);
    const now = T0 + BEHIND_MS;
    const quiet = gatewayBehindReadings([cell("quiet", T0)], () => true, new Set(), now);
    expect(quiet).toEqual([
      expect.objectContaining({ groupKey: gatewayBehindGroupKey("quiet"), bad: true, label: "Cell quiet's agent last seen at 08:00 UTC", details: expect.objectContaining({ quietMinutes: 3 }) }),
    ]);
    expect(quiet[0].details!.runbook).toMatch(/pod's status and events/);
    // A hub's restart forgets it ran a gateway; the group it has says so.
    forgetGatewayApplied();
    expect(gatewayBehindReadings([cell("quiet", T0)], () => false, new Set(), now)).toEqual([]);
    expect(gatewayBehindReadings([cell("quiet", T0)], () => false, new Set([gatewayBehindGroupKey("quiet")]), now)).toEqual([expect.objectContaining({ bad: true })]);
    // A cell that never ran a gateway has no group.
    expect(gatewayBehindReadings([cell("plain", T0)], () => false, new Set(), now)).toEqual([]);
  });
});

describe("whether a cell's gateway carries a session's route (AFK-2972)", () => {
  afterEach(() => forgetGatewayApplied());

  const DIGEST = /^[0-9a-f]{64}$/;
  const need = { client: "c1", product: "p1", job: "do", account: "acct-2" };
  const withVariants = (n: number) =>
    ({ publicKey: "k", revoked: { [`s${n}`]: n }, clients: [{ id: "c1", products: [{ id: "p1", open: false, entries: [] }, { id: "p1", job: "research", open: true, entries: [] }] }] }) as unknown as GatewayOrders;
  const serve = (o: GatewayOrders, pending: object[] = [], at = T0) =>
    ordersReported("c", { applied: ordersDigest(o), served: { digest: ordersDigest(o), pending } }, at);

  it("waits on nothing where its agent doesn't say what it serves", () => {
    ordersSent("c", orders(1), T0);
    ordersReported("c", { applied: ordersDigest(orders(1)) }, T0);
    expect(gatewayCarries("c", need, T0)).toBeNull();
    expect(gatewayCarries("unknown", need, T0)).toBeNull();
  });

  it("carries it once every replica serves orders sent since the session started, however long ago they were first built", () => {
    expect(DIGEST.test(ordersDigest(orders(1)))).toBe(true);
    ordersSent("c", orders(1), T0);
    const since = T0 + 30 * MIN;
    ordersReported("c", { applied: ordersDigest(orders(1)), served: null }, since);
    expect(gatewayCarries("c", need, since)).toMatchObject({ carried: false });
    serve(orders(1), [], since);
    // Served, but sent only before the dispatch.
    expect(gatewayCarries("c", need, since)).toMatchObject({ carried: false });
    // The poll after it sends the same orders: nothing changed, so nothing to wait for.
    ordersSent("c", orders(1), since + 1_000);
    expect(gatewayCarries("c", need, since)).toEqual({ carried: true });
    // New orders it doesn't serve yet don't take back what it serves.
    ordersSent("c", orders(2), since + 2_000);
    expect(gatewayCarries("c", need, since)).toEqual({ carried: true });
    expect(gatewayCarries("c", need, since + 2_000)).toMatchObject({ carried: false });
  });

  it("never counts orders whose build began before the dispatch as sent since it, whenever the poll sent them", () => {
    const since = T0 + 30 * MIN;
    // A poll began building before the dispatch wrote its credentials, and sent them after.
    ordersSent("c", orders(1), since - 2_000);
    serve(orders(1), [], since + 1_000);
    expect(gatewayCarries("c", need, since)).toMatchObject({ carried: false });
    // The next poll's build began after it.
    ordersSent("c", orders(1), since + 2_000);
    expect(gatewayCarries("c", need, since)).toEqual({ carried: true });
  });

  it("waits only on what is pending on the session's own route", () => {
    const o = withVariants(1);
    ordersSent("c", o, T0);
    const holds = (p: object) => {
      serve(o, [p]);
      return gatewayCarries("c", need, T0)!.carried === false;
    };
    expect(holds({ host: "api.example.com" })).toBe(true);
    expect(holds({ host: "bedrock-runtime.eu-west-2.amazonaws.com", product: "p1", job: "" })).toBe(true);
    expect(holds({ credential: "c1-p1-kubeconfig", product: "p1", job: "do" })).toBe(true);
    expect(holds({ credential: "c1-claude-acct-2", client: "c1", account: "acct-2" })).toBe(true);
    // Another product's, another job's variant, another account's slot, another client's: not this session's.
    expect(holds({ host: "api.example.com", product: "p2", job: "" })).toBe(false);
    expect(holds({ host: "api.example.com", product: "p1", job: "research" })).toBe(false);
    expect(holds({ credential: "c1-claude-acct-1", client: "c1", account: "acct-1" })).toBe(false);
    expect(holds({ credential: "c1-claude", client: "c1", account: null })).toBe(false);
    expect(holds({ credential: "c2-claude-acct-2", client: "c2", account: "acct-2" })).toBe(false);
    // A research session meets its own variant, never its product's.
    serve(o, [{ host: "api.example.com", product: "p1", job: "" }]);
    expect(gatewayCarries("c", { ...need, job: "research" }, T0)).toEqual({ carried: true });
    serve(o, [{ host: "api.example.com", product: "p1", job: "" }, { credential: "c1-claude-acct-2", client: "c1", account: "acct-2" }]);
    expect(gatewayCarries("c", need, T0)).toEqual({ carried: false, waitingOn: ["api.example.com's certificate", "credential c1-claude-acct-2"] });
  });

  it("starts a session at once where nothing is waited on, once its route is carried, and at the cap whatever it still waits on", async () => {
    const lines: string[] = [];
    const note = (l: string) => void lines.push(l);
    expect(await awaitGatewayRoute("unknown", "Fixture", need, Date.now(), note, 1_000)).toBeLessThan(100);
    const o = orders(3);
    ordersSent("c", o, Date.now());
    ordersReported("c", { applied: null, served: null });
    const since = Date.now();
    setTimeout(() => {
      ordersSent("c", o);
      serve(o, [], Date.now());
    }, 200);
    expect(await awaitGatewayRoute("c", "Fixture", need, since, note, 10_000)).toBeLessThan(5_000);
    expect(lines).toEqual([]);
    serve(o, [{ host: "api.example.com" }], Date.now());
    const warn = console.warn;
    console.warn = () => {};
    try {
      expect(await awaitGatewayRoute("c", "Fixture", need, since, note, 1_000)).toBeGreaterThanOrEqual(1_000);
    } finally {
      console.warn = warn;
    }
    expect(lines).toEqual(["Fixture's gateway still waited on api.example.com's certificate after 1 s, so this starts anyway"]);
  });
});
