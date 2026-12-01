import { describe, expect, it } from "vitest";
import type { HarnessTool, TextTool } from "./harness-tool";
import type { RecordChange, RecordDelivery } from "./change-record";
import type { SiemRow } from "./store/siem";

/**
 * afk's promotion is named apart from afk's rollback wherever a delivery's
 * asker is read out (AFK-9440, W8): `list_deliveries` by its job,
 * `afk_promotion` beside `afk`; the Record of changes Audit exports as
 * History words it, `afk` beside `afk, on a breach`; and the SIEM export's
 * delivery record by its `afk.job`. afk's own call on a person's Accept of
 * a stored Delivery item is named apart from both (AFK-11872): afk, the
 * item and the person, with the job still naming who asked.
 */

process.env.AFK_HOME ??= (await import("node:fs")).mkdtempSync((await import("node:path")).join((await import("node:os")).tmpdir(), "afk-promotion-names-"));

const db = { ...(await import("./store/bound/deliveries")), ...(await import("./store/bound/products")) };
const { deliveryTools } = await import("./tools/delivery");
const { changeHtml } = await import("./change-record-html");
const { rowRecord } = await import("./siem-export");
const { makeRules } = await import("./redaction");

describe("afk's promotion, named apart from its rollback", () => {
  it("is job `afk_promotion` on list_deliveries, and afk's rollback stays `afk`", async () => {
    const p = await db.createProduct(`promotion names ${Math.random().toString(36).slice(2)}`);
    await db.putDeliveryTarget(p.id, "prd", { kind: "helm", repo: "deploy", script: "deploy/install.sh", context: "fixture", credential: "unused", health: null });
    const rec = (job: string, version: string) => db.recordEvaluation({ productId: p.id, target: "prd", version, changes: [], changeText: "", pins: {}, sessionId: null, job });
    const promoted = await rec("afk_promotion", "a".repeat(40));
    const rolled = await rec("afk", "b".repeat(40));
    const tools: HarnessTool[] = deliveryTools({ productId: p.id, sessionId: "sess-ops", approve: async () => ({ approved: true }) });
    const list = tools.find((t) => t.name === "list_deliveries") as TextTool;
    const rows = (JSON.parse(await list.run({} as never)) as { deliveries: { delivery: string; job: string | null }[] }).deliveries;
    expect(rows.find((r) => r.delivery === promoted.id)?.job).toBe("afk_promotion");
    expect(rows.find((r) => r.delivery === rolled.id)?.job).toBe("afk");
  });

  it("is asked by `afk` in the Record of changes, and afk's rollback by `afk, on a breach`", () => {
    const delivered = (job: string): RecordDelivery => ({ target: "prd", by: "repo", id: job === "afk" ? "d-rollback" : "d-promotion", version: "c".repeat(40), deliveredAt: "2026-11-23T10:00:00.000Z", job, sessionId: null, what: null, judgement: null, confirmedAt: null, acceptedAt: null, acceptedBy: null, accepted: false, madeOnItem: null, evidence: [], releaseVerify: null });
    const change = {
      ref: "AFK-1",
      repo: "deploy",
      landedInMonth: true,
      deliveredInMonth: true,
      todo: null,
      landing: { id: "l1", branch: "b", headSha: "d".repeat(40), landedSha: "d".repeat(40), askedAt: "2026-11-23T09:00:00.000Z", landedAt: "2026-11-23T09:10:00.000Z", sessionId: null },
      licensedBy: null,
      decisions: [],
      checks: [],
      verify: { passed: null, rounds: [] },
      deliveries: [delivered("afk_promotion"), delivered("afk")],
    } as unknown as RecordChange;
    const html = changeHtml(change);
    expect(html).toContain("<tr><th>Asked by</th><td>afk · session —</td></tr>");
    expect(html).toContain("<tr><th>Asked by</th><td>afk, on a breach · session —</td></tr>");
    expect(html).not.toContain("afk_promotion");
  });

  it("carries its job on the SIEM export's delivery record", () => {
    const row = (job: string): SiemRow => ({ seq: 1, sink: null, stream: "delivery", sessionId: null, clientId: "c", productId: "p", eventSeq: null, eventAt: null, record: { state: "delivered", target: "prd", version: "e".repeat(40), job, finishedAt: "2026-11-23T10:00:00.000Z" }, at: "2026-11-23T10:00:00.000Z" });
    const job = (r: ReturnType<typeof rowRecord>) => r.attributes.find((a) => a.key === "afk.job")?.value;
    expect(job(rowRecord(row("afk_promotion"), undefined, makeRules([])))).toEqual({ stringValue: "afk_promotion" });
    expect(job(rowRecord(row("afk"), undefined, makeRules([])))).toEqual({ stringValue: "afk" });
  });
});

describe("afk's own call on an accepted Delivery item, named apart from its promotion and rollback (AFK-11872)", () => {
  const ITEM = "0f1e2d3c-4b5a-4968-8778-695a4b3c2d1e";
  const LEE = { id: "p-lee", name: "Lee Hart" };

  it("is made by afk on the SIEM export's delivery record, with the item and the person, and its job names who asked", () => {
    const row = (record: Record<string, unknown>): SiemRow => ({ seq: 1, sink: null, stream: "delivery", sessionId: "sess-ops", clientId: "c", productId: "p", eventSeq: null, eventAt: null, record: { state: "running", target: "prd", version: "e".repeat(40), job: "ops_manager", ...record }, at: "2026-11-23T10:00:00.000Z" });
    const attrs = (r: ReturnType<typeof rowRecord>) => Object.fromEntries(r.attributes.filter((a) => a.key === "afk.job" || a.key.startsWith("afk.delivery.made") || a.key === "afk.delivery.item" || a.key.startsWith("afk.person.")).map((a) => [a.key, a.value]));
    expect(attrs(rowRecord(row({ madeOnItem: ITEM, confirmedBy: null, acceptedBy: LEE }), undefined, makeRules([])))).toEqual({
      "afk.job": { stringValue: "ops_manager" },
      "afk.delivery.made_by": { stringValue: "afk" },
      "afk.delivery.item": { stringValue: ITEM },
      "afk.person.id": { stringValue: "p-lee" },
      "afk.person.name": { stringValue: "Lee Hart" },
    });
    // The session's own call, and afk's promotion and rollback, carry none of them.
    expect(attrs(rowRecord(row({ madeOnItem: null, confirmedBy: "sess-ops", acceptedBy: LEE }), undefined, makeRules([])))).toEqual({ "afk.job": { stringValue: "ops_manager" } });
    expect(attrs(rowRecord(row({ job: "afk_promotion", madeOnItem: null }), undefined, makeRules([])))).toEqual({ "afk.job": { stringValue: "afk_promotion" } });
    expect(attrs(rowRecord(row({ job: "afk", madeOnItem: null }), undefined, makeRules([])))).toEqual({ "afk.job": { stringValue: "afk" } });
  });

  it("is asked by afk on the item and its accepter in the Record of changes", () => {
    const delivered = (o: Partial<RecordDelivery>): RecordDelivery => ({ target: "prd", by: "repo", id: "d-item", version: "c".repeat(40), deliveredAt: "2026-11-23T10:00:00.000Z", job: "ops_manager", sessionId: "sess-ops", what: null, judgement: null, confirmedAt: null, acceptedAt: "2026-11-23T09:00:00.000Z", acceptedBy: "Lee Hart", accepted: true, madeOnItem: ITEM, evidence: [], releaseVerify: null, ...o });
    const change = { ref: "AFK-1", repo: "deploy", landedInMonth: true, deliveredInMonth: true, todo: null, landing: { id: "l1", branch: "b", headSha: "d".repeat(40), landedSha: "d".repeat(40), askedAt: "2026-11-23T09:00:00.000Z", landedAt: "2026-11-23T09:10:00.000Z", sessionId: null }, licensedBy: null, decisions: [], checks: [], verify: { passed: null, rounds: [] }, deliveries: [delivered({}), delivered({ id: "d-own", madeOnItem: null })] } as unknown as RecordChange;
    const html = changeHtml(change);
    expect(html).toContain("<tr><th>Asked by</th><td>afk, on a Delivery item Lee Hart accepted (0f1e2d3c), asked by the ops manager · session sess-ops</td></tr>");
    expect(html).toContain("<tr><th>Asked by</th><td>the ops manager, approved by Lee Hart · session sess-ops</td></tr>");
  });
});
