import { describe, expect, it } from "vitest";
import { createEpic, setTodoEpic } from "@/lib/store/bound/epics";
import { addTodoNeed } from "@/lib/store/bound/needs";
import { createProduct, getTodo, setTodoOnActivity } from "@/lib/store/bound/products";
import { listPlacements, placeRow } from "@/lib/store/bound/roadmap";
import { createTodo } from "@/lib/store/bound/todo-writes";
import { BY_HUMAN, BY_PLATFORM } from "@/lib/domain/todos";
import { alone, queue, rowKeyOf } from "@/lib/order-testing";
import { placeEpic, placeTodo, PlaceRefused } from "@/lib/place";

/**
 * Place's write since AFK-1184, `placeTodo`: the root's row and its
 * needs' rows placed, and what comes back is what it placed and what it
 * moved — the record of who placed what is appended from that, never from
 * a guess.
 */
describe("placeTodo", () => {
  it("places the root's row and its needs', root first, and names only what it placed", async () => {
    const product = await createProduct(`Place ${Math.random().toString(36).slice(2)}`);
    const root = await createTodo(product.id, "root", BY_HUMAN);
    const need = await createTodo(product.id, "need", BY_HUMAN);
    const already = await createTodo(product.id, "already", BY_HUMAN);
    await addTodoNeed(BY_PLATFORM, root.id, need.id);
    await addTodoNeed(BY_PLATFORM, root.id, already.id);
    await queue([already.id]);

    expect(await placeTodo(BY_PLATFORM, (await getTodo(root.id))!)).toEqual({ placed: [root.ref, need.ref], moved: [], waiting: [] });
    // Named again with `at`, a root already placed moves and places nothing.
    expect(await placeTodo(BY_PLATFORM, (await getTodo(root.id))!, { at: "front" })).toEqual({ placed: [], moved: [root.ref], waiting: [] });
  });

  it("refuses a root that was started", async () => {
    const product = await createProduct(`Place ${Math.random().toString(36).slice(2)}`);
    const root = await createTodo(product.id, "root", BY_HUMAN);
    await setTodoOnActivity(BY_PLATFORM, root.id, true);
    await expect(async () => await placeTodo(BY_PLATFORM, (await getTodo(root.id))!)).rejects.toThrow(PlaceRefused);
  });
});

/**
 * `place_epic`'s write (AFK-1190), `placeEpic`: an epic's row placed with
 * its members' needs just ahead, at the end, the front or ahead of another
 * epic, and a move back only with a why.
 */
describe("placeEpic", () => {
  async function world() {
    const product = await createProduct(`PlaceEpic ${Math.random().toString(36).slice(2)}`);
    const epicWith = async (title: string) => {
      const epic = await createEpic({ productId: product.id, title });
      await setTodoEpic(BY_PLATFORM, (await createTodo(product.id, `${title}'s work`, BY_HUMAN)).id, epic.id);
      return epic;
    };
    const placed = async () => (await listPlacements([product.id])).filter((p) => p.position !== null).map((p) => p.key);
    return { product, epicWith, placed };
  }

  it("puts a need's row ahead of the epic at the front too", async () => {
    const { product, epicWith, placed } = await world();
    const a = await epicWith("A");
    await placeEpic(BY_PLATFORM, product.id, a.id, "end");
    const b = await createEpic({ productId: product.id, title: "B" });
    const member = await createTodo(product.id, "B's work", BY_HUMAN);
    await setTodoEpic(BY_PLATFORM, member.id, b.id);
    const need = await alone(product.id, "B's need");
    await addTodoNeed(BY_PLATFORM, member.id, need.id);

    expect(await placeEpic(BY_PLATFORM, product.id, b.id, "front")).toEqual({ placed: true, moved: false, back: false, needs: [need.ref], waiting: [], pushed: [] });
    expect(await placed()).toEqual([rowKeyOf(need), `epic:${b.id}`, `epic:${a.id}`]);
  });

  it("refuses a move back without a why, and keeps the why it is given", async () => {
    const { product, epicWith, placed } = await world();
    const a = await epicWith("A");
    const b = await epicWith("B");
    await placeEpic(BY_PLATFORM, product.id, a.id, "end");
    await placeEpic(BY_PLATFORM, product.id, b.id, "end");
    await expect(placeEpic(BY_PLATFORM, product.id, a.id, "end")).rejects.toThrow(PlaceRefused);
    await expect(placeEpic(BY_PLATFORM, product.id, a.id, "end", "  ")).rejects.toThrow(/say why/);
    expect(await placeEpic(BY_PLATFORM, product.id, a.id, "end", "B first")).toMatchObject({ moved: true, back: true });
    expect(await placed()).toEqual([`epic:${b.id}`, `epic:${a.id}`]);
    // Up again: not a move back, and the why goes.
    expect(await placeEpic(BY_PLATFORM, product.id, a.id, "front", "ignored")).toMatchObject({ back: false });
    expect((await listPlacements([product.id])).find((p) => p.key === `epic:${a.id}`)!.movedBackWhy).toBeNull();
  });

  /* Settled with AFK-1123: landing ahead of a row a person moved last moves that row back. */
  it("needs a why to land ahead of a row a person put there, and gives that row the why", async () => {
    const { product, epicWith, placed } = await world();
    const mine = await epicWith("Mine");
    const ours = await epicWith("Ours");
    const later = await epicWith("Later");
    await placeRow(BY_PLATFORM, product.id, `epic:${mine.id}`, "end");
    await placeEpic(BY_PLATFORM, product.id, later.id, "end");

    // At the end, behind the person's row: nothing of theirs moves.
    expect(await placeEpic(BY_PLATFORM, product.id, ours.id, "end")).toMatchObject({ placed: true, pushed: [] });
    // Ahead of it: refused without a why, naming their row.
    await expect(placeEpic(BY_PLATFORM, product.id, ours.id, "front")).rejects.toThrow(/ahead of .*Mine.*say why/);
    expect(await placeEpic(BY_PLATFORM, product.id, ours.id, "front", "Ours demos first")).toMatchObject({ moved: true, back: false, pushed: [`epic:${mine.id}`] });
    expect(await placed()).toEqual([`epic:${ours.id}`, `epic:${mine.id}`, `epic:${later.id}`]);
    expect((await listPlacements([product.id])).find((p) => p.key === `epic:${mine.id}`)).toMatchObject({
      movedBy: "product_manager",
      movedBackWhy: "Ours demos first",
    });
    // Rows the product manager moved last never ask: Mine has been its since it moved it back.
    expect(await placeEpic(BY_PLATFORM, product.id, later.id, "front")).toMatchObject({ moved: true, pushed: [] });
    expect(await placed()).toEqual([`epic:${later.id}`, `epic:${ours.id}`, `epic:${mine.id}`]);
  });
});
