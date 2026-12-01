import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { DeliveryState } from "../domain/declared-tools";
import type { DeliveryTarget } from "../domain/releases";
import { parseOpsSchedule } from "../ops-schedule";

/**
 * The delivery gates ask the store for the row they judge (AFK-8983): each
 * test seeds a target's record past the count its gate once read, with the
 * row it wants oldest, and shows the gate still finds it.
 */
const { connection } = await import("../store/bound/connection");
const { createProduct } = await import("../store/bound/products");
const { listDeliveries } = await import("../store/bound/deliveries");
const { deliveredOn, ranOn, watchedOn } = await import("./chain");
const { rollbackFactsOf } = await import("./gate");
const { acceptedRetries, migrationEvidence } = await import("./deliver");
const { candidateOn, runsPast, takenBy } = await import("./staging");
const { callsEndedSince, matesEndedSince, stagingHold, stepRecord } = await import("./candidates");
const { openPromotion, IN_FLIGHT_MS } = await import("./hosted");
const { judgementReads } = await import("./chain");
const { putDeliveryChain } = await import("../store/bound/chains");

const T0 = Date.parse("2026-11-01T00:00:00.000Z");
const at = (min: number) => new Date(T0 + min * 60_000).toISOString();

async function product() {
  return createProduct(`record reads ${randomUUID().slice(0, 8)}`);
}

/** One delivery row, evaluated at minute `min` and, unless it is still open, finished a minute later. */
async function delivery(productId: string, target: string, version: string, state: DeliveryState, min: number, more: { job?: string; acceptedAt?: string } = {}) {
  const open = state === "evaluated" || state === "running";
  await connection.db
    .prepare(
      `INSERT INTO deliveries (id, product_id, target, version, state, changes, change_text, job, created_at, confirmed_at, finished_at, accepted_at)
       VALUES (?, ?, ?, ?, ?, '[]', '', ?, ?, ?, ?, ?)`,
    )
    .run(randomUUID(), productId, target, version, state, more.job ?? "ops_manager", at(min), state === "delivered" ? at(min) : null, open ? null : at(min + 1), more.acceptedAt ?? null);
}

/** One tool call on `step`, started at minute `min` and ended a minute later. */
async function call(productId: string, tool: string, step: string, min: number, state = "ok") {
  const id = randomUUID();
  await connection.db
    .prepare("INSERT INTO tool_calls (id, product_id, tool, step, args, command, state, started_at, ended_at) VALUES (?, ?, ?, ?, '{}', '[]', ?, ?, ?)")
    .run(id, productId, tool, step, state, at(min), at(min + 1));
  return id;
}

/** `count` rows on `target` after minute `from`, each a delivery of another version, newest last. */
async function crowd(productId: string, target: string, from: number, count: number, state: DeliveryState = "failed") {
  for (let i = 1; i <= count; i++) await delivery(productId, target, `other-${i}`, state, from + i * 2);
}

describe("a target's record read past the count its gate once read", () => {
  it("finds the step before's delivery of a version behind a hundred others (chain.ts's step gate, kubernetes.ts, hosted.ts)", async () => {
    const p = await product();
    await delivery(p.id, "stg", "v1", "delivered", 0);
    await crowd(p.id, "stg", 0, 101);
    expect((await ranOn(p.id, "stg", "v1")).map((d) => d.version)).toEqual(["v1"]);
    expect(await ranOn(p.id, "stg", "v0")).toEqual([]);
  });

  it("reads the watch on the step before however much came after it (chain.ts's watched gate)", async () => {
    const p = await product();
    await delivery(p.id, "stg", "v1", "delivered", 0);
    await crowd(p.id, "stg", 100, 101);
    expect((await watchedOn(p.id, "stg", "v1", 60 * 60_000)).map((d) => d.version)).toEqual(["v1"]);
    // A delivery that finished inside the watch cuts it, and is read beside it.
    await delivery(p.id, "stg", "v2", "delivered", 20);
    expect((await watchedOn(p.id, "stg", "v1", 60 * 60_000)).map((d) => d.version)).toEqual(["v2", "v1"]);
  });

  it("reads a rollback and the version it goes back to behind a hundred failed deliveries (gate.ts's rollbackFactsOf)", async () => {
    const p = await product();
    await delivery(p.id, "prd", "v1", "delivered", 0);
    await delivery(p.id, "prd", "v2", "delivered", 4);
    await delivery(p.id, "prd", "v2", "delivered", 6);
    await delivery(p.id, "prd", "v3", "delivered", 8);
    await crowd(p.id, "prd", 10, 101);
    const ancestor = async (a: string, b: string) => a < b;
    const back = await rollbackFactsOf(deliveredOn(p.id, "prd"), "v1", ancestor);
    expect(back).toMatchObject({ over: { version: "v3" }, before: "v2" });
    // v2 was redelivered, so what ran just before it is v1.
    const over = (await listDeliveries(p.id, { target: "prd", state: "delivered", version: "v2", limit: 1 }))[0];
    expect((await deliveredOn(p.id, "prd")({ before: over.createdAt, notVersion: "v2" }))?.version).toBe("v1");
  });

  it("finds a migration's backup and rehearsal behind two hundred calls of other tools (deliver.ts's migrationEvidence)", async () => {
    const p = await product();
    await call(p.id, "backup", "prd", 0);
    await call(p.id, "rehearse", "prd", 1);
    for (let i = 0; i < 201; i++) await call(p.id, "other", "prd", 2 + i / 100);
    const target = { name: "prd", spec: { kind: "kubernetes", migrations: { backup: "backup", rehearsal: "rehearse" } } } as unknown as DeliveryTarget;
    const schedule = parseOpsSchedule("```ops-schedule\nrehearsal: 7d\n```\n")!.schedule;
    const items = [{ adapter: "migration", what: "0042_drop_orders", where: "prd", from: "exists", to: "delete", destructive: true }] as never;
    expect(await migrationEvidence(p as never, target, { items, pins: {} }, schedule, new Date(T0 + 60 * 60_000))).toBeNull();
    expect(await migrationEvidence(p as never, { ...target, name: "stg" }, { items, pins: {} }, schedule, new Date(T0 + 60 * 60_000))).toMatch(/no `backup` has passed/);
  });

  it("finds a retry's accepted card behind fifty other deliveries since the last one delivered (deliver.ts's acceptedRetries)", async () => {
    const p = await product();
    await delivery(p.id, "prd", "v0", "delivered", 0);
    await delivery(p.id, "prd", "v1", "failed", 2, { acceptedAt: at(3) });
    await crowd(p.id, "prd", 4, 51);
    const retries = await acceptedRetries(p.id, "prd", { id: "now", version: "v1" }, new Date(T0 + 24 * 60 * 60_000));
    expect(retries.map((d) => d.version)).toEqual(["v1"]);
    // Something delivered since spends the Accept.
    await delivery(p.id, "prd", "v9", "delivered", 300);
    expect(await acceptedRetries(p.id, "prd", { id: "now", version: "v1" }, new Date(T0 + 24 * 60 * 60_000))).toEqual([]);
  });

  it("finds staging's candidate and whether the next step took it behind twenty others (staging.ts)", async () => {
    const p = await product();
    await delivery(p.id, "stg", "v1", "delivered", 0);
    await crowd(p.id, "stg", 0, 21);
    expect((await candidateOn(p.id, "stg"))?.version).toBe("v1");
    await delivery(p.id, "prd", "v1", "delivered", 50);
    await crowd(p.id, "prd", 50, 21, "refused");
    const never = async () => false;
    expect(await takenBy(p.id, "prd", { version: "v1" }, never)).toBe(true);
    expect(await takenBy(p.id, "prd", { version: "v2" }, never)).toBe(false);
    expect(await runsPast(p.id, "prd", "v0", async (a, b) => a < b)).toBe(true);
    const step = { chain: { repo: "infra" }, staging: { name: "stg" }, next: "prd" } as never;
    expect(await stagingHold({ ...p, slug: p.slug } as never, step, never)).toMatchObject({ free: true, candidate: { version: "v1" } });
    // A delivery running there holds staging, however old the candidate.
    await delivery(p.id, "stg", "v3", "running", 200);
    expect(await candidateOn(p.id, "stg")).toBeNull();
  });

  it("reads a hosted product's open promotion behind twenty other deliveries, and not an evaluation past IN_FLIGHT_MS (hosted.ts)", async () => {
    const p = await product();
    await delivery(p.id, "prd", "v1", "running", 0);
    await crowd(p.id, "prd", 0, 21);
    const now = new Date(T0 + 120 * 60_000);
    expect((await openPromotion(p.id, "prd", now))?.version).toBe("v1");
    const q = await product();
    // Evaluated 50 minutes before `now`, under IN_FLIGHT_MS, behind 21 failed deliveries since.
    await delivery(q.id, "prd", "fresh", "evaluated", 70);
    await crowd(q.id, "prd", 70, 21);
    expect((await openPromotion(q.id, "prd", now))?.version).toBe("fresh");
    // One evaluated past IN_FLIGHT_MS is abandoned, and holds nothing.
    expect(await openPromotion(q.id, "prd", new Date(T0 + 70 * 60_000 + IN_FLIGHT_MS))).toBeUndefined();
  });

  it("reads what a promotion's step did with the version behind fifty others (candidates.ts's promotions)", async () => {
    const p = await product();
    await delivery(p.id, "prd", "v1", "declined", 0);
    await crowd(p.id, "prd", 0, 51);
    expect((await stepRecord(p.id, "prd", "v1")).map((d) => d.state)).toEqual(["declined"]);
    await delivery(p.id, "prd", "v9", "running", 300);
    expect((await stepRecord(p.id, "prd", "v1")).map((d) => d.state)).toEqual(["running", "declined"]);
  });

  it("reads a mate's ended delivery and a call on the step behind the counts rearmedAt once read (candidates.ts)", async () => {
    const p = await product();
    await delivery(p.id, "mate", "m1", "delivered", 10);
    // An evaluation that failed before it ran held nothing, so it re-arms nothing (AFK-9048).
    await delivery(p.id, "mate", "m2", "failed", 20);
    await crowd(p.id, "mate", 0, 11, "running");
    expect(await matesEndedSince(p.id, ["mate"], at(5))).toEqual([at(11)]);
    expect(await matesEndedSince(p.id, ["mate"], at(12))).toEqual([]);
    await call(p.id, "restart", "prd", 10);
    for (let i = 0; i < 51; i++) await call(p.id, "restart", "stg", 20 + i);
    expect(await callsEndedSince(p.id, "prd", at(5))).toEqual([at(11)]);
  });

  it("stamps the step before's delivery of the version and the step's passing call behind a hundred others (chain.ts's judgementReads)", async () => {
    const p = await product();
    await putDeliveryChain(p.id, "infra", { artefact: "infrastructure", steps: [{ target: "stg", gates: [] }, { target: "prd", gates: [{ gate: "tool", tool: "backup" }] }] } as never, "infra", "0".repeat(40));
    await delivery(p.id, "stg", "v1", "delivered", 0);
    await crowd(p.id, "stg", 0, 101);
    const passed = await call(p.id, "backup", "prd", 1);
    for (let i = 0; i < 101; i++) await call(p.id, "backup", "stg", 2 + i);
    const ran = (await ranOn(p.id, "stg", "v1"))[0];
    const j = { chain: { name: "infra" }, evidence: [], ranges: [], checksFrom: "0".repeat(40) } as never;
    const stamp = await judgementReads({ product: p as never, target: { name: "prd" } as never, version: "v1" }, j);
    expect(stamp).toContain(ran.id);
    expect(stamp).toContain(passed);
    // A later delivery to the step before moves it, as it could cut a watch.
    await delivery(p.id, "stg", "v2", "delivered", 400);
    expect(await judgementReads({ product: p as never, target: { name: "prd" } as never, version: "v1" }, j)).not.toBe(stamp);
  });
});
