import { beforeEach, describe, expect, it } from "vitest";
import type { DeferredQuestion } from "../domain/cards";
import type { Delivery } from "../domain/declared-tools";
import type { Product } from "../domain/products";
import type { HeldAccept } from "../stored-card";
import { forgetLeftItems, itemVerdict, spendAcceptedItems, type ItemWorld } from "./accepted-items";
import { ACCEPT_REUSE_MS } from "./gate";
import { forgetAfkCallsLeft } from "../afk-call-answers";

/**
 * afk making an accepted Delivery item's own call (AFK-11137), tick by tick
 * in a scripted world: which items it calls on, as whom, and which it leaves
 * for the session that stored them. `deliver.ts`'s confirming call is
 * scripted here; `accepted-items-flow.test.ts` runs the real one.
 */

const product = { id: "p1", slug: "acme", name: "Acme" } as Product;
const NOW = Date.parse("2026-11-29T12:00:00.000Z");
const LINE = "stg by ops_manager, ask";
const PROOF_PERSON = "person-proof-session";

const delivery = (o: Partial<Delivery> = {}): Delivery =>
  ({ id: "d1", productId: "p1", target: "stg", version: "abcdef0123", state: "evaluated", changes: [], changeText: "[workload] web: a → b", pins: {}, sessionId: "s-ops", job: "ops_manager", what: null, judgement: null, output: null, evidence: [], createdAt: "2026-11-29T10:00:00.000Z", confirmedAt: null, confirmedBy: null, acceptedAt: null, acceptedBy: null, heldAt: null, finishedAt: null, ...o }) as Delivery;

const item = (o: Partial<DeferredQuestion> = {}): DeferredQuestion =>
  ({
    id: "item-0001",
    productId: "p1",
    todoId: null,
    sessionId: "s-ops",
    createdAt: "2026-11-29T10:05:00.000Z",
    labels: ["Accept"],
    answeredAt: "2026-11-29T11:00:00.000Z",
    answeredBy: { id: "person-1", name: "Laurence" },
    cardUsedAt: null,
    cardClaim: null,
    card: { tool: "mcp__harness__delivery", proposal: { kind: "delivery", product: "Acme", target: "stg", version: "abcdef0123", changeSet: "[workload] web: a → b", what: "web to abcdef0" } },
    ...o,
  }) as DeferredQuestion;

/** A world with one evaluation and one accepted item, everything met; `o` overrides. */
function world({ stored, outcome, ...o }: Partial<ItemWorld> & { stored?: DeferredQuestion[]; outcome?: string } = {}) {
  const calls: { deliveryId: string; itemId: string; who: { sessionId: string; job: string } }[] = [];
  const w: ItemWorld = {
    evaluated: async () => [delivery()],
    items: async () => stored ?? [item()],
    // The scripted Proof session: a press a proof's steps made, or its person.
    fixtureAnswer: async (q) => !!q.pressedBy || q.answeredBy?.id === PROOF_PERSON,
    jobOf: async () => "ops_manager",
    line: async () => LINE,
    deliveredSince: async () => false,
    underWay: () => false,
    evidenceNow: async () => null,
    toPerson: async () => true,
    stopped: async () => null,
    confirm: async (_p, d, q, who) => {
      calls.push({ deliveryId: d.id, itemId: q.id, who });
      // A stored outcome is the card's answer finding the drawn item differs, as the real call's turn reaches it.
      if (outcome === "stored") await itemVerdict(q, {}, { same: () => false, hold: async () => null, lapsed: async () => null });
      return { state: outcome ?? "running", delivery: d, note: "a note" };
    },
    now: () => NOW,
    ...o,
  };
  return { w, calls };
}

beforeEach(() => {
  forgetLeftItems();
  forgetAfkCallsLeft();
});

describe("afk's call on an accepted Delivery item", () => {
  it("makes the item's call judged as the session that stored it, once its evidence reads met", async () => {
    const { w, calls } = world();
    expect(await spendAcceptedItems(product, w)).toMatchObject([{ itemId: "item-0001", deliveryId: "d1", target: "stg", state: "going", why: "stg at abcdef0, on Laurence's Accept of item item-000" }]);
    expect(calls).toEqual([{ deliveryId: "d1", itemId: "item-0001", who: { sessionId: "s-ops", job: "ops_manager" } }]);
  });

  it("leaves an evaluation whose evidence is unmet evaluated, and calls once it reads met", async () => {
    const unmet = world({ evidenceNow: async () => "soaked 2h on stg (policy: 24h)" });
    expect(await spendAcceptedItems(product, unmet.w)).toEqual([]);
    expect(unmet.calls).toEqual([]);
    const met = world();
    await spendAcceptedItems(product, met.w);
    expect(met.calls).toHaveLength(1);
  });

  it("calls on no item that isn't accepted and unspent, or doesn't put exactly this evaluation", async () => {
    for (const q of [
      item({ labels: null, answeredAt: null, answeredBy: null }),
      item({ labels: ["Decline"] }),
      item({ cardClaim: "another-server" }),
      item({ cardUsedAt: "2026-11-29T11:30:00.000Z" }),
      item({ answeredBy: null }),
      item({ card: { tool: "mcp__harness__delivery", proposal: { kind: "delivery", product: "Acme", target: "stg", version: "abcdef0123", changeSet: "[workload] web: a → c", what: "web" } } }),
    ]) {
      const { w, calls } = world({ stored: [q] });
      expect(await spendAcceptedItems(product, w)).toEqual([]);
      expect(calls).toEqual([]);
    }
  });

  it("makes no call on a fixture identity's Accept, as Proof session or pressed by a proof's steps, and calls on the same item a person accepted", async () => {
    for (const q of [item({ answeredBy: { id: PROOF_PERSON, name: "Proof session" } }), item({ pressedBy: "AFK-1" })]) {
      const { w, calls } = world({ stored: [q] });
      expect(await spendAcceptedItems(product, w)).toEqual([]);
      expect(calls).toEqual([]);
    }
    const person = world({ stored: [item()] });
    expect(await spendAcceptedItems(product, person.w)).toMatchObject([{ state: "going" }]);
    expect(person.calls).toHaveLength(1);
  });

  it("keeps to the limit's terms: an Accept under 7 days old, nothing delivered since, the line as it read", async () => {
    const old = world({ stored: [item({ answeredAt: new Date(NOW - ACCEPT_REUSE_MS).toISOString() })] });
    const since = world({ deliveredSince: async () => true });
    const moved = world({ line: async (_p, _t, at) => (at ? "stg by ops_manager, ask" : "stg by ops_manager, do, ask") });
    const gone = world({ line: async () => null });
    for (const { w, calls } of [old, since, moved, gone]) {
      expect(await spendAcceptedItems(product, w)).toEqual([]);
      expect(calls).toEqual([]);
    }
    const young = world({ stored: [item({ answeredAt: new Date(NOW - ACCEPT_REUSE_MS + 60_000).toISOString() })] });
    await spendAcceptedItems(product, young.w);
    expect(young.calls).toHaveLength(1);
  });

  it("tries nothing while the kill switch is thrown, a call on it is under way, the storing session is gone, or its turn would put it to no person", async () => {
    for (const o of [{ stopped: async () => "the kill switch is thrown" }, { underWay: () => true }, { jobOf: async () => null }, { toPerson: async () => false }] satisfies Partial<ItemWorld>[]) {
      const { w, calls } = world(o);
      expect(await spendAcceptedItems(product, w)).toEqual([]);
      expect(calls).toEqual([]);
    }
  });

  it("leaves an item whose call drew another to the session for good, and tries a held one again", async () => {
    const left = world({ outcome: "stored" });
    expect(await spendAcceptedItems(product, left.w)).toMatchObject([{ state: "left" }]);
    expect(await spendAcceptedItems(product, left.w)).toEqual([]);
    expect(left.calls).toHaveLength(1);
    const held = world({ outcome: "held", stored: [item({ id: "item-0002" })] });
    expect(await spendAcceptedItems(product, held.w)).toMatchObject([{ state: "held", why: "a note" }]);
    expect(await spendAcceptedItems(product, held.w)).toMatchObject([{ state: "held" }]);
    expect(held.calls).toHaveLength(2);
  });

  it("goes on past an item whose call throws", async () => {
    let n = 0;
    const { w, calls } = world({
      evaluated: async () => [delivery(), delivery({ id: "d2", target: "prd" })],
      items: async (_p, target) => [item({ id: `item-${target}`, card: { tool: "mcp__harness__delivery", proposal: { kind: "delivery", product: "Acme", target, version: "abcdef0123", changeSet: "[workload] web: a → b", what: "web" } } })],
      line: async () => "any line",
      confirm: async (_p, d, q, who) => {
        if (n++ === 0) throw new Error("boom");
        calls.push({ deliveryId: d.id, itemId: q.id, who });
        return { state: "delivered", delivery: d };
      },
    });
    expect(await spendAcceptedItems(product, w)).toMatchObject([{ deliveryId: "d2", state: "going" }]);
    expect(calls).toMatchObject([{ itemId: "item-prd" }]);
  });
});

/*
 * AFK-12333: the session that stored an item hears its Accept only where afk
 * leaves the call to it or afk's call comes back otherwise than going, once.
 */
describe("telling the session an Accept afk leaves to it", () => {
  /** The world, with each item the tick tells its session about. */
  function telling(o: Parameters<typeof world>[0] = {}) {
    const told: string[] = [];
    const { w, calls } = world({ ...o, tellLeft: async (q) => void told.push(q.id) });
    return { w, calls, told };
  }

  it("tells nobody where afk's call goes, is only still to come, or came back held", async () => {
    for (const o of [{}, { evidenceNow: async () => "soaked 2h on stg (policy: 24h)" }, { underWay: () => true }, { outcome: "held" }]) {
      const { w, told } = telling(o);
      await spendAcceptedItems(product, w);
      expect(told).toEqual([]);
    }
  });

  it("tells the session once where afk makes no call: the Accept's terms, the line, a delivery since, a fixture's Accept, a session gone, no person's turn, or a turn that drew another item", async () => {
    for (const o of [
      { stored: [item({ answeredAt: new Date(NOW - ACCEPT_REUSE_MS).toISOString() })] },
      { line: async (_p: Product, _t: string, at?: string) => (at ? "stg by ops_manager, ask" : "stg by ops_manager, do, ask") },
      { deliveredSince: async () => true },
      { stored: [item({ pressedBy: "AFK-1" })] },
      { jobOf: async () => null },
      { toPerson: async () => false },
      { outcome: "stored" },
    ]) {
      forgetLeftItems();
      forgetAfkCallsLeft();
      const { w, told } = telling(o);
      await spendAcceptedItems(product, w);
      await spendAcceptedItems(product, w);
      expect(told).toEqual(["item-0001"]);
    }
  });

  it("tells the session, as its rows read, each time afk's call comes back refused, failed or drifted", async () => {
    for (const outcome of ["refused", "failed", "drifted"]) {
      const { w, told } = telling({ outcome });
      await spendAcceptedItems(product, w);
      expect(told).toEqual(["item-0001"]);
    }
  });
});

describe("the card's answer afk's call gives", () => {
  const acts: string[] = [];
  const held: HeldAccept = {
    spendWith: async (write) => write(),
    void: async () => void acts.push("voided"),
    release: async () => void acts.push("released"),
  };
  const deps = (o: Partial<Parameters<typeof itemVerdict>[2]> = {}) => ({ same: () => true, hold: async () => held, lapsed: async () => null, ...o });
  beforeEach(() => void (acts.length = 0));

  it("is the item's Accept, held, with when and by whom", async () => {
    expect(await itemVerdict(item(), {}, deps())).toEqual({ approved: true, held, acceptedAt: "2026-11-29T11:00:00.000Z", by: { id: "person-1", name: "Laurence" } });
  });

  it("takes nothing where the drawn item differs from the one accepted, or another call holds or spent it", async () => {
    let took = 0;
    const differs = await itemVerdict(item(), {}, deps({ same: () => false, hold: async () => (took++, held) }));
    expect(differs).toMatchObject({ approved: false, stored: expect.stringContaining("differs from the one the person accepted") });
    expect(took).toBe(0);
    expect(await itemVerdict(item(), {}, deps({ hold: async () => null }))).toMatchObject({ approved: false, stored: expect.stringContaining("Another call holds or spent its Accept") });
  });

  it("spends a lapsed approval as a refusal, and puts the Accept back where the read throws", async () => {
    expect(await itemVerdict(item(), {}, deps({ lapsed: async () => "its approvers left the group" }))).toEqual({ approved: false, reason: "its approvers left the group" });
    expect(acts).toEqual(["voided"]);
    await expect(itemVerdict(item(), {}, deps({ lapsed: async () => Promise.reject(new Error("read failed")) }))).rejects.toThrow("read failed");
    expect(acts).toEqual(["voided", "released"]);
  });
});
