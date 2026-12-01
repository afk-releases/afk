import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { DeliveryState } from "./domain/declared-tools";

/**
 * The holds and wakes ask the store for the rows they judge (AFK-8983):
 * each test seeds past the count its read once took, with the row it wants
 * oldest, and shows the read still finds it.
 */
const { connection } = await import("./store/bound/connection");
const { createProduct } = await import("./store/bound/products");
const { passedReviewsEndingIn } = await import("./store/bound/range-cover");
const { failedReviewsWithFixes } = await import("./store/bound/range-reviews");
const { failedRecordingsSince } = await import("./store/bound/journey-recordings");
const { holds } = await import("./target-holds");
const { judgeReleaseHold } = await import("./release-hold");
const { evaluatedDeliveries, listDeliveries } = await import("./store/bound/deliveries");

const T0 = Date.parse("2026-11-01T00:00:00.000Z");
const at = (min: number) => new Date(T0 + min * 60_000).toISOString();
const sql = (text: string, ...args: unknown[]) => connection.db.prepare(text).run(...args);
const product = () => createProduct(`holds reads ${randomUUID().slice(0, 8)}`);

async function delivery(productId: string, target: string, version: string, state: DeliveryState, min: number) {
  await sql(
    "INSERT INTO deliveries (id, product_id, target, version, state, changes, change_text, created_at, finished_at) VALUES (?, ?, ?, ?, ?, '[]', '', ?, ?)",
    randomUUID(), productId, target, version, state, at(min), state === "running" || state === "evaluated" ? null : at(min + 1),
  );
}

async function call(productId: string, step: string, state: string, min: number) {
  const id = randomUUID();
  await sql(
    "INSERT INTO tool_calls (id, product_id, tool, step, args, command, state, started_at, ended_at) VALUES (?, ?, 'restart', ?, '{}', '[]', ?, ?, ?)",
    id, productId, step, state, at(min), state === "running" ? null : at(min + 1),
  );
  return id;
}

async function review(productId: string, repo: string, to: string, state: string, min: number, fixes: string[] = []) {
  await sql(
    "INSERT INTO range_reviews (id, product_id, chain, target, ranges, state, fix_todos, created_at) VALUES (?, ?, 'c', 't', ?::jsonb, ?, ?::jsonb, ?)",
    randomUUID(), productId, JSON.stringify([{ repo, from: "a", to, commits: 1 }]), state, JSON.stringify(fixes), at(min),
  );
}

describe("the holds and wakes, past the counts they once read", () => {
  it("holds a target on a call still running behind fifty calls since (target-holds.ts)", async () => {
    const p = await product();
    const running = await call(p.id, "prd", "running", 0);
    for (let i = 0; i < 51; i++) await call(p.id, "stg", "ok", 1 + i);
    expect((await holds(p, "prd", { running: [] })).filter((h) => h.why === "tool").map((h) => h.id)).toEqual([running]);
    expect((await holds(p, "prd", { running: [], exceptToolCall: running })).filter((h) => h.why === "tool")).toEqual([]);
  });

  it("reads what lifts a hold on a delivery behind twenty since it was set, and the first of them (release-hold.ts)", async () => {
    const p = await product();
    const setAt = at(0);
    await delivery(p.id, "hub", "v1", "delivered", 5);
    await delivery(p.id, "hub", "v2", "delivered", 9);
    for (let i = 0; i < 21; i++) await delivery(p.id, "hub", `f${i}`, "failed", 20 + i);
    const hold = { until: { kind: "delivered" as const, target: "hub" }, why: "Held.", setAt, setBy: null };
    const r = await judgeReleaseHold(p.id, hold, T0 + 120 * 60_000, { todosByRefs: async () => new Map(), landedOfRef: async () => [], listDeliveries });
    expect(r.lifted).toMatchObject({ as: "delivered", at: at(6) });
    // A delivery before the hold was set lifts nothing.
    const later = await judgeReleaseHold(p.id, { ...hold, setAt: at(200) }, T0 + 220 * 60_000, { todosByRefs: async () => new Map(), landedOfRef: async () => [], listDeliveries });
    expect(later.lifted).toBeNull();
  });

  it("reads a passed review ending deep in a release's range in one statement (releases.ts)", async () => {
    const p = await product();
    await review(p.id, "afk", "sha-300", "passed", 0);
    for (let i = 0; i < 5; i++) await review(p.id, "afk", `sha-${i}`, "failed", 1 + i);
    const tos = Array.from({ length: 301 }, (_, i) => `sha-${i}`);
    expect((await passedReviewsEndingIn(p.id, "afk", tos)).map((r) => r.ranges[0].to)).toEqual(["sha-300"]);
    expect(await passedReviewsEndingIn(p.id, "other", tos)).toEqual([]);
  });

  it("reads failed reviews with fixes of a repo since a range's start, behind fifty of others (range-review.ts)", async () => {
    const p = await product();
    await review(p.id, "afk", "x", "failed", 10, ["AFK-1"]);
    await review(p.id, "afk", "old", "failed", 0, ["AFK-2"]);
    for (let i = 0; i < 51; i++) await review(p.id, "deploy", `d${i}`, "failed", 20 + i, ["AFK-3"]);
    expect((await failedReviewsWithFixes(p.id, { repos: ["afk"], since: at(5) })).map((r) => r.fixTodos)).toEqual([["AFK-1"]]);
    expect((await failedReviewsWithFixes(p.id, { repos: ["afk"], since: null })).length).toBe(2);
  });

  it("reads a journey's failures since a fix was filed behind two hundred recordings (journey-fix-todos.ts)", async () => {
    const p = await product();
    const journey = randomUUID();
    await sql("INSERT INTO journeys (id, ref, product_id, title, why) VALUES (?, ?, ?, 'A journey', 'Why.')", journey, `J-${journey.slice(0, 6)}`, p.id);
    const rec = (state: string, min: number) =>
      sql("INSERT INTO journey_recordings (id, journey_id, repo_name, state, sha, changed_at, ended_at) VALUES (?, ?, 'afk', ?, 'abc', ?, ?)", randomUUID(), journey, state, at(min), at(min));
    await rec("failed", 10);
    await rec("failed", 0);
    for (let i = 0; i < 201; i++) await rec("recorded", 20 + i);
    expect((await failedRecordingsSince(journey, at(5))).map((r) => r.endedAt)).toEqual([at(10)]);
  });

  it("reads the ops manager's evaluation behind a hundred deliveries, and a delivery since a landing behind fifty (proposed-deliveries.ts)", async () => {
    const p = await product();
    await sql(
      "INSERT INTO deliveries (id, product_id, target, version, state, changes, change_text, job, created_at) VALUES (?, ?, 'prd', 'v1', 'evaluated', '[]', '', 'ops_manager', ?)",
      randomUUID(), p.id, at(0),
    );
    await delivery(p.id, "stg", "v1", "delivered", 2);
    for (let i = 0; i < 101; i++) await delivery(p.id, "stg", `f${i}`, "failed", 4 + i);
    // confirmDue's read: every evaluation still waiting, however old.
    expect((await evaluatedDeliveries(p.id)).filter((d) => d.job === "ops_manager").map((d) => d.version)).toEqual(["v1"]);
    // deliveredSince's read: what delivered since a landing at minute 1.
    expect((await listDeliveries(p.id, { target: "stg", state: "delivered", since: at(1), limit: null })).map((d) => d.version)).toEqual(["v1"]);
  });
});
