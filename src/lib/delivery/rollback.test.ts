import { describe, expect, it } from "vitest";
import { meetsDeliveryQuery, type ChangeItem, type Delivery } from "../domain/declared-tools";
import type { DeliveryChain, RouteReading } from "../domain/delivery-chains";
import type { Product } from "../domain/products";
import type { DeliveryTarget } from "../domain/releases";
import { parseOpsSchedule, type OpsSchedule } from "../ops-schedule";
import { BUCKETS, bucketOf } from "../route-timings";
import { chainProblem, type NewestDelivered } from "./chain";
import { afkRollbackRefusal, deliveryDangers, ranJustBefore, rollbackFactsOf, storeLines } from "./gate";
import { AFK_ROLLBACK, rollBackBreaches, type RollbackWorld } from "./rollback";
import { targetsBreachesRead, watchedEvidence, type TargetsBreach, type TargetsGateWorld, type WatchedInput } from "./targets-gate";

/**
 * Production watched after a delivery, and rolled back by afk itself on a
 * breach (AFK-5511, part 6 of AFK-5244's plan): each of the ops manager's
 * terms and the Security lead's (AFK-5496), held here; the gate's own rows
 * for afk's rollback are in `gate.test.ts`'s turn phase.
 */

const HOUR = 3_600_000;
const product = { id: "p", slug: "fixture", name: "Fixture", repos: [] } as unknown as Product;

function schedule(block: string): OpsSchedule {
  const parsed = parseOpsSchedule(`\`\`\`ops-schedule\n${block}\n\`\`\`\n`)!;
  expect(parsed.errors).toEqual([]);
  return parsed.schedule;
}

const item = (what: string, adapter: ChangeItem["adapter"] = "workload", over: Partial<ChangeItem> = {}): ChangeItem => ({ adapter, what, where: "afk", from: "running", to: "changed", ...over });

function delivery(id: string, version: string, over: Partial<Delivery> = {}): Delivery {
  return {
    id,
    productId: "p",
    target: "prd",
    version,
    state: "delivered",
    changes: [],
    changeText: "",
    pins: {},
    sessionId: "s-ops",
    job: "ops_manager",
    what: null,
    judgement: null,
    output: null,
    evidence: [],
    createdAt: "2026-11-08T10:00:00.000Z",
    confirmedAt: null,
    acceptedAt: null,
    acceptedBy: null,
    madeOnItem: null,
    heldAt: null,
    confirmedBy: null,
    finishedAt: "2026-11-08T10:05:00.000Z",
    ...over,
  };
}

const BREACH: TargetsBreach = { id: "d2", target: "prd", label: "targets: prd crossed the register's targets in the watch after v2xxxxx: 1 route over Q1 1 s; roll back first", detail: ["GET /: p95 4,000 ms over 40 requests, over Q1's 1 s"] };

/** A store of deliveries newest first, and every write afk's rollback makes, scripted. */
function scripted(history: Delivery[], evaluated: Partial<Delivery> = {}) {
  const deliveries = [...history];
  const calls: string[] = [];
  const incidents: { title: string; body: string; line: string }[] = [];
  const world: RollbackWorld = {
    getDelivery: async (id) => deliveries.find((d) => d.id === id) ?? null,
    listDeliveries: async (_p, q) => deliveries.filter((d) => meetsDeliveryQuery(d, q)).slice(0, q.limit ?? undefined),
    getDeliveryTarget: async () => ({ name: "prd" }) as DeliveryTarget,
    evaluate: async (_p, target, version, who) => {
      calls.push(`evaluate ${target} ${version} as ${who.job}`);
      const d = delivery("d3", version, { state: "evaluated", job: who.job, sessionId: null, createdAt: "2026-11-08T11:00:00.000Z", finishedAt: null, changeText: "[workload] Deployment/afk-hub", ...evaluated });
      deliveries.unshift(d);
      return d;
    },
    confirm: async (_p, id, carried, who) => {
      calls.push(`confirm ${id} as ${who.job}: ${carried.what}`);
      const d = deliveries.find((x) => x.id === id)!;
      Object.assign(d, { state: "running", what: carried.what });
      return { state: "running", delivery: d };
    },
    recordRefusal: async (_p, target, version, what, why) => {
      calls.push(`refuse ${target} ${version}`);
      const d = delivery("dr", version, { state: "refused", job: "afk", sessionId: null, what, judgement: why, createdAt: "2026-11-08T11:00:00.000Z" });
      deliveries.unshift(d);
      return d;
    },
    refuseEvaluation: async (id, what, why) => {
      calls.push(`refuse ${id}`);
      Object.assign(deliveries.find((x) => x.id === id)!, { state: "refused", what, judgement: why });
    },
    holdEvaluation: async (id, what, judgement) => {
      calls.push(`hold ${id}`);
      Object.assign(deliveries.find((x) => x.id === id)!, { what, judgement });
    },
    fileIncident: async (_p, title, body, line) => {
      incidents.push({ title, body, line });
      return { ref: "FIX-1" };
    },
    todoPrefix: async () => "FIX",
  };
  return { world, calls, incidents, deliveries };
}

// prd ran v1, then the ops manager delivered v2, whose watch breached.
const HISTORY = () => [delivery("d2", "v2", { createdAt: "2026-11-08T10:30:00.000Z", finishedAt: "2026-11-08T10:35:00.000Z" }), delivery("d1", "v1")];
const LICENSED = "deliver: prd by ops_manager, ask-destructive\nwatch: 30m\nrollback: prd";

describe("the rollback licence", () => {
  it("is one `rollback:` line per target, standing only beside that target's deliver line", () => {
    expect(schedule(LICENSED).rollbacks).toEqual(["prd"]);
    const parsed = parseOpsSchedule("```ops-schedule\ndeliver: prd by ops_manager\nrollback: stg\nrollback: prd\nrollback: prd\nrollback: two words\n```\n")!;
    expect(parsed.schedule.rollbacks).toEqual(["prd"]);
    expect(parsed.errors).toEqual([
      "rollback: prd is named twice",
      expect.stringMatching(/^rollback: a rollback line is `rollback: <target>`/),
      "rollback: stg has no deliver line, so nothing delivers it, a rollback included",
    ]);
  });
});

describe("afk's own rollback on a breach in the watch", () => {
  it("delivers the version the target ran just before, as afk, saying why", async () => {
    const { world, calls, incidents } = scripted(HISTORY());
    const acts = await rollBackBreaches(product, schedule(LICENSED), [BREACH], world);
    expect(calls).toEqual(["evaluate prd v1 as afk", expect.stringMatching(/^confirm d3 as afk: afk's rollback: prd crossed its targets in the watch after v2: prd crossed the register's targets in the watch after v2xxxxx: 1 route over Q1 1 s, so it goes back to v1$/)]);
    expect(acts).toEqual([{ breach: "d2", target: "prd", state: "going", deliveryId: "d3", why: expect.stringMatching(/^afk's rollback: /) }]);
    expect(incidents).toEqual([]);
  });

  it("acts on each breach once, reading an earlier act from afk's own delivery since it", async () => {
    const { world, calls } = scripted(HISTORY());
    await rollBackBreaches(product, schedule(LICENSED), [BREACH], world);
    const again = await rollBackBreaches(product, schedule(LICENSED), [BREACH], world);
    expect(calls).toHaveLength(2);
    expect(again).toEqual([expect.objectContaining({ breach: "d2", state: "going", deliveryId: "d3" })]);
  });

  it("does nothing where no rollback line names the target, so the breach wake goes as before", async () => {
    const { world, calls } = scripted(HISTORY());
    expect(await rollBackBreaches(product, schedule("deliver: prd by ops_manager\nwatch: 30m"), [BREACH], world)).toEqual([]);
    expect(calls).toEqual([]);
  });

  it("never rolls back a rollback of its own", async () => {
    const { world, calls } = scripted([delivery("d2", "v1", { job: "afk", sessionId: null, finishedAt: "2026-11-08T10:35:00.000Z" }), delivery("d1", "v2"), delivery("d0", "v1")]);
    expect(await rollBackBreaches(product, schedule(LICENSED), [BREACH], world)).toEqual([]);
    expect(calls).toEqual([]);
  });

  it("rolls back a promotion of afk's own, recorded apart from its rollback (AFK-9440)", async () => {
    const history = HISTORY();
    history[0].job = "afk_promotion";
    history[0].sessionId = null;
    const { world, calls } = scripted(history);
    expect(await rollBackBreaches(product, schedule(LICENSED), [BREACH], world)).toMatchObject([{ breach: "d2", state: "going", deliveryId: "d3" }]);
    expect(calls[0]).toBe("evaluate prd v1 as afk");
  });

  it("refuses, on the record and with an incident, where the breached delivery ran a destructive migration", async () => {
    const history = HISTORY();
    history[0].changes = [item("0042_drop_orders", "migration", { destructive: true })];
    const { world, calls, incidents } = scripted(history);
    const [act] = await rollBackBreaches(product, schedule(LICENSED), [BREACH], world);
    expect(act).toMatchObject({ state: "refused", deliveryId: "dr", why: expect.stringMatching(/ran 0042_drop_orders, destructive, so rolling prd back to v1 could lose what it changed/) });
    expect(calls).toEqual(["refuse prd v1"]);
    expect(incidents).toEqual([expect.objectContaining({ title: "Find why prd crossed its targets after v2", line: "prd crossed the Quality register's targets after v2; afk's rollback was refused" })]);
  });

  it("refuses where the target ran nothing before", async () => {
    const { world, incidents } = scripted([delivery("d2", "v2", { finishedAt: "2026-11-08T10:35:00.000Z" })]);
    const [act] = await rollBackBreaches(product, schedule(LICENSED), [BREACH], world);
    expect(act).toMatchObject({ state: "refused", why: "afk rolls prd back only to the version it ran just before v2, and it ran none, not v2" });
    expect(incidents).toHaveLength(1);
  });

  it("holds a rollback whose change set carries a Delivery danger for the ops manager's call and the user's card, with an incident, and runs nothing", async () => {
    const { world, calls, incidents, deliveries } = scripted(HISTORY(), { changes: [item("NetworkPolicy/afk-hub-from-the-door")] });
    const [act] = await rollBackBreaches(product, schedule(LICENSED), [BREACH], world);
    expect(act).toMatchObject({ state: "held", deliveryId: "d3", why: "it needs the user's card: NetworkPolicy/afk-hub-from-the-door in afk: a NetworkPolicy, which carries the fence" });
    expect(calls).toEqual(["evaluate prd v1 as afk", "hold d3"]);
    expect(deliveries[0]).toMatchObject({ state: "evaluated", judgement: expect.stringMatching(/^afk's rollback waits on the ops manager's confirming call, whose card puts its change set to the user/) });
    expect(incidents[0]).toMatchObject({ title: "Find why prd crossed its targets after v2" });
    expect(incidents[0].body).toMatch(/Its delivery is d3/);
  });

  it("holds one that destroys something, and one to a target whose deliver line says ask", async () => {
    const destroys = scripted(HISTORY(), { changes: [item("Deployment/afk-old", "workload", { to: null, destructive: true })] });
    expect((await rollBackBreaches(product, schedule(LICENSED), [BREACH], destroys.world))[0]).toMatchObject({ state: "held", why: expect.stringMatching(/Deployment\/afk-old in afk is destructive/) });
    const asked = scripted(HISTORY());
    expect((await rollBackBreaches(product, schedule("deliver: prd by ops_manager, ask\nwatch: 30m\nrollback: prd"), [BREACH], asked.world))[0]).toMatchObject({ state: "held", why: expect.stringMatching(/reserves every delivery to prd to the user/) });
  });

  it("records an evaluation refused before it is recorded, so it is acted on once", async () => {
    const { world, incidents } = scripted(HISTORY());
    world.evaluate = async () => {
      throw new Error("prd is held, so nothing is evaluated");
    };
    expect((await rollBackBreaches(product, schedule(LICENSED), [BREACH], world))[0]).toMatchObject({ state: "refused", deliveryId: "dr", why: "prd is held, so nothing is evaluated" });
    expect(incidents).toHaveLength(1);
  });

  it("takes a fence's evaluation refused on the record as its act, so the breach is recorded once (AFK-7419)", async () => {
    const { world, incidents, deliveries, calls } = scripted(HISTORY());
    const why = "prd at v1 is refused (delivery d3r): a rollback of prd to v1, which it ran before, can't render under afk-cell 0.2.302, the chart the live hub names: Error: execution error at (afk-cell/templates/sessions-kube.yaml:406:23): … The way back is a commit on main that reverts what prd's newest delivery (v2) changed, keeping the values afk-cell 0.2.302 requires, delivered to prd.";
    world.evaluate = async (_p, _t, version) => {
      deliveries.unshift(delivery("d3r", version, { state: "refused", job: "afk", sessionId: null, judgement: why, createdAt: "2026-11-08T11:00:00.000Z" }));
      throw new Error(why);
    };
    expect((await rollBackBreaches(product, schedule(LICENSED), [BREACH], world))[0]).toMatchObject({ state: "refused", deliveryId: "d3r", why });
    expect(calls).not.toContain("refuse prd v1");
    expect(incidents).toEqual([expect.objectContaining({ title: "Find why prd crossed its targets after v2", body: expect.stringContaining("The way back is a commit on main") })]);
  });

  it("files an incident where its delivery comes back interrupted with nothing run, and reads it as failed (AFK-8886)", async () => {
    const { world, incidents } = scripted(HISTORY());
    world.confirm = async (_p, id) => {
      const d = (await world.getDelivery(id))!;
      Object.assign(d, { state: "interrupted", judgement: "accepted", output: "archiving on afk's Mac service as job job-1\n✗ no Mac took the archive job job-1 within 90 minutes, so nothing ran; deliver again" });
      return { state: "interrupted", delivery: d };
    };
    const [act] = await rollBackBreaches(product, schedule(LICENSED), [BREACH], world);
    expect(act).toMatchObject({ state: "failed", deliveryId: "d3", why: "✗ no Mac took the archive job job-1 within 90 minutes, so nothing ran; deliver again" });
    expect(incidents).toEqual([expect.objectContaining({ title: "Find why prd crossed its targets after v2" })]);
  });

  it("refuses, on the record and with an incident, a rollback to a release too old for the hub's store, and runs nothing (AFK-2607)", async () => {
    const tooOld = storeLines("prd", { to: "a".repeat(40), from: "b".repeat(40), ran: 2, roll: [], after: [{ file: "x", step: "20261030000356_todos-rank-drop", oldest: "20261028073757", why: "every reader of todos.rank is gone" }] });
    const { world, calls, incidents, deliveries } = scripted(HISTORY(), { evidence: tooOld });
    const [act] = await rollBackBreaches(product, schedule(LICENSED), [BREACH], world);
    expect(act).toMatchObject({ state: "refused", deliveryId: "d3", why: expect.stringMatching(/^afk aaaaaaa is too old for prd's store: 1 step it has run contracts what afk aaaaaaa still reads or writes, so prd breaks until it moves forward again \(20261030000356_todos-rank-drop contracts what releases before 20261028073757 read or write \(every reader of todos.rank is gone\), and afk aaaaaaa lacks 20261028073757\): afk doesn't roll back past a store step's oldest/) });
    expect(calls).toEqual(["evaluate prd v1 as afk", "refuse d3"]);
    expect(deliveries[0]).toMatchObject({ id: "d3", state: "refused" });
    expect(incidents).toEqual([expect.objectContaining({ title: "Find why prd crossed its targets after v2" })]);
  });

  it("goes where the store line is met, and refuses where git couldn't read the store's steps, failing closed (AFK-2607)", async () => {
    const met = storeLines("prd", { to: "a".repeat(40), from: "b".repeat(40), ran: 2, roll: [], after: [] });
    expect(met).toEqual([expect.objectContaining({ key: "store", met: true, informs: true })]);
    const going = scripted(HISTORY(), { evidence: met });
    expect((await rollBackBreaches(product, schedule(LICENSED), [BREACH], going.world))[0]).toMatchObject({ state: "going" });
    const unread = scripted(HISTORY(), { evidence: storeLines("prd", { unread: "hub/release.json at v1 names no afk commit" }) });
    expect((await rollBackBreaches(product, schedule(LICENSED), [BREACH], unread.world))[0]).toMatchObject({ state: "refused", why: expect.stringMatching(/couldn't be read.*hub\/release.json at v1 names no afk commit/) });
  });

  it("never refuses on a roll line alone: the release it goes back to runs on the store (AFK-2607)", () => {
    const roll = storeLines("prd", { to: "a".repeat(40), from: "b".repeat(40), ran: 2, after: [], roll: [{ file: "x", step: "20261123000000_drop", oldest: "20261120000000", why: "" }] });
    expect(roll.map((l) => [l.key, l.met])).toEqual([["store", true], ["store:roll", false]]);
    expect(afkRollbackRefusal("prd", "v1", { over: delivery("d2", "v2"), before: "v1" }, roll)).toBeNull();
  });

  it("asks as afk, never as a session", () => {
    expect(AFK_ROLLBACK).toEqual({ sessionId: null, job: "afk" });
  });
});

describe("the danger reading of a rollback's change set (AFK-5496's term)", () => {
  it("reads any change to what carries the fence as a danger, either way", () => {
    const dangers = deliveryDangers([
      item("NetworkPolicy/afk-pg-from-afk"),
      item("HTTPRoute/afk-door"),
      item("ClusterRoleBinding/afk-hub"),
      item("ExternalSecret/afk-hub-keys"),
      item("Namespace/afk-cell"),
      item("ValidatingAdmissionPolicy/afk-sessions"),
      item("Ingress/afk"),
      item("azurerm_role_assignment.hub", "terraform"),
      item("azurerm_management_lock.rg", "terraform"),
      item("app afk", "project"),
      item("Deployment/afk-hub", "workload", { detail: ["+  securityContext:", "+    privileged: true"] }),
      item("Service/afk-door", "workload", { detail: ["-  type: ClusterIP", "+  type: LoadBalancer"] }),
      item("Deployment/afk-hub", "workload", { detail: ['+ value: "sslmode=require"'] }),
    ]);
    expect(dangers).toHaveLength(13);
    expect(dangers[0]).toBe("NetworkPolicy/afk-pg-from-afk in afk: a NetworkPolicy, which carries the fence");
    expect(dangers.at(-1)).toBe("Deployment/afk-hub in afk: names sslmode");
  });

  it("reads a danger on a changed line whose context the diff leaves out: a capability added, a Secret mounted, a NodePort moved", () => {
    expect(deliveryDangers([item("Deployment/web", "workload", { detail: ["+          - NET_ADMIN"] })])).toEqual(["Deployment/web in afk: names NET_ADMIN, a capability"]);
    expect(deliveryDangers([item("Deployment/api", "workload", { detail: ["+            secretName: payments-key"] })])).toEqual(["Deployment/api in afk: names secretName"]);
    expect(deliveryDangers([item("Deployment/api", "workload", { detail: ["+              secretKeyRef:"] })])).toEqual(["Deployment/api in afk: names secretKeyRef"]);
    expect(deliveryDangers([item("Service/edge", "workload", { detail: ["-    nodePort: 30080", "+    nodePort: 30081"] })])).toEqual(["Service/edge in afk: a Service, which carries the fence"]);
    // A NodePort or LoadBalancer named on any resource, in any case.
    expect(deliveryDangers([item("release edge", "workload", { detail: ["+    nodePort: 30081"] })])).toEqual(["release edge in afk: names nodePort"]);
  });

  it("reads nothing in an image's digest or a workload's ordinary change", () => {
    expect(deliveryDangers([item("afk/hub:abc", "image"), item("Deployment/afk-hub", "workload", { detail: ['+ image: "afk/hub:def"'] }), item("azurerm_storage_account.logs", "terraform")])).toEqual([]);
  });
});

function reading(ms: number, over: Partial<RouteReading> = {}): RouteReading {
  const h = new Array<number>(BUCKETS).fill(0);
  h[bucketOf(ms)] = 40;
  return { version: "", method: "GET", route: "https://cell.example.com/", hour: "2026-11-08T10:00:00.000Z", warm: false, requests: 40, errors: 0, timed: 40, counted: 0, statements: 0, statementsMax: 0, bytes: 0, bytesMax: 0, histogram: h, ...over };
}

const SIGNED = { ok: true as const, targets: { Q1: 1000, Q2: 2000, Q5: 0.001 }, line: "targets: Q1 1 s p95; Q2 2 s p95; Q5 0.1%" };
const gateWorld = (readings: RouteReading[] | null): Pick<TargetsGateWorld, "placeReadings" | "routeReadingsBetween" | "qualityTargets"> => ({
  placeReadings: async () => readings,
  routeReadingsBetween: async () => [],
  qualityTargets: async () => SIGNED,
});

describe("ordered places: the watched gate", () => {
  const cell = (over: Partial<Delivery> = {}) => delivery("c1", "v2", { target: "first-cell", finishedAt: "2026-11-08T10:00:00.000Z", ...over });
  const q = (over: Partial<WatchedInput> = {}): WatchedInput => ({
    product,
    chain: { repo: "afk-deploy" },
    before: "first-cell",
    beforeTarget: undefined,
    deliveries: [cell()],
    version: "v2",
    schedule: { watchMs: 30 * 60_000 } as OpsSchedule,
    git: "/nowhere",
    at: new Date("2026-11-08T11:00:00.000Z"),
    ...over,
  });

  it("lets the second place take a version only once the first has been watched with it, within target", async () => {
    expect(await watchedEvidence(q(), gateWorld([reading(300)]))).toMatchObject({ key: "watched", met: true, label: expect.stringMatching(/^watched: first-cell stayed within the register's .* for the watch after v2/) });
    expect(await watchedEvidence(q({ at: new Date("2026-11-08T10:10:00.000Z") }), gateWorld([reading(300)]))).toMatchObject({ met: false, label: expect.stringMatching(/20m to go$/) });
  });

  it("holds on a breach in the first place's watch, a watch cut short, a version it hasn't taken, and no step before", async () => {
    expect(await watchedEvidence(q(), gateWorld([reading(4000)]))).toMatchObject({ met: false, label: expect.stringMatching(/^watched: first-cell crossed the register's targets in the watch after v2: 1 route over .*[^t]$/) });
    const cut = q({ deliveries: [cell({ id: "c2", version: "v3", finishedAt: "2026-11-08T10:10:00.000Z" }), cell()] });
    expect(await watchedEvidence(cut, gateWorld([reading(300)]))).toMatchObject({ met: false, label: "watched: first-cell took v3 10m into the watch after v2, so that watch was cut short" });
    expect(await watchedEvidence(q({ version: "v9" }), gateWorld([reading(300)]))).toMatchObject({ met: false, label: "watched: it hasn't reached first-cell, so it has had no watch there" });
    expect(await watchedEvidence(q({ before: null }), gateWorld([reading(300)]))).toMatchObject({ met: false });
  });

  it("holds where a reading is missing: none kept, none past the warm-up, no watch in the policy", async () => {
    expect(await watchedEvidence(q(), gateWorld(null))).toMatchObject({ met: false, label: "watched: no readings of first-cell are kept on this board, so the watch after v2 can't be read" });
    expect(await watchedEvidence(q(), gateWorld([reading(300, { warm: true })]))).toMatchObject({ met: false, label: "watched: first-cell has no readings past its warm-up in the watch after v2" });
    expect(await watchedEvidence(q({ schedule: { watchMs: null } as OpsSchedule }), gateWorld([reading(300)]))).toMatchObject({ met: false });
  });

  it("is refused on a chain's first step", () => {
    const targets = [{ name: "a", spec: { kind: "helm", repo: "afk-deploy" } }, { name: "b", spec: { kind: "helm", repo: "afk-deploy" } }] as unknown as DeliveryTarget[];
    expect(chainProblem("fences", { artefact: "fences", steps: [{ target: "a", gates: [{ gate: "watched" }] }, { target: "b", gates: [] }] }, targets, [])).toBe("a is the chain's first step, so it has no step before whose watch watched could read");
    expect(chainProblem("fences", { artefact: "fences", steps: [{ target: "a", gates: [] }, { target: "b", gates: [{ gate: "watched" }] }] }, targets, [])).toBeNull();
  });
});

describe("a missing reading holds the watch and never passes it", () => {
  const chain = { name: "prd", repo: "afk", baseline: "b", spec: { artefact: "x", steps: [{ target: "prd", gates: [{ gate: "targets", before: false }] }] } } as unknown as DeliveryChain;
  const breachWorld = (readings: RouteReading[] | null) => ({
    ...gateWorld(readings),
    listDeliveryChains: async () => [chain],
    listDeliveryTargets: async () => [],
    listDeliveries: async () => [delivery("d2", "v2", { finishedAt: "2026-11-08T10:50:00.000Z" })],
    opsWokenFor: async () => false,
  });
  const now = new Date("2026-11-08T11:00:00.000Z");

  it("names no breach where nothing was read, so afk rolls nothing back on it, and names one where a reading crossed", async () => {
    expect(await targetsBreachesRead(product, HOUR, now, breachWorld(null))).toEqual([]);
    expect(await targetsBreachesRead(product, HOUR, now, breachWorld([]))).toEqual([]);
    expect(await targetsBreachesRead(product, HOUR, now, breachWorld([reading(4000)]))).toEqual([
      { id: "d2", target: "prd", label: expect.stringMatching(/; roll back first$/), detail: [expect.stringMatching(/^GET https:\/\/cell.example.com\/: p95/)] },
    ]);
  });
});

describe("the place's rollbacks on Releases' move sheet", () => {
  // An evaluated rollback is marked as waiting on a Production approver, so each reader's cut words whose (AFK-14591).
  it("lists afk's own and a session's, newest first, with who made each, how it stands and why", async () => {
    const { placeRollbacks } = await import("../releases-read");
    const history = [
      delivery("d4", "v1", { job: "afk", sessionId: null, state: "evaluated", what: "afk's rollback: prd crossed its targets", finishedAt: null, createdAt: "2026-11-08T12:00:00.000Z" }),
      delivery("d3", "v1", { what: "back to v1 by hand", finishedAt: "2026-11-08T11:00:00.000Z" }),
      delivery("d2", "v2", { finishedAt: "2026-11-08T10:35:00.000Z" }),
      delivery("d1", "v1"),
    ];
    expect(placeRollbacks(history, new Date("2026-11-08T13:00:00.000Z"))).toEqual([
      { deliveryId: "d4", version: "v1", from: "v1", at: "2026-11-08T12:00:00.000Z", by: "afk", state: "waits on the ops manager's call and your approval", onApproval: true, why: "afk's rollback: prd crossed its targets" },
      { deliveryId: "d3", version: "v1", from: "v2", at: "2026-11-08T11:00:00.000Z", by: "the ops manager", state: "rolled back", why: "back to v1 by hand" },
    ]);
    // One its chain judged a rollback, to a version the place never ran, is listed too (AFK-6590).
    const never = [delivery("d5", "v0", { evidence: [{ key: "rollback", label: "a rollback to v0", met: true, overridable: true }], finishedAt: "2026-11-08T12:30:00.000Z" }), delivery("d2", "v2"), delivery("d1", "v1")];
    expect(placeRollbacks(never, new Date("2026-11-08T13:00:00.000Z"))).toMatchObject([{ deliveryId: "d5", version: "v0", from: "v2", state: "rolled back" }]);
    // afk's own that the user declined says where (AFK-9436).
    const declined = [delivery("d6", "v1", { job: "afk", sessionId: null, state: "declined", finishedAt: "2026-11-08T12:30:00.000Z" }), delivery("d2", "v2"), delivery("d1", "v1")];
    expect(placeRollbacks(declined, new Date("2026-11-08T13:00:00.000Z"))).toMatchObject([{ deliveryId: "d6", state: "declined in the Inbox" }]);
    // afk's promotion forward is no rollback, and is never listed as afk's (AFK-9440).
    const promoted = [delivery("d6", "v3", { job: "afk_promotion", sessionId: null, what: "afk's promotion: prd to v3", finishedAt: "2026-11-08T12:40:00.000Z" }), delivery("d2", "v2"), delivery("d1", "v1")];
    expect(placeRollbacks(promoted, new Date("2026-11-08T13:00:00.000Z"))).toEqual([]);
    // One that went back is a session's rollback like any, its mover afk.
    const back = [delivery("d7", "v1", { job: "afk_promotion", sessionId: null, finishedAt: "2026-11-08T12:40:00.000Z" }), delivery("d2", "v2"), delivery("d1", "v1")];
    expect(placeRollbacks(back, new Date("2026-11-08T13:00:00.000Z"))).toMatchObject([{ deliveryId: "d7", by: "afk", state: "rolled back" }]);
    // A delivery forward is no rollback, and one older than 30 days isn't listed.
    expect(placeRollbacks(history.slice(2), new Date("2026-11-08T13:00:00.000Z"))).toEqual([]);
    expect(placeRollbacks(history, new Date("2026-12-20T13:00:00.000Z"))).toEqual([]);
  });

  it("names afk, the item and the person for one afk made on a stored Delivery item, the name only where shown (AFK-12432)", async () => {
    const { placeRollbacks } = await import("../releases-read");
    const onItem = delivery("d8", "v1", { sessionId: null, madeOnItem: "abcd1234-5678", acceptedBy: { id: "u-lee", name: "Lee Hart" }, finishedAt: "2026-11-08T12:30:00.000Z" });
    const history = [onItem, delivery("d2", "v2"), delivery("d1", "v1")];
    const at = new Date("2026-11-08T13:00:00.000Z");
    expect(placeRollbacks(history, at, (d) => d.acceptedBy?.id === "u-lee")).toMatchObject([{ deliveryId: "d8", by: "afk, on a Delivery item Lee Hart accepted (abcd1234), asked by the ops manager" }]);
    expect(placeRollbacks(history, at)).toMatchObject([{ deliveryId: "d8", by: "afk, on a Delivery item a person accepted (abcd1234), asked by the ops manager" }]);
  });
});

describe("whether a delivery is a rollback, read from the target's own record (gate.ts)", () => {
  const ancestor = async (a: string, b: string) => a < b;
  /** `history` (newest first) dated a minute apart, and the store's `NewestDelivered` over it. */
  const recordOf = (history: Delivery[]) => {
    const dated = history.map((d, i) => ({ ...d, createdAt: new Date(Date.parse("2026-11-08T10:00:00.000Z") - i * 60_000).toISOString() }));
    const newest: NewestDelivered = async (q = {}) => dated.find((d) => meetsDeliveryQuery(d, { state: "delivered", ...q })) ?? null;
    return { dated, newest };
  };

  it("is one to a version the target ran before, an ancestor of what it runs, naming the version it ran just before", async () => {
    const { dated, newest } = recordOf([delivery("d3", "v3"), delivery("d2b", "v2", { state: "failed" }), delivery("d2", "v2"), delivery("d2r", "v2"), delivery("d1", "v1")]);
    expect(await rollbackFactsOf(newest, "v1", ancestor)).toEqual({ over: dated[0], before: "v2" });
    expect(await ranJustBefore(newest, dated[2])).toBe("v1");
  });

  it("is one to an ancestor of what the target runs that it never ran, which afk's own rollback still may not go to (AFK-6590)", async () => {
    const { dated, newest } = recordOf([delivery("d2", "v2"), delivery("d1", "v1"), delivery("dx", "v0", { state: "refused" })]);
    const back = await rollbackFactsOf(newest, "v0", ancestor);
    expect(back).toEqual({ over: dated[0], before: "v1" });
    expect(afkRollbackRefusal("prd", "v0", back)).toContain("only to the version it ran just before v2, which is v1, not v0");
  });

  it("is none where the version runs now, or isn't an ancestor of what it runs", async () => {
    const { newest } = recordOf([delivery("d2", "v2"), delivery("d1", "v1")]);
    expect(await rollbackFactsOf(newest, "v2", ancestor)).toBeNull();
    expect(await rollbackFactsOf(newest, "v3", ancestor)).toBeNull();
    expect(await rollbackFactsOf(newest, "v1", async () => false)).toBeNull();
    expect(await rollbackFactsOf(recordOf([]).newest, "v1", ancestor)).toBeNull();
  });

  it("reads afk's own rollback, and the version it goes back to, behind more than a hundred deliveries since (AFK-8983)", async () => {
    // The breached delivery is d2; a hundred and one failed deliveries of other versions came after it, and the one it ran before is oldest.
    const failed = Array.from({ length: 101 }, (_, i) => delivery(`f${i}`, `x${i}`, { state: "failed", createdAt: `2026-11-08T11:${String(Math.floor(i / 2)).padStart(2, "0")}:${i % 2 ? "30" : "00"}.000Z` }));
    const { world, calls } = scripted([...failed.reverse(), ...HISTORY()]);
    const [act] = await rollBackBreaches(product, schedule(LICENSED), [BREACH], world);
    expect(act).toMatchObject({ state: "going" });
    expect(calls[0]).toBe("evaluate prd v1 as afk");
  });
});
