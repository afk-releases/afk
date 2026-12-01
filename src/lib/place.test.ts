import { describe, expect, it } from "vitest";
import { createEpic, setTodoEpic } from "./store/bound/epics";
import { addTodoNeed } from "./store/bound/needs";
import { createProduct, getTodo, setTodoIced, setTodoIncident } from "./store/bound/products";
import { listPlacements, unplaceRow } from "./store/bound/roadmap";
import { createSession } from "./store/bound/sessions";
import { createTodo } from "./store/bound/todo-writes";
import { BY_HUMAN, BY_PLATFORM } from "./domain/todos";
import { epicKey } from "./order";
import { alone, rowKeyOf } from "./order-testing";
import { laneAtStart, readOrders } from "./order-read";
import { queue } from "./order-testing";
import { bringByPerson, bringBySession, bringNeedsAlong } from "./place";
import { EVERYTHING } from "./sight";

/**
 * Bringing needs along (AFK-1375): a write that leaves a todo in the order
 * needing open work outside it places that work as Place would — the
 * need's row just ahead, an upkeep need in upkeep's order, another
 * product's at the end of its own — and refuses nothing.
 */
const PERSON = bringByPerson(EVERYTHING, null);

async function world() {
  const product = await createProduct(`Bring ${Math.random().toString(36).slice(2)}`);
  const placed = async (productId = product.id) =>
    (await listPlacements([productId])).filter((p) => p.position !== null).sort((a, b) => a.position! - b.position!);
  const epicWith = async (title: string) => {
    const epic = await createEpic({ productId: product.id, title });
    const member = await createTodo(product.id, `${title}'s work`, BY_HUMAN);
    await setTodoEpic(BY_PLATFORM, member.id, epic.id);
    return { epic, member };
  };
  return { product, placed, epicWith };
}

describe("bringNeedsAlong", () => {
  it("places a need's row just ahead of the placed row that needs it, recorded as the writer's", async () => {
    const { product, placed, epicWith } = await world();
    const first = await alone(product.id, "first");
    const { epic, member } = await epicWith("Publish");
    await queue([first.id, member.id]);
    const need = await alone(product.id, "the need");
    await addTodoNeed(BY_PLATFORM, member.id, need.id);
    expect((await readOrders()).byProduct.get(product.id)!.waiting.has(member.id)).toBe(true);

    expect(await bringNeedsAlong([member.id], PERSON)).toEqual([need.ref]);
    const rows = await placed();
    expect(rows.map((r) => r.key)).toEqual([rowKeyOf(first), rowKeyOf(need), epicKey(epic.id)]);
    expect(rows.find((r) => r.key === rowKeyOf(need))!.movedBy).toBe("person");
    expect((await readOrders()).byProduct.get(product.id)!.waiting.has(member.id)).toBe(false);
  });

  it("leaves a placed row's upkeep need to the pull, giving it no upkeep place (AFK-2245)", async () => {
    const { product, epicWith } = await world();
    const { epic, member } = await epicWith("Publish");
    await queue([member.id]);
    const doSession = await createSession("todo", member.id, "Do");
    const upkeep = await createTodo(product.id, "a loose end", { creator: "agent", sessionId: doSession.id });
    await addTodoNeed(BY_PLATFORM, member.id, upkeep.id);

    expect(await bringNeedsAlong([member.id], await bringBySession(doSession.id, product.id, product.id))).toEqual([]);
    expect((await getTodo(upkeep.id))!.upkeepPosition).toBeNull();
    const order = (await readOrders()).byProduct.get(product.id)!;
    expect(order.pulled.get(upkeep.id)).toBe(epicKey(epic.id));
    expect(order.sequence[0].ref).toBe(upkeep.ref);
    expect(order.waiting.has(member.id)).toBe(false);
    // Its start is the Roadmap's, and its dependent's too.
    expect(await laneAtStart(upkeep)).toBe("roadmap");
    expect(await laneAtStart(member)).toBe("roadmap");
  });

  it("puts an upkeep need of upkeep's own work at the end of upkeep's order", async () => {
    const { product } = await world();
    const doSession = await createSession("todo", (await createTodo(product.id, "host", BY_HUMAN)).id, "Do");
    const ordered = await createTodo(product.id, "ordered upkeep", { creator: "agent", sessionId: doSession.id });
    await queue([ordered.id]);
    const upkeep = await createTodo(product.id, "a loose end", { creator: "agent", sessionId: doSession.id });
    await addTodoNeed(BY_PLATFORM, ordered.id, upkeep.id);

    expect(await bringNeedsAlong([ordered.id], await bringBySession(doSession.id, product.id, product.id))).toEqual([upkeep.ref]);
    expect((await getTodo(upkeep.id))!.upkeepPosition).not.toBeNull();
    // Nothing placed needs it, so its start is upkeep's.
    expect(await laneAtStart(upkeep)).toBe("upkeep");
  });

  it("records a session's placing as nobody's hand, and the product manager's as its own", async () => {
    const { product, placed, epicWith } = await world();
    const { member } = await epicWith("Publish");
    await queue([member.id]);
    const a = await alone(product.id, "a");
    const b = await alone(product.id, "b");
    await addTodoNeed(BY_PLATFORM, member.id, a.id);
    const doSession = await createSession("todo", member.id, "Do");
    await bringNeedsAlong([member.id], await bringBySession(doSession.id, product.id, product.id));
    await addTodoNeed(BY_PLATFORM, member.id, b.id);
    const pm = await createSession("product", product.id, "Product manager", "product_manager");
    await bringNeedsAlong([member.id], await bringBySession(pm.id, product.id, product.id));
    const rows = await placed();
    expect(rows.find((r) => r.key === rowKeyOf(a))!.movedBy).toBeNull();
    expect(rows.find((r) => r.key === rowKeyOf(b))!.movedBy).toBe("product_manager");
  });

  it("leaves a need that takes a decision, and the todo reads stalled on it", async () => {
    const { product, placed, epicWith } = await world();
    const { epic, member } = await epicWith("Publish");
    await queue([member.id]);
    const iced = await createTodo(product.id, "iced", BY_HUMAN);
    await setTodoIced(BY_PLATFORM, iced.id, true);
    await addTodoNeed(BY_PLATFORM, member.id, iced.id);
    expect(await bringNeedsAlong([member.id], PERSON)).toEqual([]);
    expect((await placed()).map((r) => r.key)).toEqual([epicKey(epic.id)]);
    expect((await readOrders()).byProduct.get(product.id)!.waiting.has(member.id)).toBe(true);
  });

  it("brings nothing for a todo outside the order", async () => {
    const { product, placed, epicWith } = await world();
    const { member } = await epicWith("Held");
    await addTodoNeed(BY_PLATFORM, member.id, (await createTodo(product.id, "need", BY_HUMAN)).id);
    expect(await bringNeedsAlong([member.id], PERSON)).toEqual([]);
    expect(await placed()).toEqual([]);
  });

  it("brings an incident's need in its own held row by placing that row at the end", async () => {
    const { product, placed, epicWith } = await world();
    const ahead = await alone(product.id, "ahead");
    await queue([ahead.id]);
    const { epic, member } = await epicWith("Broken");
    const sibling = await createTodo(product.id, "sibling", BY_HUMAN);
    await setTodoEpic(BY_PLATFORM, sibling.id, epic.id);
    await addTodoNeed(BY_PLATFORM, member.id, sibling.id);
    await setTodoIncident(BY_PLATFORM, member.id, "prd returns 502");
    expect(await bringNeedsAlong([member.id], PERSON)).toEqual([sibling.ref]);
    expect((await placed()).map((r) => r.key)).toEqual([rowKeyOf(ahead), epicKey(epic.id)]);
  });

  it("places another product's need only where the writer reaches it", async () => {
    const { product, placed, epicWith } = await world();
    const other = await createProduct(`Other ${Math.random().toString(36).slice(2)}`);
    const { member } = await epicWith("Publish");
    await queue([member.id]);
    const there = await alone(other.id, "over there");
    await addTodoNeed(BY_PLATFORM, member.id, there.id);

    // A session reaches its own product only (ADR 0012).
    const doSession = await createSession("todo", member.id, "Do");
    expect(await bringNeedsAlong([member.id], await bringBySession(doSession.id, product.id, product.id))).toEqual([]);
    expect(await placed(other.id)).toEqual([]);
    // A person who may steer it brings it to the end of its own order.
    expect(await bringNeedsAlong([member.id], PERSON)).toEqual([there.ref]);
    expect((await placed(other.id)).map((r) => r.key)).toEqual([rowKeyOf(there)]);
  });

  it("leaves a need's row a person unplaced, until something new is written", async () => {
    const { product, placed, epicWith } = await world();
    const { epic, member } = await epicWith("Publish");
    await queue([member.id]);
    const need = await alone(product.id, "need");
    await addTodoNeed(BY_PLATFORM, member.id, need.id);
    await bringNeedsAlong([member.id], PERSON);
    await unplaceRow(BY_PLATFORM, product.id, rowKeyOf(need));
    // Nothing re-places it on its own: the order reads it stalled.
    const orders = await readOrders();
    expect(orders.byProduct.get(product.id)!.waiting.has(member.id)).toBe(true);
    expect((await placed()).map((r) => r.key)).toEqual([epicKey(epic.id)]);
  });
});
