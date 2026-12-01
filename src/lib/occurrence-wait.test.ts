import { describe, expect, it, vi } from "vitest";
import { BY_HUMAN, BY_PLATFORM, type OccurrenceWaitSpec, type TodoAwait } from "@/lib/domain/todos";
import type { HelmTargetSpec } from "@/lib/domain/releases";
import { BUCKETS, hourOf } from "./route-timings";
import { OCCURRENCE_INPUTS, readAwait, readDoAwait, sayAwait } from "./awaits";
import { conditionWorld } from "./condition-world.fixture";

// What a version carries is `placeCarries`' own, tested beside it: here a version carries exactly the commit it is.
vi.mock("./place-carries", async (actual) => ({
  ...(await actual<typeof import("./place-carries")>()),
  placeCarries: async (...[, , , commit, version]: unknown[]) => version === commit,
}));

const db = {
  ...(await import("@/lib/store/bound/products")),
  ...(await import("@/lib/store/bound/todo-writes")),
  ...(await import("@/lib/store/bound/deliveries")),
  ...(await import("@/lib/store/bound/alert-poll")),
  ...(await import("@/lib/store/bound/place-readings")),
  ...(await import("@/lib/store/bound/route-readings")),
  ...(await import("@/lib/store/bound/audit")),
};
const { OCCURRENCE_WAIT_CLAUSE, OCCURRENCE_WAIT_HINT, occurrenceAfter, occurrenceField, occurrenceProblem } = await import("./occurrence-wait");
const { platformWorld, sweepAwaits } = await import("./await-sweep");
const { impossibleWaits } = await import("./park-stuck");
const { stuckWait } = await import("./delivery-lead");
const { CANT_OCCUR, waitsOnWords } = await import("./wait-kinds");

/**
 * A wait on an occurrence afk records (AFK-11122): each kind is met by its
 * own record once one comes after the wait was written, and never by one
 * from before it.
 */

const C = "0123456789abcdef0123456789abcdef01234567";
const HOUR = 3_600_000;
const HUB: HelmTargetSpec = { kind: "helm", repo: "deploy", script: "deploy/hub/install.sh hub", context: "hub", credential: null, health: null };

async function aProduct() {
  const p = await db.createProduct(`occurrences ${Math.random().toString(36).slice(2)}`);
  await db.createProductRepo(p.id, "deploy");
  await db.putDeliveryTarget(p.id, "hub", HUB);
  return (await db.getProduct(p.id))!;
}

/** The moment a wait is written: a millisecond after whatever came before it. */
async function nowAfter(): Promise<string> {
  await new Promise((r) => setTimeout(r, 5));
  const at = new Date().toISOString();
  await new Promise((r) => setTimeout(r, 5));
  return at;
}

function placeTally(productId: string, version: string, at: number, errors = 0) {
  return { productId, target: "hub", url: "https://hub.example/health", hour: hourOf(at), version, status: errors ? "503" : "200", requests: 2, errors, histogram: new Array(BUCKETS).fill(0), bytes: 0, bytesMax: 0 };
}

function routeTally(route: string, version: string, at: number, started: string) {
  const histogram = new Array(BUCKETS).fill(0);
  histogram[3] = 1;
  return {
    version, method: "GET", route, hour: hourOf(at), warm: false, started, requests: 1, errors: 0, timed: 1, histogram,
    noted: 0, counted: 0, statements: 0, statementsMax: 0, bytes: 0, bytesMax: 0,
  } as unknown as Parameters<typeof db.addRouteTallies>[0][number];
}

describe("an occurrence wait's record (AFK-11122)", () => {
  it("serves: met by a probe answering under a version carrying the commit in an hour begun after the wait, not by one before it or one that failed", async () => {
    const product = await aProduct();
    // Before the wait: three hours back, and in the wait's own hour.
    await db.addPlaceTallies([placeTally(product.id, C, Date.now() - 3 * HOUR), placeTally(product.id, C, Date.now())]);
    const wait: OccurrenceWaitSpec = { occurrence: { on: "serves", target: "hub", repo: "deploy", commit: C }, after: await nowAfter() };
    expect(await occurrenceAfter(product, wait)).toBeNull();
    // The next hour: a failed probe, and one under a version that doesn't carry it.
    await db.addPlaceTallies([placeTally(product.id, C, Date.now() + HOUR, 2), placeTally(product.id, "fedcba9", Date.now() + HOUR)]);
    expect(await occurrenceAfter(product, wait)).toBeNull();
    await db.addPlaceTallies([placeTally(product.id, C, Date.now() + HOUR)]);
    expect(await occurrenceAfter(product, wait)).toBe("its probe answered under 0123456, which carries it");
  });

  it("alert: met by one of the source's groups going bad after the wait, not one already bad, nor another source's", async () => {
    const product = await aProduct();
    const mine = await db.upsertAlertSource({ productId: product.id, kind: "grafana", label: "Platform" });
    const other = await db.upsertAlertSource({ productId: product.id, kind: "grafana", label: "Other" });
    await db.recordAlertReading(mine.id, { groupKey: "disk", label: "disk filling", bad: true });
    const wait: OccurrenceWaitSpec = { occurrence: { on: "alert", source: "grafana", label: "Platform" }, after: await nowAfter() };
    expect(await occurrenceAfter(product, wait)).toBeNull();
    await db.recordAlertReading(other.id, { groupKey: "gateway", label: "gateway behind", bad: true });
    await db.recordAlertReading(mine.id, { groupKey: "gateway", label: "gateway behind", bad: false });
    expect(await occurrenceAfter(product, wait)).toBeNull();
    await db.recordAlertReading(mine.id, { groupKey: "gateway", label: "gateway behind", bad: true });
    expect(await occurrenceAfter(product, wait)).toMatch(/^gateway behind went bad at \d{4}-\d\d-\d\d \d\d:\d\d UTC$/);
  });

  it("judgement: met by a delivery to the target ending in the state with the words, after the wait", async () => {
    const product = await aProduct();
    const judged = async (state: "refused" | "delivered", judgement: string, finishedAt: string) => {
      const d = await db.recordEvaluation({ productId: product.id, target: "hub", version: C, changes: [], changeText: "", pins: {}, sessionId: null, job: null });
      await db.updateDelivery(d.id, { state, judgement, finishedAt });
    };
    await judged("refused", "A fence rollback Helm won't render", new Date(Date.now() - HOUR).toISOString());
    const wait: OccurrenceWaitSpec = { occurrence: { on: "judgement", target: "hub", state: "refused", words: "rollback" }, after: await nowAfter() };
    expect(await occurrenceAfter(product, wait)).toBeNull();
    await judged("delivered", "rollback allowed by the policy", new Date().toISOString());
    await judged("refused", "the alerts gate reads bad", new Date().toISOString());
    expect(await occurrenceAfter(product, wait)).toBeNull();
    await judged("refused", "A fence ROLLBACK Helm won't render", new Date().toISOString());
    expect(await occurrenceAfter(product, wait)).toMatch(/^the delivery of 0123456 was refused at /);
  });

  it("judgement: says a failed delivery failed, and a delivered one succeeded, never 'was failed' (AFK-11832)", async () => {
    const product = await aProduct();
    const after = await nowAfter();
    for (const state of ["failed", "delivered"] as const) {
      const d = await db.recordEvaluation({ productId: product.id, target: "hub", version: C, changes: [], changeText: "", pins: {}, sessionId: null, job: null });
      await db.updateDelivery(d.id, { state, judgement: "", finishedAt: new Date().toISOString() });
    }
    expect(await occurrenceAfter(product, { occurrence: { on: "judgement", target: "hub", state: "failed" }, after })).toMatch(/^the delivery of 0123456 failed at /);
    expect(await occurrenceAfter(product, { occurrence: { on: "judgement", target: "hub", state: "delivered" }, after })).toMatch(/^the delivery of 0123456 succeeded at /);
  });

  it("route: met by a look at the route in an hour begun after the wait, or on an install started after it", async () => {
    const product = await aProduct();
    const route = `/api/occurrence-${Math.random().toString(36).slice(2)}`;
    await db.addRouteTallies([routeTally(route, "v-old", Date.now(), new Date(Date.now() - 2 * HOUR).toISOString())]);
    const wait: OccurrenceWaitSpec = { occurrence: { on: "route", route, method: "GET" }, after: await nowAfter() };
    // A look this hour by a server started before the wait may have come before it.
    expect(await occurrenceAfter(product, wait)).toBeNull();
    expect(await occurrenceAfter(product, { ...wait, occurrence: { on: "route", route: `${route}-other` } })).toBeNull();
    // A later hour is after the wait whichever server served it.
    expect(await occurrenceAfter(product, { ...wait, after: new Date(Date.now() - 3 * HOUR).toISOString() })).toMatch(/on afk v-old$/);
    await db.addRouteTallies([routeTally(route, "v-new", Date.now(), new Date().toISOString())]);
    expect(await occurrenceAfter(product, wait)).toMatch(/^a person looked at it in the hour from .*, on afk v-new$/);
  });

  it("export: met by an export of the product's record of changes after the wait, not another product's", async () => {
    const product = await aProduct();
    const other = await aProduct();
    const exported = async (productId: string) =>
      await db.recordDecision({ person: null, personName: "Ada", asRole: "Admin", asSource: "this Mac", kind: "export", verdict: null, what: "Exported the record of changes", on: null, clientId: null, productId, gate: null, group: null, policyDocId: null, policyAcceptedAt: null });
    await exported(product.id);
    const wait: OccurrenceWaitSpec = { occurrence: { on: "export" }, after: await nowAfter() };
    expect(await occurrenceAfter(product, wait)).toBeNull();
    await exported(other.id);
    expect(await occurrenceAfter(product, wait)).toBeNull();
    await exported(product.id);
    expect(await occurrenceAfter(product, wait)).toMatch(/^Ada exported at /);
  });

  it("lifts a Backlog todo once its record appears, and not before, writing what lifted it", async () => {
    const product = await aProduct();
    const todo = await db.createTodo(product.id, "A live check", BY_HUMAN);
    const read = readAwait({ occurrence: { export: true } }, new Date(await nowAfter()));
    if ("error" in read) throw new Error(read.error);
    await db.setTodoAwait(BY_PLATFORM, todo.id, read.wait);
    const world = { ...conditionWorld({ occurred: async (t, w) => await occurrenceAfter((await db.getProduct(t.productId))!, w) }), lifted: vi.fn() };
    expect(await sweepAwaits(world)).not.toContain(todo.ref);
    await db.recordDecision({ person: null, personName: "Ada", asRole: "Admin", asSource: "this Mac", kind: "export", verdict: null, what: "Exported", on: null, clientId: null, productId: product.id, gate: null, group: null, policyDocId: null, policyAcceptedAt: null });
    expect(await sweepAwaits(world)).toContain(todo.ref);
    const lifted = (await db.getTodo(todo.id))!;
    expect(lifted.awaits).toBeNull();
    expect(lifted.awaitLifted).toMatch(/^An export of the record of changes, after .* UTC: Ada exported at .* UTC\. Lifted by afk, /);
  });
});

describe("an occurrence as a tool writes it (AFK-11122)", () => {
  const NOW = new Date("2026-11-29T10:00:00.000Z");

  it("stamps the moment it is written and names exactly one occurrence", () => {
    expect(readAwait({ occurrence: { judgement: { target: " hub ", state: "refused", words: " rollback " } } }, NOW)).toEqual({
      wait: { kind: "occurrence", occurrence: { on: "judgement", target: "hub", state: "refused", words: "rollback" }, after: NOW.toISOString() },
    });
    expect(readAwait({ occurrence: { route: { route: "/api/todos/[id]", method: "get" } } }, NOW)).toEqual({
      wait: { kind: "occurrence", occurrence: { on: "route", route: "/api/todos/[id]", method: "GET" }, after: NOW.toISOString() },
    });
    expect(readAwait({ occurrence: { export: true, alert: { source: "grafana" } } }, NOW)).toEqual({ error: "an occurrence names one thing: serves, alert, judgement, route or export, not alert and export" });
    expect(readAwait({ occurrence: {} }, NOW)).toEqual({ error: "an occurrence names one thing: serves, alert, judgement, route or export" });
    expect(readAwait({ occurrence: { serves: { target: "hub", repo: "deploy", commit: "main" } } }, NOW)).toEqual({ error: '"main" is not a commit — name it by its sha, 7 to 40 hex digits' });
    expect(readAwait({ occurrence: { judgement: { target: "hub", state: "evaluated" } } }, NOW)).toEqual({
      error: '"evaluated" is not a state a delivery is judged into — name one of refused, declined, delivered, failed, interrupted',
    });
    expect(readAwait({ occurrence: { route: { route: "todos" } } }, NOW)).toEqual({ error: "\"todos\" is not a route — name it as afk's route readings do, like /api/todos/[id]" });
    expect(readAwait({ occurrence: { route: { route: "/api/inbox", method: "HEAD" } } }, NOW)).toEqual({ error: '"HEAD" is not a method a route reading names — name one of GET, POST, PUT, PATCH, DELETE' });
    expect(readAwait({}, NOW)).toEqual({ error: "a wait names one thing: install, credential, delivery, occurrence or written" });
  });

  it("is a wait a parked Do takes too, its re-check date beside it, and says what it waits on", () => {
    const read = readDoAwait({ occurrence: { serves: { target: "hub", repo: "deploy", commit: C } }, recheck_on: "2026-12-06" }, "2026-11-29", NOW);
    expect(read).toEqual({ wait: { kind: "occurrence", occurrence: { on: "serves", target: "hub", repo: "deploy", commit: C }, after: NOW.toISOString(), recheckOn: "2026-12-06" } });
    expect(sayAwait((read as { wait: TodoAwait }).wait)).toBe("hub serving deploy 0123456, after 2026-11-29 10:00 UTC");
  });

  it("is refused where its product has no such target, repo or alert source", async () => {
    const product = await aProduct();
    await db.upsertAlertSource({ productId: product.id, kind: "grafana", label: "Platform" });
    expect(await occurrenceProblem(product, { on: "serves", target: "prd", repo: "deploy", commit: C })).toBe(`${product.name} has no delivery target prd — list_deliveries lists its targets`);
    expect(await occurrenceProblem(product, { on: "serves", target: "hub", repo: "app", commit: C })).toMatch(/has no repo app/);
    expect(await occurrenceProblem(product, { on: "judgement", target: "hub", state: "refused" })).toBeNull();
    expect(await occurrenceProblem(product, { on: "alert", source: "healthchecks" })).toMatch(/has no healthchecks alert source/);
    expect(await occurrenceProblem(product, { on: "alert", source: "grafana", label: "Other" })).toMatch(/grafana sources are Platform, not Other/);
    expect(await occurrenceProblem(product, { on: "alert", source: "grafana", label: "Platform" })).toBeNull();
    expect(await occurrenceProblem(product, { on: "export" })).toBeNull();
  });

  it("is refused where afk's manifest holds no such route, naming the pattern a concrete path is of (AFK-11802)", async () => {
    const product = await aProduct();
    const routes = [
      { on: "route", route: "/the todo page" },
      { on: "route", route: "/api/todos/AFK-12", method: "GET" },
      { on: "route", route: "/api/todos/[id]", method: "PATCH" },
      { on: "route", route: "/p/[product]/[page]" },
    ] as const;
    expect(await Promise.all(routes.map((o) => occurrenceProblem(product, o)))).toEqual([
      "/the todo page is not one of afk's routes — name it as afk's route readings do, like /api/todos/[id]",
      "/api/todos/AFK-12 is a path, not a route — name it as afk's route readings do, like /api/todos/[id]",
      null,
      null,
    ]);
  });
});

describe("an occurrence wait whose subject goes can never lift (AFK-11802)", () => {
  async function parkedOn(productId: string, occurrence: OccurrenceWaitSpec["occurrence"]) {
    const todo = await db.createTodo(productId, "A parked Do", BY_HUMAN);
    await db.setTodoWait(BY_PLATFORM, todo.id, { on: { kind: "occurrence", occurrence, after: new Date().toISOString() }, why: "waiting" });
    return (await db.getTodo(todo.id))!;
  }

  it("reads a parked Do's as impossible once its target, repo, alert source or route is gone, as a delivery wait's is, and never an export's", async () => {
    const product = await aProduct();
    await db.upsertAlertSource({ productId: product.id, kind: "grafana", label: "Platform" });
    const serves = await parkedOn(product.id, { on: "serves", target: "hub", repo: "deploy", commit: C });
    const judgement = await parkedOn(product.id, { on: "judgement", target: "hub", state: "refused" });
    const alert = await parkedOn(product.id, { on: "alert", source: "grafana", label: "Platform" });
    const route = await parkedOn(product.id, { on: "route", route: "/api/inbox", method: "GET" });
    const exported = await parkedOn(product.id, { on: "export" });
    // A repo the product no longer has, and a route a release dropped from the manifest: gone from the start here.
    const repo = await parkedOn(product.id, { on: "serves", target: "hub", repo: "retired", commit: C });
    const dropped = await parkedOn(product.id, { on: "route", route: "/api/retired-route" });
    const read = async () => await impossibleWaits([serves, judgement, alert, route, exported, repo, dropped]);
    expect(Object.fromEntries(await read())).toEqual({
      [repo.id]: `${product.name} has no repo retired`,
      [dropped.id]: "/api/retired-route is not one of afk's routes — name it as afk's route readings do, like /api/todos/[id]",
    });
    await db.removeDeliveryTarget(product.id, "hub");
    await db.deleteAlertSource(product.id, "grafana", "Platform");
    const gone = await read();
    const noTarget = `${product.name} has no delivery target hub — list_deliveries lists its targets`;
    expect([serves, judgement, alert, route, exported].map((t) => gone.get(t.id) ?? null)).toEqual([
      noTarget,
      noTarget,
      `${product.name} has no grafana alert source, so no group of one can go bad`,
      null,
      null,
    ]);
  });

  it("has the await sweep mark a Backlog todo's, so the stuck walk lists it at once and its Waits-on line says it never lifts", async () => {
    const product = await aProduct();
    await db.upsertAlertSource({ productId: product.id, kind: "grafana", label: "Platform" });
    const todo = await db.createTodo(product.id, "A live check", BY_HUMAN);
    const read = readAwait({ occurrence: { alert: { source: "grafana" } } }, new Date());
    if ("error" in read) throw new Error(read.error);
    await db.setTodoAwait(BY_PLATFORM, todo.id, read.wait);
    const world = { ...conditionWorld(), lifted: async () => {}, occurrenceGone: platformWorld.occurrenceGone };
    await sweepAwaits(world);
    const standing = (await db.getTodo(todo.id))!;
    expect(standing.awaits).toEqual(read.wait);
    expect(stuckWait(standing, new Date())).toBeNull();
    await db.deleteAlertSource(product.id, "grafana", "Platform");
    await sweepAwaits(world);
    const marked = (await db.getTodo(todo.id))!;
    const why = `${product.name} has no grafana alert source, so no group of one can go bad`;
    expect(marked.awaits).toEqual({ ...read.wait, impossible: why });
    expect(stuckWait(marked, new Date())).toBe(why);
    expect(waitsOnWords(marked.awaits!)).toBe(`A Grafana alert going bad, after ${sayAwait(read.wait).split(", after ")[1]}, ${CANT_OCCUR}`);
  });
});

describe("the words an agent is told of the five occurrences (AFK-11802)", () => {
  const FIELDS = Object.keys(OCCURRENCE_INPUTS).sort();
  /** The names a list of them gives: `serves, alert, judgement, route or export`. */
  const named = (list: string) => list.split(/, | or /).map((n) => n.trim()).sort();
  /** The names a text gives in backticks, without the one its clause is about. */
  const ticked = (text: string, without?: string) => [...text.matchAll(/`([a-z_]+)`/g)].map((m) => m[1]).filter((n) => n !== without).sort();

  it("names exactly OCCURRENCE_INPUTS' fields in occurrenceField, its description and its refusal, both ways", () => {
    const field = occurrenceField();
    expect(Object.keys(field.unwrap().shape).sort()).toEqual(FIELDS);
    expect(named(field.description!.split("exactly one of ")[1])).toEqual(FIELDS);
    const refusal = readAwait({ occurrence: {} }) as { error: string };
    expect(named(refusal.error.split("an occurrence names one thing: ")[1])).toEqual(FIELDS);
  });

  it("names exactly OCCURRENCE_INPUTS' fields in update_todo's wait hint and wait_for's clause, both ways", () => {
    expect({
      hint: ticked(OCCURRENCE_WAIT_HINT.slice(OCCURRENCE_WAIT_HINT.indexOf("("), OCCURRENCE_WAIT_HINT.indexOf(")"))),
      hintEnds: OCCURRENCE_WAIT_HINT.endsWith(") is `occurrence`"),
      clauseStarts: OCCURRENCE_WAIT_CLAUSE.startsWith("`occurrence` — "),
      clause: ticked(OCCURRENCE_WAIT_CLAUSE, "occurrence"),
    }).toEqual({ hint: FIELDS, hintEnds: true, clauseStarts: true, clause: FIELDS });
  });
});
