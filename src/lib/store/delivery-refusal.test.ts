import { afterEach, describe, expect, it } from "vitest";
import { evaluatedDeliveries, getDelivery, recordEvaluation, recordRefusal, updateDelivery } from "./bound/deliveries";
import { createProduct } from "./bound/products";
import { deleteSetting, setSetting } from "./bound/settings";
import { clearSiemSink, unroutedSiem } from "./bound/siem";
import { SIEM_KEY_PREFIX } from "./siem";

/** A refusal on the record beside whatever stands on its target (AFK-15292). */

const SINK = "all";
afterEach(async () => {
  await deleteSetting(`${SIEM_KEY_PREFIX}${SINK}`);
  await clearSiemSink(SINK);
});

const refusal = (productId: string) => ({ productId, target: "prd", version: "b".repeat(40), changeText: "(not evaluated)", job: "afk_promotion", what: "afk's promotion", judgement: "prd is held" });

describe("a refusal recorded before anything was evaluated", () => {
  it("is one refused delivery, ended as it is written, and leaves the target's evaluation standing", async () => {
    const p = await createProduct("refusal beside an evaluation");
    const standing = await recordEvaluation({ productId: p.id, target: "prd", version: "a".repeat(40), changes: [], changeText: "~ a change", pins: {}, sessionId: "s-ops", job: "ops_manager" });
    const d = await recordRefusal(refusal(p.id));
    expect(await getDelivery(d.id)).toMatchObject({ ...refusal(p.id), state: "refused", changes: [], pins: {}, evidence: [], sessionId: null, confirmedAt: null, finishedAt: d.createdAt });
    expect(await evaluatedDeliveries(p.id)).toEqual([standing]);
  });

  it("queues one delivery record for the SIEM export while a sink is on, saying it was refused", async () => {
    const p = await createProduct("refusal exported");
    await setSetting(`${SIEM_KEY_PREFIX}${SINK}`, "{}");
    const d = await recordRefusal(refusal(p.id));
    const queued = (await unroutedSiem(100)).filter((r) => r.productId === p.id);
    expect(queued).toMatchObject([{ stream: "delivery", sessionId: null, record: { id: d.id, state: "refused", target: "prd", judgement: "prd is held", job: "afk_promotion" } }]);
  });

  it("queues one for each move of a delivery's state besides, and none for a patch that leaves it", async () => {
    const p = await createProduct("delivery moves exported");
    await setSetting(`${SIEM_KEY_PREFIX}${SINK}`, "{}");
    const d = await recordEvaluation({ productId: p.id, target: "prd", version: "a".repeat(40), changes: [], changeText: "~ a change", pins: {}, sessionId: "s-ops", job: "ops_manager" });
    await updateDelivery(d.id, { what: "the next release" });
    await updateDelivery(d.id, { state: "running" });
    const queued = (await unroutedSiem(100)).filter((r) => r.productId === p.id);
    expect(queued).toMatchObject([{ stream: "delivery", sessionId: "s-ops", record: { id: d.id, state: "running", what: "the next release" } }]);
  });
});
