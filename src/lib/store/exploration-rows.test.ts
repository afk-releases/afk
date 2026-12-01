import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { openConnection, storeOver } from "../store";
import { BY_HUMAN, BY_PLATFORM } from "../domain/todos";
import { TEST_DB } from "./test-store";
import { productOrder, UPKEEP } from "../order";

/**
 * The steps that gave an exploration's lone todos a row of their own
 * (AFK-4687, ADR 0107) and took it back out (AFK-5668), run again over a
 * store the suite's own run never saw them on.
 */
const steps = (file: string) => {
  const sql = readFileSync(path.join(__dirname, "pg-migrations", file), "utf8");
  return async (conn: ReturnType<typeof openConnection>) => {
    for (const statement of sql.replace(/--.*$/gm, "").split(";").map((s) => s.trim()).filter(Boolean)) {
      await conn.db.prepare(statement).run();
    }
  };
};
const placeRows = steps("20261105030522_exploration-rows.sql");
const undoRows = steps("20261107141049_exploration-rows-undone.sql");

async function world() {
  const conn = openConnection(TEST_DB);
  const store = storeOver(conn);
  await conn.db.ready;
  const p = await store.createProduct(`Exploration rows ${Math.random()}`);
  const epic = await store.createEpic({ productId: p.id, title: "Placed already" });
  const early = await store.createSession("product", p.id, "Explore early");
  const late = await store.createSession("product", p.id, "Explore late");
  const unordered = await store.createSession("product", p.id, "Explore, nothing ordered");
  const doer = await store.createSession("todo", p.id, "Do", "do");
  const by = (s: { id: string }) => ({ creator: "agent" as const, sessionId: s.id });
  const inEpic = await store.createTodo(p.id, "In the epic", by(early));
  await store.setTodoEpic(BY_PLATFORM, inEpic.id, epic.id);
  await store.placeRow(BY_PLATFORM, p.id, `epic:${epic.id}`, "end");
  const lateFirst = await store.createTodo(p.id, "Late's, ordered first", by(late));
  const earlyOne = await store.createTodo(p.id, "Early's", by(early));
  const lateTwo = await store.createTodo(p.id, "Late's, ordered last", by(late));
  const unorderedOne = await store.createTodo(p.id, "Unordered's", by(unordered));
  const doOne = await store.createTodo(p.id, "A Do's", by(doer));
  const person = await store.createTodo(p.id, "A person's", BY_HUMAN);
  for (const t of [lateFirst, earlyOne, doOne, person, lateTwo]) await store.setUpkeepPosition(BY_PLATFORM, t.id, "end");
  return { conn, store, p, epic, early, late, unordered, lateFirst, earlyOne, lateTwo, unorderedOne, doOne, person };
}

describe("an exploration's lone todos get its row back (AFK-4687)", () => {
  it("places the row of each exploration whose lone todo is in upkeep's order, at the end in that order, and nothing else", async () => {
    const { conn, store, p, epic, early, late } = await world();

    await placeRows(conn);

    const rows = (await store.listPlacements([p.id])).filter((r) => r.position !== null).sort((a, b) => a.position! - b.position!);
    expect(rows.map((r) => r.key)).toEqual([`epic:${epic.id}`, `exploration:${late.id}`, `exploration:${early.id}`]);
    expect(rows[1].placedAt).not.toBeNull();

    // Run again, it changes nothing.
    const once = await store.listPlacements([p.id]);
    await placeRows(conn);
    expect(await store.listPlacements([p.id])).toEqual(once);
  });
});

describe("an exploration's lone todos go back to upkeep (AFK-5668)", () => {
  it("deletes every exploration row, placed or not, and leaves each todo they held at its upkeep position", async () => {
    const { conn, store, p, epic, unordered, lateFirst, earlyOne, lateTwo, unorderedOne, doOne, person } = await world();
    await placeRows(conn);
    // One a person placed since, for an exploration with nothing in upkeep's order.
    await store.placeRow(BY_PLATFORM, p.id, `exploration:${unordered.id}`, "end");
    const positions = async () => new Map((await Promise.all([lateFirst, earlyOne, lateTwo, unorderedOne, doOne, person].map((t) => store.getTodo(t.id)))).map((t) => [t!.id, t!.upkeepPosition]));
    const before = await positions();

    await undoRows(conn);

    expect((await store.listPlacements([p.id])).map((r) => r.key)).toEqual([`epic:${epic.id}`]);
    const after = await positions();
    expect(after).toEqual(before);
    for (const t of [lateFirst, earlyOne, lateTwo]) expect(after.get(t.id)).not.toBeNull();
    expect(after.get(unorderedOne.id)).toBeNull();
    // Each reads as upkeep: the order makes no row of an exploration.
    const placements = new Map((await store.listPlacements([p.id])).map((r) => [r.key, r]));
    const order = productOrder({ productId: p.id, todos: await store.listOpenWork([p.id]), epics: new Map(), placements });
    for (const t of [lateFirst, earlyOne, lateTwo, unorderedOne]) expect(order.rowOf.get(t.id)).toBe(UPKEEP);
    expect(order.rows.map((r) => r.key)).toEqual([`epic:${epic.id}`]);

    // Run again, it changes nothing.
    await undoRows(conn);
    expect((await store.listPlacements([p.id])).map((r) => r.key)).toEqual([`epic:${epic.id}`]);
  });
});
