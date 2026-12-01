import { describe, expect, it } from "vitest";
import type { ActivityTodoCard } from "./domain/route-contracts";
import type { Todo } from "./domain/todos";
import { inLineOrder } from "./activity-order";
import { NO_NEEDS, NO_PLACING } from "./todo-reading";

/*
 * AFK-4932: within a column, cards at work come first in today's order,
 * longest in it first; queued cards follow in the ready sweep's revive
 * order, incidents first by their mark, then by when the wait ended.
 */

const T = (m: number) => new Date(Date.parse("2026-11-04T10:00:00.000Z") + m * 60_000).toISOString();

function card(ref: string, over: Partial<ActivityTodoCard> = {}, todo: Partial<Todo> = {}): ActivityTodoCard {
  return {
    kind: "todo",
    todo: { id: ref, ref, productId: "p1", title: ref, state: "open", createdAt: T(0), onActivityAt: T(0), restAt: null, waitMetAt: null, incidentAt: null, ...todo } as Todo,
    product: { id: "p1", name: "Fixture" },
    column: "building",
    state: "parked",
    session: null,
    enteredAt: T(0),
    quietSince: null,
    unpushed: null,
    classifying: false,
    attachments: [],
    filedBy: null,
    epic: null,
    needs: NO_NEEDS,
    placing: NO_PLACING,
    queued: null,
    chain: null,
    verify: null,
    retryComing: false,
    ...over,
  };
}

const queued = { lead: "the Verify passed", reason: "every Do slot is taken" };
const order = (cards: ActivityTodoCard[]) => [...cards].sort(inLineOrder).map((c) => c.todo.ref);

describe("the order within a column (AFK-4932)", () => {
  it("puts cards at work first, longest in it first, then queued cards by the sweep's revive order", () => {
    const cards = [
      card("Q-late", { queued }, { waitMetAt: T(30) }),
      card("W-new", { state: "working", enteredAt: T(20) }),
      card("Q-incident-new", { queued }, { waitMetAt: T(1), incidentAt: T(9) }),
      card("Q-rest", { queued }, { restAt: T(10) }),
      card("W-old", { state: "working", enteredAt: T(5) }),
      card("Q-incident-old", { queued }, { waitMetAt: T(40), incidentAt: T(2) }),
      // Held by a need, it is no slot's: it keeps its place among the rest.
      card("H-held", { queued: { ...queued, heldBy: ["AFK-2"] }, enteredAt: T(10) }),
    ];
    expect(order(cards)).toEqual(["W-old", "H-held", "W-new", "Q-incident-old", "Q-incident-new", "Q-rest", "Q-late"]);
  });

  it("keeps the columns in their order, and Done's own rule", () => {
    const cards = [
      card("D-clean", { column: "done", enteredAt: T(5), unpushed: { count: 0, repos: [] } }),
      card("P", { column: "proving", queued }),
      card("D-holding", { column: "done", enteredAt: T(1), unpushed: { count: 2, repos: [] } }),
      card("B", { column: "blocked" }),
    ];
    expect(order(cards)).toEqual(["B", "P", "D-holding", "D-clean"]);
  });
});

describe("Landing in the lander's order (AFK-5129)", () => {
  const landing = (id: string, repo: string, state: "queued" | "running", ahead: number, train: number | null = null) => ({
    id,
    repo,
    state,
    ahead,
    train,
    startsInMs: null,
    doing: null,
    doingSince: null,
    landed: null,
    restart: null,
    pull: null,
  });
  const at = (ref: string, l: ReturnType<typeof landing> | null, over: Partial<ActivityTodoCard> = {}, todo: Partial<Todo> = {}) =>
    card(ref, { column: "landing", landing: l, ...over }, todo);

  it("draws the trains head first, then the queue by place with repos interleaved, then the rest, the resuming Do last", () => {
    // Each card went quiet at a time unlike its place, the way a Do that woke and parked again does.
    const cards = [
      at("resume", null, { queued, enteredAt: T(0) }, { waitMetAt: T(1) }),
      at("a-3", landing("la3", "afk", "queued", 3), { enteredAt: T(1) }),
      at("d-1", landing("ld1", "afk-deploy", "queued", 1), { enteredAt: T(50) }),
      at("a-behind", landing("la0b", "afk", "running", 0, 1), { enteredAt: T(2) }),
      at("a-2", landing("la2", "afk", "queued", 2), { enteredAt: T(3) }),
      at("a-incident", landing("la1", "afk", "queued", 1), { enteredAt: T(90) }, { incidentAt: T(80) }),
      at("a-head", landing("la0a", "afk", "running", 0, 0), { enteredAt: T(60) }),
      at("ended", { ...landing("lx", "afk", "queued", 0), state: "landed" } as never, { enteredAt: T(4) }),
    ];
    expect(order(cards)).toEqual(["a-head", "a-behind", "a-incident", "d-1", "a-2", "a-3", "ended", "resume"]);
  });

  it("keeps a card's place when its Do wakes and parks again", () => {
    const before = [at("x", landing("l1", "afk", "queued", 1), { enteredAt: T(0) }), at("y", landing("l2", "afk", "queued", 2), { enteredAt: T(5) })];
    const after = [{ ...before[0], enteredAt: T(30), quietSince: T(30) }, before[1]];
    expect(order(before)).toEqual(["x", "y"]);
    expect(order(after)).toEqual(["x", "y"]);
  });

  it("breaks a tie at one place by product, then repo, then landing", () => {
    const cards = [
      at("p2", landing("l1", "afk", "queued", 1), { product: { id: "p2", name: "Zed" } }),
      at("deploy", landing("l2", "afk-deploy", "queued", 1)),
      at("afk", landing("l3", "afk", "queued", 1)),
    ];
    expect(order(cards)).toEqual(["afk", "deploy", "p2"]);
  });
});
