import { describe, expect, it, vi } from "vitest";
import type { Delivery } from "./domain/declared-tools";
import type { HelmTargetSpec } from "./domain/releases";

/**
 * The confirm and Promote wakes wait on an evaluator still mid-turn
 * (AFK-8574): an ops manager that evaluated a delivery and waits out its
 * range review in a foreground sleep is passed over for a grace from the
 * first tick the wake fell due, and the wake goes out once it is idle,
 * ended or past the grace.
 */
vi.hoisted(() => {
  const fs = require("node:fs");
  const p = require("node:path");
  process.env.AFK_HOME = fs.mkdtempSync(p.join(require("node:os").tmpdir(), "afk-evaluator-"));
});

vi.mock("./shell-env", () => ({
  shellEnv: async () => ({ PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "" }),
}));

const db = { ...(await import("./store/bound/deliveries")), ...(await import("./store/bound/products")) };
const { confirmDue, confirmHeld, EVALUATOR_GRACE_MS, waitsOnDeliverer, waitsOnRole } = await import("./proposed-deliveries");

const idle = () => false;
const met = async () => null;
const never = async () => false;
const T0 = Date.parse("2026-11-20T12:10:42Z");

async function world() {
  const p = await db.createProduct(`evaluator ${Math.random().toString(36).slice(2)}`);
  await db.createProductRepo(p.id, "deploy");
  const product = (await db.getProduct(p.id))!;
  const helm: HelmTargetSpec = { kind: "helm", repo: "deploy", script: "deploy/cell/install.sh devsquad", context: "colima", credential: null, health: null, source: { repo: "afk", pin: "afk.commit" } };
  await db.putDeliveryTarget(product.id, "fence", helm);
  const d: Delivery = await db.recordEvaluation({
    productId: product.id,
    target: "fence",
    version: "a".repeat(40),
    changes: [{ adapter: "helm", what: "release", where: "fence", from: "a", to: "b" } as never],
    changeText: "~ release",
    pins: {},
    sessionId: "s-ops",
    job: "ops_manager",
  });
  const states = new Map<string, "mid-turn" | "idle">();
  const at = (ms: number) => ({ midTurn: (id: string) => states.get(id) === "mid-turn", now: T0 + ms });
  const due = async (ms: number) => (await confirmDue(product, { underWay: idle, evidenceNow: met, woken: never }, at(ms))).map((x) => x.id);
  const held = (ms: number) => confirmHeld(product, d.id, idle, at(ms));
  return { d, states, due, held };
}

describe("the confirm and Promote wakes wait on an evaluator still mid-turn (AFK-8574)", () => {
  it("passes over an evaluation while its evaluator is mid-turn within the grace, counted from the first due tick", async () => {
    const w = await world();
    w.states.set("s-ops", "mid-turn");
    expect(await w.due(0)).toEqual([]);
    expect(await w.held(60_000)).toBe(true);
    expect(await w.due(EVALUATOR_GRACE_MS - 1)).toEqual([]);
  });

  it("wakes once the grace is out, the evaluator still mid-turn, and counts again from a later held call", async () => {
    const w = await world();
    w.states.set("s-ops", "mid-turn");
    expect(await w.due(0)).toEqual([]);
    expect(await w.due(EVALUATOR_GRACE_MS)).toEqual([w.d.id]);
    expect(await w.held(EVALUATOR_GRACE_MS)).toBe(false);
    await db.markDeliveryHeld(w.d.id, new Date().toISOString());
    expect(await w.due(EVALUATOR_GRACE_MS + 1)).toEqual([]);
    expect(await w.held(EVALUATOR_GRACE_MS + 2)).toBe(true);
  });

  it("wakes at once while the evaluator is idle", async () => {
    const w = await world();
    w.states.set("s-ops", "idle");
    expect(await w.due(0)).toEqual([w.d.id]);
    expect(await w.held(0)).toBe(false);
  });

  it("wakes at once once the evaluator has ended, even within a grace it began", async () => {
    const w = await world();
    w.states.set("s-ops", "mid-turn");
    expect(await w.due(0)).toEqual([]);
    w.states.delete("s-ops");
    expect(await w.due(60_000)).toEqual([w.d.id]);
    expect(await w.held(60_000)).toBe(false);
  });
});

describe("a Promote on a step nobody has evaluated waits on the session that delivered the step before (AFK-9220)", () => {
  const step = (version: string) => ({ target: "hub-infra", version: version.repeat(40), deliveredBy: "s-ops" });
  const at = (states: Map<string, "mid-turn" | "idle">) => (id: string) => states.get(id) === "mid-turn";

  it("passes over the step while its deliverer is mid-turn within the grace, counted from the first due tick, and wakes once it is out", () => {
    const states = new Map([["s-ops", "mid-turn" as const]]);
    const p = step("1");
    expect(waitsOnDeliverer(p, at(states), T0)).toBe(true);
    expect(waitsOnDeliverer(p, at(states), T0 + EVALUATOR_GRACE_MS - 1)).toBe(true);
    expect(waitsOnDeliverer(p, at(states), T0 + EVALUATOR_GRACE_MS)).toBe(false);
    // The next version is a grace of its own.
    expect(waitsOnDeliverer(step("2"), at(states), T0 + EVALUATOR_GRACE_MS)).toBe(true);
  });

  it("wakes at once while the deliverer is idle, or where no session delivered it", () => {
    const states = new Map([["s-ops", "idle" as const]]);
    expect(waitsOnDeliverer(step("3"), at(states), T0)).toBe(false);
    expect(waitsOnDeliverer({ ...step("3"), deliveredBy: null }, () => true, T0)).toBe(false);
  });

  it("wakes at once once the deliverer has ended, even within a grace it began", () => {
    const states = new Map<string, "mid-turn" | "idle">([["s-ops", "mid-turn"]]);
    const p = step("4");
    expect(waitsOnDeliverer(p, at(states), T0)).toBe(true);
    states.delete("s-ops");
    expect(waitsOnDeliverer(p, at(states), T0 + 60_000)).toBe(false);
  });
});

describe("a prepare wake waits on an ops manager past the warm ceiling and mid-turn (AFK-9327)", () => {
  const full = (midTurn: boolean) => ({ hears: false, midTurn });

  it("passes over the build while every live session is full and one is mid-turn, counted from the first due tick, and wakes once the grace is out", () => {
    // Wake 1184's case: one session mid-turn on another build's wake, past the ceiling.
    const lives = [full(true)];
    expect(waitsOnRole("build-1", lives, T0)).toBe(true);
    expect(waitsOnRole("build-1", [full(false), full(true)], T0 + EVALUATOR_GRACE_MS - 1)).toBe(true);
    expect(waitsOnRole("build-1", lives, T0 + EVALUATOR_GRACE_MS)).toBe(false);
    // The next build is a grace of its own.
    expect(waitsOnRole("build-2", lives, T0 + EVALUATOR_GRACE_MS)).toBe(true);
  });

  it("wakes at once while every live session is idle", () => {
    expect(waitsOnRole("build-3", [full(false)], T0)).toBe(false);
  });

  it("wakes at once once the session has ended, even within a grace it began", () => {
    expect(waitsOnRole("build-4", [full(true)], T0)).toBe(true);
    expect(waitsOnRole("build-4", [], T0 + 60_000)).toBe(false);
  });

  it("waits on nothing where a live session hears for the role, since the door tells it", () => {
    expect(waitsOnRole("build-5", [full(true), { hears: true, midTurn: false }], T0)).toBe(false);
    expect(waitsOnRole("build-5", [{ hears: true, midTurn: true }], T0)).toBe(false);
  });
});
