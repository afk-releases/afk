import { beforeEach, describe, expect, it } from "vitest";
import type { DeferredQuestion } from "./domain/cards";
import type { Delivery } from "./domain/declared-tools";
import { AFK_CALL_GRACE_MS, afkCallsAside, afkCallTelling, afkCallWorldOn, afkMayCall, forgetAfkCallsLeft, leaveToSession, type AfkCallStore, type ItemDeliveries } from "./afk-call-answers";

/**
 * A role's accepted Delivery item and afk's call on it (AFK-12333): which
 * answers wait for afk's tick, which are settled untold, and which the role
 * still hears, with today's note or with what became of the delivery, all
 * read from the rows.
 */

const ANSWERED = "2026-12-01T10:00:00.000Z";
const AT = Date.parse(ANSWERED);
const SOON = AT + 60_000;

const item = (o: Partial<DeferredQuestion> = {}): DeferredQuestion =>
  ({
    id: "item-0001",
    productId: "p1",
    todoId: null,
    sessionId: "s-ops",
    question: "Deliver abcdef0 to stg on Acme",
    labels: ["Accept"],
    typed: null,
    answeredAt: ANSWERED,
    answeredBy: { id: "person-1", name: "Laurence" },
    cardUsedAt: null,
    cardClaim: null,
    card: { tool: "mcp__harness__delivery", proposal: { kind: "delivery", product: "Acme", target: "stg", version: "abcdef0123", changeSet: "[workload] web: a → b", what: "web" } },
    ...o,
  }) as DeferredQuestion;

const delivery = (o: Partial<Delivery> = {}): Delivery =>
  ({ id: "d1", target: "stg", version: "abcdef0123", state: "evaluated", changeText: "[workload] web: a → b", judgement: null, output: null, confirmedBy: null, madeOnItem: null, ...o }) as Delivery;

/** What the rows hold: nothing made on the item, the evaluation it puts still standing. */
const rows = (o: Partial<ItemDeliveries> = {}): ItemDeliveries => ({ made: null, put: delivery(), fresh: delivery(), ...o });

const spent = item({ cardUsedAt: ANSWERED });

beforeEach(() => forgetAfkCallsLeft());

describe("an Accept afk's tick may call", () => {
  it("is an Accept of a delivery's card, and nothing else", () => {
    expect(afkMayCall(item())).toBe(true);
    for (const q of [item({ labels: ["Decline"] }), item({ productId: null }), item({ card: { tool: "mcp__harness__delivery", proposal: { kind: "target", name: "stg" } } }), item({ card: null })]) {
      expect(afkMayCall(q)).toBe(false);
    }
  });
});

describe("an Accept's telling, from the rows", () => {
  it("waits on a standing evaluation through the grace, and is told as today past it, or once the tick leaves it", () => {
    expect(afkCallTelling(item(), rows(), AT + AFK_CALL_GRACE_MS - 1)).toEqual({ tell: "wait" });
    expect(afkCallTelling(item(), rows(), AT + AFK_CALL_GRACE_MS)).toEqual({ tell: "today" });
    expect(leaveToSession("item-0001")).toBe(true);
    expect(leaveToSession("item-0001")).toBe(false);
    expect(afkCallTelling(item(), rows(), SOON)).toEqual({ tell: "today" });
  });

  it("waits while a call holds the Accept or afk's delivery runs, and settles once afk's delivery is delivered", () => {
    expect(afkCallTelling(item({ cardClaim: "server-1" }), rows(), SOON)).toEqual({ tell: "wait" });
    expect(afkCallTelling(spent, rows({ made: delivery({ state: "running", madeOnItem: "item-0001" }) }), SOON)).toEqual({ tell: "wait" });
    expect(afkCallTelling(spent, rows({ made: delivery({ state: "delivered", madeOnItem: "item-0001" }) }), SOON)).toEqual({ tell: "settled" });
  });

  it("is told what afk's call did where its delivery ended otherwise, naming it and the end of its output", () => {
    const failed = delivery({ state: "failed", madeOnItem: "item-0001", judgement: "allowed", output: "plan\nterraform apply failed\n" });
    expect(afkCallTelling(spent, rows({ made: failed }), SOON)).toEqual({ tell: "outcome", line: "afk made the confirming call on this Accept as delivery d1, which ended failed: terraform apply failed" });
  });

  it("settles at once where a session's own call ran the delivery", () => {
    expect(afkCallTelling(spent, rows({ put: delivery({ state: "running", confirmedBy: "s-ops" }) }), SOON)).toEqual({ tell: "settled" });
  });

  it("says what became of an evaluation that left evaluated with no call on the Accept, a drift naming the fresh one", () => {
    expect(afkCallTelling(item(), rows({ put: delivery({ state: "refused", judgement: "refused: the kill switch is thrown" }) }), SOON)).toEqual({
      tell: "outcome",
      line: "the delivery it puts, d1, ended refused with no call made on this Accept: refused: the kill switch is thrown",
    });
    const drift = afkCallTelling(spent, rows({ put: delivery({ state: "superseded", judgement: "the target moved" }), fresh: delivery({ id: "d2" }) }), SOON);
    expect(drift).toEqual({ tell: "outcome", line: "the delivery it puts, d1, ended superseded with no call made on this Accept: the target moved, and afk evaluated stg again as delivery d2, which needs a card of its own" });
  });
});

describe("a role's answers less those afk's call keeps", () => {
  /** A store holding `found` at the item's target, and the item's answer settled into `settled`. */
  function store(found: Delivery[], proof = false) {
    const settled: string[] = [];
    const s: AfkCallStore = {
      listDeliveries: async (_p, opts) => (opts.state ? found.filter((d) => d.state === opts.state) : found),
      markDeferredSpent: async (id) => (settled.push(id), true),
      fixtureAccept: async () => proof,
    };
    return { world: { ...afkCallWorldOn(s), now: () => SOON }, settled };
  }

  it("keeps an Accept afk's tick will call, settles one afk's call delivered, and passes every other answer on", async () => {
    const question = item({ id: "q-1", card: null, labels: ["Keep it"] });
    const waiting = store([delivery()]);
    expect(await afkCallsAside([question, item()], waiting.world)).toEqual([question]);
    expect(waiting.settled).toEqual([]);
    const delivered = store([delivery({ state: "delivered", madeOnItem: "item-0001" })]);
    expect(await afkCallsAside([spent], delivered.world)).toEqual([]);
    expect(delivered.settled).toEqual(["item-0001"]);
  });

  it("passes on a fixture identity's Accept at once, and one afk's call failed on with what it did", async () => {
    expect(await afkCallsAside([item()], store([delivery()], true).world)).toEqual([item()]);
    const [told] = await afkCallsAside([spent], store([delivery({ state: "interrupted", madeOnItem: "item-0001", output: "the hub restarted" })]).world);
    expect(told.afkCall).toBe("afk made the confirming call on this Accept as delivery d1, which ended interrupted: the hub restarted");
  });
});
