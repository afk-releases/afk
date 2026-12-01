import { describe, expect, it, vi } from "vitest";

/**
 * afk's call on an accepted Delivery item (AFK-11137) end to end, on the
 * store and `deliver.ts`'s real confirming call against the Terraform Cloud
 * stub (`delivery-testing.ts`): an item a session's turn stored, accepted by
 * a person, delivered at the next tick with no session; one whose evidence
 * is unmet left evaluated with its Accept unspent; and the session's own
 * identical call afterwards finding the Accept spent and the delivery as it
 * stands; and one whose call draws another item past the call's wait left
 * for the session after that one call (AFK-11871).
 */
vi.hoisted(() => {
  const fs = require("node:fs");
  const p = require("node:path");
  process.env.AFK_HOME = fs.mkdtempSync(p.join(require("node:os").tmpdir(), "afk-accepted-items-"));
  process.env.AFK_DELIVERY_JOB_POLL_MS = "20";
});

vi.mock("../shell-env", () => ({
  shellEnv: async () => ({ PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "" }),
}));

const { confirmDelivery, confirmingNow, evaluateDelivery } = await import("./deliver");
const { platformItemWorld, spendAcceptedItems } = await import("./accepted-items");
const { holdAccept } = await import("../card-claims");
const { afkCallsAside, afkCallWorldOn, forgetAfkCallsLeft } = await import("../afk-call-answers");
const { originSittingAnswersMessage } = await import("../wakes");
const { db, policy, world, until, GIT_HEAVY_BOUND, OPS } = await import("./delivery-testing");

const LINE = "deliver: aws by ops_manager, ask";
const LAURENCE = { id: "person-1", name: "Laurence" };

/** An evaluation whose confirming call a session's turn stored as a Delivery item, as `approveProposal` stores it for a person not in the turn; `accepted` alters the item from what the turn drew. */
async function storedItem(accepted: Record<string, unknown> = {}) {
  const w = await world();
  const ops = policy(LINE);
  const d = await evaluateDelivery(w.product, "aws", "main", OPS, ops);
  const drawn: Record<string, unknown>[] = [];
  const out = await confirmDelivery(w.product, d.id, { changeSet: d.changeText, what: "the logs bucket" }, OPS, async (card) => (drawn.push(card as unknown as Record<string, unknown>), { approved: false, stored: "stored" }), { world: ops });
  expect(out.state).toBe("stored");
  const q = await db.deferQuestion({ productId: w.product.id, todoId: null, sessionId: OPS.sessionId, question: "Deliver it", options: [{ label: "Accept" }, { label: "Decline" }], card: { tool: "mcp__harness__delivery", proposal: { ...drawn[0], ...accepted } } });
  /** The platform's world on this Ops policy, with the storing session's job and the line read as it is now (the stub policy keeps no versions). */
  const items = async (evidence: string | null = null, waitMs?: number) => ({ ...(await platformItemWorld(ops, waitMs)), jobOf: async () => OPS.job, line: async () => "aws by ops_manager, ask", evidenceNow: async () => evidence });
  return { w, ops, d, q, items };
}

describe("an accepted Delivery item", () => {
  it("is delivered at the tick after its Accept with no session, and the session's own call then finds the Accept spent", async () => {
    const { w, ops, d, q, items } = await storedItem();
    // Unanswered, afk makes no call.
    expect(await spendAcceptedItems(w.product, await items())).toEqual([]);
    expect((await db.getDelivery(d.id))!.state).toBe("evaluated");

    await db.answerDeferredQuestion(q.id, ["Accept"], null, null, LAURENCE);
    const [act] = await spendAcceptedItems(w.product, await items());
    expect(act).toMatchObject({ itemId: q.id, deliveryId: d.id, state: "going" });
    const done = (await db.getDelivery(d.id))!;
    // afk made it (AFK-11872): the row names the item and the person, no session confirmed it, and the job still names who asked.
    expect(done).toMatchObject({ state: "delivered", what: "the logs bucket", job: OPS.job, confirmedBy: null, madeOnItem: q.id, acceptedBy: LAURENCE });
    expect(done.judgement).toContain(`for a ops_manager session`);
    expect(done.judgement).toContain(`afk made the confirming call on Laurence's Accept of stored Delivery item ${q.id}, judged as the session that stored it`);
    expect((await db.getDeferredQuestion(q.id))!).toMatchObject({ cardClaim: null, cardUsedAt: expect.any(String) });

    // The session's identical call: the Accept is spent, and the delivery reads as it stands, with no card and nothing run again.
    expect(await holdAccept(q.id)).toBeNull();
    let asked = 0;
    const again = await confirmDelivery(w.product, d.id, { changeSet: d.changeText, what: "the logs bucket" }, OPS, async () => (asked++, { approved: true }), { world: ops });
    expect(again).toMatchObject({ state: "delivered", delivery: { id: d.id } });
    expect(asked).toBe(0);
    // And afk calls on it no more.
    expect(await spendAcceptedItems(w.product, await items())).toEqual([]);
  }, GIT_HEAVY_BOUND);

  it("stays evaluated with its Accept unspent while its evidence reads unmet, and goes once it reads met", async () => {
    const { w, d, q, items } = await storedItem();
    await db.answerDeferredQuestion(q.id, ["Accept"], null, null, LAURENCE);
    expect(await spendAcceptedItems(w.product, await items("soaked 2h on stg (policy: 24h)"))).toEqual([]);
    expect((await db.getDelivery(d.id))!.state).toBe("evaluated");
    expect((await db.getDeferredQuestion(q.id))!).toMatchObject({ cardClaim: null, cardUsedAt: null });
    expect(await spendAcceptedItems(w.product, await items())).toMatchObject([{ state: "going" }]);
    expect((await db.getDelivery(d.id))!.state).toBe("delivered");
  }, GIT_HEAVY_BOUND);

  /*
   * AFK-12333: the Accept of an item a role stored wakes no session of the
   * role where afk's tick makes the call, and reaches it with today's note
   * where the tick leaves it.
   */
  it("wakes no session of the role that stored it where the tick delivers it, and tells the role an item the tick leaves", async () => {
    forgetAfkCallsLeft();
    const told: string[] = [];
    const aside = afkCallWorldOn({ ...db, fixtureAccept: async () => false });
    const { w, d, q, items } = await storedItem();
    await db.answerDeferredQuestion(q.id, ["Accept"], null, null, LAURENCE);
    const answered = async () => (await db.untoldDeferredAnswersOfSession(OPS.sessionId)).filter((r) => r.id === q.id);
    // Before the tick: nothing to tell, so nothing to wake the role for.
    expect(await afkCallsAside(await answered(), aside)).toEqual([]);
    const acts = await spendAcceptedItems(w.product, { ...(await items()), tellLeft: async (r) => void told.push(r.id) });
    const made = (await db.getDelivery(d.id))!;
    expect({ acts, made }).toMatchObject({ acts: [{ itemId: q.id, state: "going" }], made: { state: "delivered", madeOnItem: q.id } });
    // After it: afk's call delivered, so the answer is settled untold and nobody was told.
    const after = await afkCallsAside(await answered(), aside);
    const settled = { after, told, untold: await answered(), toldAt: (await db.getDeferredQuestion(q.id))!.toldAt };
    expect(settled).toEqual({ after: [], told: [], untold: [], toldAt: expect.any(String) });

    // An item the tick leaves, its turn putting it to no person: the role hears it, with today's note.
    const left = await storedItem();
    await db.answerDeferredQuestion(left.q.id, ["Accept"], null, null, LAURENCE);
    const noPerson = { ...(await left.items()), toPerson: async () => false, tellLeft: async (r: { id: string }) => void told.push(r.id) };
    expect(await spendAcceptedItems(left.w.product, noPerson)).toEqual([]);
    expect(told).toEqual([left.q.id]);
    const owed = await afkCallsAside((await db.untoldDeferredAnswersOfSession(OPS.sessionId)).filter((r) => r.id === left.q.id), aside);
    expect(owed.map((r) => r.id)).toEqual([left.q.id]);
    expect(String(originSittingAnswersMessage("AFK-1", owed, 0))).toContain("make the same call again with exactly the same input");
  }, GIT_HEAVY_BOUND);

  /** The role's untold answer to `q`, less what afk's call keeps (AFK-12333). */
  const owedFor = async (id: string) =>
    await afkCallsAside((await db.untoldDeferredAnswersOfSession(OPS.sessionId)).filter((r) => r.id === id), afkCallWorldOn({ ...db, fixtureAccept: async () => false }));

  it("keeps the role's answer untold while afk's delivery runs, and tells the role what it did once it fails (AFK-12333)", async () => {
    const { w, d, q, items } = await storedItem();
    await db.answerDeferredQuestion(q.id, ["Accept"], null, null, LAURENCE);
    expect(await spendAcceptedItems(w.product, await items())).toMatchObject([{ state: "going" }]);
    // The run stands for one still going, then for one whose apply failed.
    await db.updateDelivery(d.id, { state: "running" });
    expect(await owedFor(q.id)).toEqual([]);
    await db.updateDelivery(d.id, { state: "failed", output: "apply\nError: the bucket name is taken" });
    const [told] = await owedFor(q.id);
    expect(told.afkCall).toBe(`afk made the confirming call on this Accept as delivery ${d.id}, which ended failed: Error: the bucket name is taken`);
  }, GIT_HEAVY_BOUND);

  it("settles the role's answer untold where the session's own call ran the delivery first (AFK-12333)", async () => {
    const { w, ops, d, q } = await storedItem();
    await db.answerDeferredQuestion(q.id, ["Accept"], null, null, LAURENCE);
    expect(await confirmDelivery(w.product, d.id, { changeSet: d.changeText, what: "the logs bucket" }, OPS, async () => ({ approved: true }), { world: ops })).toMatchObject({ state: "delivered" });
    const owed = await owedFor(q.id);
    const read = { confirmedBy: (await db.getDelivery(d.id))!.confirmedBy, owed, toldAt: (await db.getDeferredQuestion(q.id))!.toldAt };
    expect(read).toEqual({ confirmedBy: OPS.sessionId, owed: [], toldAt: expect.any(String) });
  }, GIT_HEAVY_BOUND);

  it("is left for the session after one call where that call draws another item past its wait", async () => {
    // A dangers line the card's terms read (`sameCard`) and the evaluation's match doesn't (`cardsDelivery`): the turn draws another item.
    const { w, d, q, items } = await storedItem({ dangers: ["a danger the turn no longer reads"] });
    await db.answerDeferredQuestion(q.id, ["Accept"], null, null, LAURENCE);
    const world = await items(null, 1);
    let calls = 0;
    const counted = { ...world, confirm: (...a: Parameters<typeof world.confirm>) => (calls++, world.confirm(...a)) };
    // The call's wait of 1 ms ends before its turn reaches the card, so it hands back running with its work going on.
    expect(await spendAcceptedItems(w.product, counted)).toMatchObject([{ itemId: q.id, state: "going" }]);
    await until(() => confirmingNow(d.id) === null);
    expect(confirmingNow(d.id)).toBeNull();
    expect(await spendAcceptedItems(w.product, counted)).toEqual([]);
    expect(calls).toBe(1);
    expect((await db.getDeferredQuestion(q.id))!).toMatchObject({ cardClaim: null, cardUsedAt: null });
    expect((await db.getDelivery(d.id))!.state).toBe("evaluated");
    // Running at the bound, then left: the role hears today's note (AFK-12333).
    expect((await owedFor(q.id)).map((r) => r.id)).toEqual([q.id]);
    expect(String(originSittingAnswersMessage("AFK-1", await owedFor(q.id), 0))).toContain("make the same call again with exactly the same input");
  }, GIT_HEAVY_BOUND);
});
