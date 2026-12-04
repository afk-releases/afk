import { describe, expect, it, vi } from "vitest";
import { createEpic, setTodoEpic } from "@/lib/store/bound/epics";
import { addTodoNeed, needsOf } from "@/lib/store/bound/needs";
import { createProduct } from "@/lib/store/bound/products";
import { listPlacements, placeRow, setMilestone, setRowIced } from "@/lib/store/bound/roadmap";
import { createTodo } from "@/lib/store/bound/todo-writes";
import { BY_HUMAN, BY_PLATFORM } from "@/lib/domain/todos";
import { epicKey, todoKey, type PlaceMenu } from "@/lib/order";
import { alone, decisionStanding, DECISION_WORDS, needTakingDecision, rowKeyOf } from "@/lib/order-testing";
import { SIGHT_HEADER } from "@/lib/access";
import { signInPerson } from "@/lib/store/bound/people";
import { createSession } from "@/lib/store/bound/sessions";
import { PERSON_HEADER } from "@/lib/sign-in";
import type { TodoPane } from "@/lib/domain/route-contracts";
import { randomUUID } from "node:crypto";
import { GET, POST } from "./route";
import { GET as pane } from "../../../todos/[id]/route";

vi.mock("@/lib/ready-sweep", async (actual) => ({ ...(await actual<typeof import("@/lib/ready-sweep")>()), nudgeTick: () => {} }));

/**
 * Place on a pane (AFK-3594): the menu's read, and a press at each choice.
 */
async function world() {
  const product = await createProduct(`Place route ${Math.random().toString(36).slice(2)}`);
  const epic = async (title: string) => {
    const e = await createEpic({ productId: product.id, title });
    const member = await createTodo(product.id, `${title}'s work`, BY_HUMAN);
    await setTodoEpic(BY_PLATFORM, member.id, e.id);
    return e;
  };
  const params = { params: Promise.resolve({ id: product.id }) };
  const press = (item: string, at: unknown) =>
    POST(new Request(`http://x/api/products/${product.id}/place`, { method: "POST", body: JSON.stringify({ item, at }) }), params);
  const order = async () =>
    (await listPlacements([product.id])).filter((p) => p.position !== null).sort((a, b) => a.position! - b.position!).map((p) => p.key);
  return { product, epic, params, press, order };
}

describe("/api/products/[id]/place", () => {
  it("offers the placed items in order and the open milestones, naming an epic it places", async () => {
    const { product, epic, params } = await world();
    const docs = await epic("Docs");
    const held = await epic("Held");
    await placeRow(BY_PLATFORM, product.id, epicKey(docs.id), "end");
    const milestone = await createTodo(product.id, "Milestone: shipped", BY_HUMAN);
    await setMilestone(BY_PLATFORM, milestone.id, true);

    const res = await GET(new Request(`http://x/api/products/${product.id}/place?item=${epicKey(held.id)}`), params);
    const menu = (await res.json()) as PlaceMenu;
    expect(menu.productName).toBe(product.name);
    expect(menu.item).toMatchObject({ key: epicKey(held.id), ref: held.ref, title: "Held" });
    expect(menu.items.map((i) => [i.key, i.ref, i.title])).toEqual([[epicKey(docs.id), docs.ref, "Docs"]]);
    expect(menu.milestones).toEqual([{ id: milestone.id, ref: milestone.ref, title: "Milestone: shipped" }]);
  });

  /* Verification standard 2.13: an epic homed where the reader can't see is named as the Roadmap names it, and nothing off this product's order is answered by key. */
  it("cuts an epic on a product the reader can't see, and names only this product's own items", async () => {
    const { product, params } = await world();
    const elsewhere = await createProduct(`Elsewhere ${Math.random().toString(36).slice(2)}`);
    const theirs = await createEpic({ productId: elsewhere.id, title: "Secret plans" });
    const here = await createTodo(product.id, "Secret plans' work here", BY_HUMAN);
    await setTodoEpic(BY_PLATFORM, here.id, theirs.id);
    await placeRow(BY_PLATFORM, product.id, epicKey(theirs.id), "end");
    const stranger = await createEpic({ productId: elsewhere.id, title: "Never here" });
    const member = { [SIGHT_HEADER]: JSON.stringify({ all: null, clients: {}, products: { [product.id]: "member" } }) };
    const read = async (item: string) =>
      (await (await GET(new Request(`http://x/api/products/${product.id}/place?item=${item}`, { headers: member }), params)).json()) as PlaceMenu;

    const menu = await read(epicKey(theirs.id));
    const hidden = { key: expect.stringMatching(/^hidden:/), kind: "epic", ref: null, title: "An epic on a product you can't see" };
    expect(menu.items).toEqual([hidden]);
    expect(menu.item).toEqual(hidden);
    expect(JSON.stringify(menu)).not.toContain("Secret plans");
    expect(JSON.stringify(menu)).not.toContain(theirs.id);
    // A press after it hands the opaque key back, and lands after the row it stands for.
    const lone = await createTodo(product.id, "A lone fix", BY_HUMAN);
    const res = await POST(
      new Request(`http://x/api/products/${product.id}/place`, { method: "POST", body: JSON.stringify({ item: todoKey(lone.id), at: { after: menu.items[0].key } }), headers: member }),
      params,
    );
    expect(res.status).toBe(200);
    const keys = (await listPlacements([product.id])).filter((p) => p.position !== null).sort((a, b) => a.position! - b.position!).map((p) => p.key);
    expect(keys).toEqual([epicKey(theirs.id), todoKey(lone.id)]);
    // Another product's epic with no work here, and a todo by key, are named by nothing.
    expect((await read(epicKey(stranger.id))).item).toBeNull();
    expect((await read(`milestone:${here.id}`)).item).toBeNull();
    expect(JSON.stringify(await read(epicKey(stranger.id)))).not.toContain("Never here");
  });

  /* AFK-3785: the pane sends no id of an epic its reader can't see, so it names the item by its placing row's opaque key, which Place reads back. */
  it("places a todo's hidden epic from the todo's pane, by the key the pane was sent", async () => {
    const { product, params, order } = await world();
    const elsewhere = await createProduct(`Elsewhere ${Math.random().toString(36).slice(2)}`);
    const theirs = await createEpic({ productId: elsewhere.id, title: "Secret plans" });
    const filer = await createSession("todo", (await createTodo(elsewhere.id, "Their Do", BY_HUMAN)).id, "Do", "do");
    const here = await createTodo(product.id, "Work here", { creator: "agent", sessionId: filer.id });
    await setTodoEpic(BY_PLATFORM, here.id, theirs.id);
    const ada = await signInPerson({ issuer: "test", subject: randomUUID(), name: "Ada Lovelace" });
    const member = { [SIGHT_HEADER]: JSON.stringify({ all: null, clients: {}, products: { [product.id]: "member" } }), [PERSON_HEADER]: `person:${ada.id}` };

    const read = (await (await pane(new Request(`http://x/api/todos/${here.ref}`, { headers: member }), { params: Promise.resolve({ id: here.ref }) })).json()) as TodoPane;
    expect(read.epicHidden).toBe(true);
    expect(read.todo).toMatchObject({ epicId: null, creatorSessionId: null });
    expect(read.filedBy).toMatchObject({ hidden: true });
    expect(JSON.stringify(read)).not.toContain(theirs.id);
    expect(JSON.stringify(read)).not.toContain(filer.id);
    const item = read.placing.row!.key;
    expect(item).toMatch(/^hidden:/);

    // The menu names the item by that key, and a press with it places the epic's row.
    const menu = (await (await GET(new Request(`http://x/api/products/${product.id}/place?item=${encodeURIComponent(item)}`, { headers: member }), params)).json()) as PlaceMenu;
    expect(menu.item).toEqual({ key: item, kind: "epic", ref: null, title: "An epic on a product you can't see" });
    const press = (key: string) =>
      POST(new Request(`http://x/api/products/${product.id}/place`, { method: "POST", body: JSON.stringify({ item: key, at: "top" }), headers: member }), params);
    expect((await press(item)).status).toBe(200);
    expect(await order()).toEqual([epicKey(theirs.id)]);
    // A key that stands for no item is refused.
    expect((await press("hidden:nothing")).status).toBe(409);

    // A reader who sees both is sent both ids, as before.
    const grace = await signInPerson({ issuer: "test", subject: randomUUID(), name: "Grace Hopper" });
    const both = { [SIGHT_HEADER]: JSON.stringify({ all: null, clients: {}, products: { [product.id]: "member", [elsewhere.id]: "viewer" } }), [PERSON_HEADER]: `person:${grace.id}` };
    const whole = (await (await pane(new Request(`http://x/api/todos/${here.ref}`, { headers: both }), { params: Promise.resolve({ id: here.ref }) })).json()) as TodoPane;
    expect(whole.todo).toMatchObject({ epicId: theirs.id, creatorSessionId: filer.id });
  });

  it("puts a todo at each choice: the top, after an item, the end, and into a milestone", async () => {
    const { product, epic, press, order } = await world();
    const a = await epic("A");
    const b = await epic("B");
    await placeRow(BY_PLATFORM, product.id, epicKey(a.id), "end");
    await placeRow(BY_PLATFORM, product.id, epicKey(b.id), "end");
    const lone = await createTodo(product.id, "a lone fix", BY_HUMAN);
    const item = todoKey(lone.id);

    expect((await press(item, "top")).status).toBe(200);
    expect(await order()).toEqual([item, epicKey(a.id), epicKey(b.id)]);
    expect((await press(item, { after: epicKey(a.id) })).status).toBe(200);
    expect(await order()).toEqual([epicKey(a.id), item, epicKey(b.id)]);
    expect((await press(item, "end")).status).toBe(200);
    expect(await order()).toEqual([epicKey(a.id), epicKey(b.id), item]);

    const milestone = await createTodo(product.id, "Milestone: installed", BY_HUMAN);
    await setMilestone(BY_PLATFORM, milestone.id, true);
    const res = await press(item, { milestone: milestone.id });
    expect(res.status).toBe(200);
    expect((await res.json()).added).toEqual([lone.ref]);
    const edge = (await needsOf(milestone.id)).needs.map((n) => n.id);
    expect(edge).toEqual([lone.id]);
  });

  it("refuses an iced item with 409 and the reason, and a malformed press with 400", async () => {
    const { product, epic, press } = await world();
    const a = await epic("A");
    await setRowIced(BY_PLATFORM, product.id, epicKey(a.id), true);
    const iced = await press(epicKey(a.id), "top");
    expect(iced.status).toBe(409);
    expect((await iced.json()).error).toMatch(/iced/);
    expect((await press("nonsense", "top")).status).toBe(400);
    expect((await press(epicKey(a.id), "middle")).status).toBe(400);
  });

  /* AFK-12885: Place goes ahead where a need takes a decision, leaving the need as it was and naming it waiting. */
  it.each(DECISION_WORDS)("places an item whose need is %s, with its plain need ahead, and leaves that need as it was", async (why) => {
    const { product, press, order } = await world();
    const item = await alone(product.id, "needs both");
    const plain = await alone(product.id, "a plain need");
    const need = await needTakingDecision(product.id, why);
    await addTodoNeed(BY_PLATFORM, item.id, plain.id);
    await addTodoNeed(BY_PLATFORM, item.id, need.id);
    const before = await decisionStanding(need.id);

    const res = await press(rowKeyOf(item), "end");
    expect({ status: res.status, body: await res.json(), order: await order() }).toMatchObject({
      status: 200,
      body: { placed: true, needs: [plain.ref], waiting: [{ ref: need.ref, productId: product.id, why }] },
      order: [rowKeyOf(plain), rowKeyOf(item)],
    });
    expect(await decisionStanding(need.id)).toEqual(before);
  });

  it("names a waiting need on a product the reader can't see by its word alone (AFK-1131)", async () => {
    const { product, press, order } = await world();
    const elsewhere = await createProduct(`Elsewhere ${Math.random().toString(36).slice(2)}`);
    const item = await alone(product.id, "needs their work");
    const need = await needTakingDecision(elsewhere.id, "iced");
    await addTodoNeed(BY_PLATFORM, item.id, need.id);
    const member = { [SIGHT_HEADER]: JSON.stringify({ all: null, clients: {}, products: { [product.id]: "member" } }) };
    const res = await POST(
      new Request(`http://x/api/products/${product.id}/place`, { method: "POST", body: JSON.stringify({ item: rowKeyOf(item), at: "end" }), headers: member }),
      { params: Promise.resolve({ id: product.id }) },
    );
    const body = await res.json();
    expect({ status: res.status, waiting: body.waiting, order: await order() }).toEqual({
      status: 200,
      waiting: [{ ref: "", productId: "", why: "iced", hidden: true }],
      order: [rowKeyOf(item)],
    });
    expect(JSON.stringify(body)).not.toContain(need.ref);
  });
});
