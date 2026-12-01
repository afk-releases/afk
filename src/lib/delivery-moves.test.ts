import { describe, expect, it, vi } from "vitest";

/**
 * Deployments' moves (AFK-5512, its Verify's F1 and F2): each target's
 * newest deliveries, the newest across them first, read with only the
 * columns a move shows, the judgement and output cut short, so a delivery
 * whose change set runs to megabytes costs the look nothing.
 */
vi.hoisted(() => {
  const fs = require("node:fs");
  const p = require("node:path");
  process.env.AFK_HOME = fs.mkdtempSync(p.join(require("node:os").tmpdir(), "afk-delivery-moves-"));
});

const db = { ...(await import("./store/bound/deliveries")), ...(await import("./store/bound/products")) };
const { MOVE_TEXT_CHARS } = await import("./domain/declared-tools");
const { moverWords } = await import("./mover-words");

const tick = () => new Promise((r) => setTimeout(r, 3));
const evaluate = async (productId: string, target: string, version: string) => {
  await tick();
  return db.recordEvaluation({ productId, target, version, changes: [{ kind: "x".repeat(50_000) } as never], changeText: "~".repeat(50_000), pins: {}, sessionId: null, job: "ops_manager" });
};

describe("deliveryMovesOf", () => {
  it("reads each target's newest moves, newest first across them, without the change set", async () => {
    const p = (await db.createProduct(`moves ${Math.random().toString(36).slice(2)}`)).id;
    const a1 = await evaluate(p, "a", "a".repeat(40));
    const b1 = await evaluate(p, "b", "b".repeat(40));
    const a2 = await evaluate(p, "a", "c".repeat(40));
    await db.updateDelivery(a2.id, { state: "failed", judgement: `${"j".repeat(MOVE_TEXT_CHARS + 50)}`, output: "first line\nsecond", finishedAt: new Date().toISOString() });
    await evaluate(p, "other", "d".repeat(40));

    const moves = await db.deliveryMovesOf([{ productId: p, target: "a" }, { productId: p, target: "b" }], 10);
    expect(moves.map((m) => m.id)).toEqual([a2.id, b1.id, a1.id]);
    expect(moves[0]).toMatchObject({ productId: p, target: "a", state: "failed", job: "ops_manager", output: "first line\nsecond" });
    expect(moves[0].judgement).toHaveLength(MOVE_TEXT_CHARS);
    expect(moves[0]).not.toHaveProperty("changes");
    expect(moves[0]).not.toHaveProperty("changeText");
    expect(moves[0]).not.toHaveProperty("evidence");

    // `per` caps each target, `limit` the whole.
    expect((await db.deliveryMovesOf([{ productId: p, target: "a" }, { productId: p, target: "b" }], 1)).map((m) => m.id)).toEqual([a2.id, b1.id]);
    expect((await db.deliveryMovesOf([{ productId: p, target: "a" }, { productId: p, target: "b" }], 10, 2)).map((m) => m.id)).toEqual([a2.id, b1.id]);
    expect(await db.deliveryMovesOf([], 10)).toEqual([]);
  });

  it("names each role whose approval the whole judgement records, a clause past the cut included (AFK-11460)", async () => {
    const p = (await db.createProduct(`moves ${Math.random().toString(36).slice(2)}`)).id;
    const long = await db.recordEvaluation({ productId: p, target: "a", version: "a".repeat(40), changes: [], changeText: "", pins: {}, sessionId: null, job: "afk_promotion" });
    // As the gate writes it, the policy's reasoning running past the cut before the role's clause.
    const judgement = `Acme's accepted Ops policy: ${"r".repeat(MOVE_TEXT_CHARS + 400)}; approved by the Security lead: Delivery`;
    await db.updateDelivery(long.id, { state: "delivered", judgement, finishedAt: new Date().toISOString() });
    const none = await evaluate(p, "a", "b".repeat(40));
    await db.updateDelivery(none.id, { state: "delivered", judgement: "deliver: a by ops_manager", finishedAt: new Date().toISOString() });

    const moves = await db.deliveryMovesOf([{ productId: p, target: "a" }], 10);
    expect(moves.map((m) => [m.id, m.approvedBy])).toEqual([[none.id, []], [long.id, ["the Security lead"]]]);
    expect(moves[1].judgement).toHaveLength(MOVE_TEXT_CHARS);
    expect(moves[1].judgement).not.toContain("approved by");
    expect(moverWords({ ...moves[1], accepter: "Lee Hart" })).toBe("afk, approved by the Security lead and Lee Hart");
  });

  it("says whether a chain step's delivered move recorded a rollback line, and only for a target marked chained (AFK-6661)", async () => {
    const p = (await db.createProduct(`moves ${Math.random().toString(36).slice(2)}`)).id;
    const done = (id: string, evidence: { key: string; label: string; met: boolean; overridable: boolean }[], over: { state?: "delivered" | "failed" } = {}) =>
      db.updateDelivery(id, { state: over.state ?? "delivered", evidence, finishedAt: new Date().toISOString() });
    const line = { key: "rollback", label: "a rollback to bbbbbbb", met: true, overridable: true };
    const step = { key: "step", label: "stg ran it", met: true, overridable: false };
    const ahead = await evaluate(p, "prd", "a".repeat(40));
    await done(ahead.id, [step]);
    const back = await evaluate(p, "prd", "b".repeat(40));
    await done(back.id, [step, line]);
    const failed = await evaluate(p, "prd", "c".repeat(40));
    await done(failed.id, [line], { state: "failed" });
    const loose = await evaluate(p, "loose", "d".repeat(40));
    await done(loose.id, [line]);

    const moves = await db.deliveryMovesOf([{ productId: p, target: "prd", chained: true }, { productId: p, target: "loose" }], 10);
    expect(moves.map((m) => [m.target, m.state, m.rollback])).toEqual([
      ["loose", "delivered", undefined],
      ["prd", "failed", false],
      ["prd", "delivered", true],
      ["prd", "delivered", false],
    ]);
    expect(moves[0]).not.toHaveProperty("rollback");
    expect(moves[0]).not.toHaveProperty("evidence");
  });

  it("reads who accepted a move and when, as the confirming call wrote them, and null where nobody did (AFK-9669)", async () => {
    const p = (await db.createProduct(`moves ${Math.random().toString(36).slice(2)}`)).id;
    const plain = await evaluate(p, "prd", "a".repeat(40));
    await db.updateDelivery(plain.id, { state: "delivered", finishedAt: new Date().toISOString() });
    const accepted = await evaluate(p, "prd", "b".repeat(40));
    const at = "2026-11-23T10:00:00.000Z";
    await db.updateDelivery(accepted.id, { state: "running", acceptedAt: at, acceptedBy: { id: "p-lee", name: "Lee Hart" } });
    // A later patch that names no accepter leaves the one written.
    await db.updateDelivery(accepted.id, { state: "delivered", finishedAt: new Date().toISOString() });

    const moves = await db.deliveryMovesOf([{ productId: p, target: "prd" }], 10);
    expect(moves.map((m) => [m.acceptedBy, m.acceptedAt === null ? null : new Date(m.acceptedAt).toISOString()])).toEqual([
      [{ id: "p-lee", name: "Lee Hart" }, at],
      [null, null],
    ]);
    expect((await db.getDelivery(accepted.id))?.acceptedBy).toEqual({ id: "p-lee", name: "Lee Hart" });
  });

  it("reads the stored Delivery item afk's own call rested on, and null on every other move (AFK-11872)", async () => {
    const p = (await db.createProduct(`moves ${Math.random().toString(36).slice(2)}`)).id;
    const own = await evaluate(p, "prd", "a".repeat(40));
    await db.updateDelivery(own.id, { state: "delivered", confirmedBy: "sess-ops", finishedAt: new Date().toISOString() });
    const afks = await evaluate(p, "prd", "b".repeat(40));
    await db.updateDelivery(afks.id, { state: "running", confirmedBy: null, madeOnItem: "item-1", acceptedBy: { id: "p-lee", name: "Lee Hart" } });
    // A later patch that names no item leaves the one written.
    await db.updateDelivery(afks.id, { state: "delivered", finishedAt: new Date().toISOString() });

    const moves = await db.deliveryMovesOf([{ productId: p, target: "prd" }], 10);
    expect(moves.map((m) => m.madeOnItem)).toEqual(["item-1", null]);
    expect(await db.getDelivery(afks.id)).toMatchObject({ madeOnItem: "item-1", confirmedBy: null });
    expect(await db.getDelivery(own.id)).toMatchObject({ madeOnItem: null, confirmedBy: "sess-ops" });
  });
});
