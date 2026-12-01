import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { openConnection, storeOver } from "../store";
import { BY_HUMAN, BY_PLATFORM } from "../domain/todos";
import { TEST_DB } from "./test-store";

/**
 * The step that makes milestones rows of the order (AFK-3591), run again
 * over a store the suite's own run never saw it on: each open milestone a
 * row at the top in its old lane's order, out of its epic with a dated line
 * saying which, and the rows for an exploration's todos and the unrecorded
 * ones gone.
 */
const SQL = readFileSync(path.join(__dirname, "pg-migrations/20261030022659_order-items.sql"), "utf8");

async function step(conn: ReturnType<typeof openConnection>) {
  for (const statement of SQL.replace(/--.*$/gm, "").split(";").map((s) => s.trim()).filter(Boolean)) {
    await conn.db.prepare(statement).run();
  }
}

describe("milestones become rows of the order (AFK-3591)", () => {
  it("puts each open milestone at the top in its lane's order, takes it out of its epic, and deletes the retired rows", async () => {
    const conn = openConnection(TEST_DB);
    const store = storeOver(conn);
    await conn.db.ready;
    const p = await store.createProduct(`Items ${Math.random()}`);
    const epic = await store.createEpic({ productId: p.id, title: "The cutover" });
    const first = await store.createTodo(p.id, "Milestone: first", BY_HUMAN);
    const second = await store.createTodo(p.id, "Milestone: second", BY_HUMAN);
    const closed = await store.createTodo(p.id, "Milestone: done already", BY_HUMAN);
    const member = await store.createTodo(p.id, "A member", BY_HUMAN);
    await store.updateTodo(BY_PLATFORM, first.id, { body: "What it is." });
    // `second` was marked first, so it leads the lane: the mark as the releases before the step wrote it,
    // a position. AFK-3599 dropped the column, so it stands again for this replay alone.
    await conn.db.prepare("ALTER TABLE todos ADD COLUMN milestone_position double precision").run();
    for (const [i, t] of [second, first, closed].entries()) {
      await conn.db.prepare("UPDATE todos SET milestone_position = ? WHERE id = ?").run(i + 1, t.id);
    }
    for (const t of [first, member]) await store.setTodoEpic(BY_PLATFORM, t.id, epic.id);
    await store.setTodoState(BY_PLATFORM, closed.id, "closed", "done");
    await store.placeRow(BY_PLATFORM, p.id, `epic:${epic.id}`, "end");
    await store.placeRow(BY_PLATFORM, p.id, "exploration:x1", "end");
    await store.placeRow(BY_PLATFORM, p.id, "unrecorded", "end");

    await step(conn);

    const rows = (await store.listPlacements([p.id])).filter((r) => r.position !== null);
    expect(rows.map((r) => r.key)).toEqual([`milestone:${second.id}`, `milestone:${first.id}`, `epic:${epic.id}`]);
    expect(rows[0].placedAt).not.toBeNull();
    const moved = (await store.getTodo(first.id))!;
    expect(moved.epicId).toBeNull();
    expect(moved.body).toMatch(/^What it is\.\n\n\*\*\d{1,2} [A-Z][a-z]{2} \d{4}:\*\* a milestone is an item of the order of its own \(AFK-3591\), so it left epic /);
    expect(moved.body).toContain(`${epic.ref}, The cutover.`);
    // A member stays; a closed milestone gets no row and keeps its epic as it was.
    expect((await store.getTodo(member.id))!.epicId).toBe(epic.id);
    expect((await store.listPlacements([p.id])).some((r) => r.key === `milestone:${closed.id}`)).toBe(false);

    // Run again, it changes nothing.
    const once = await store.listPlacements([p.id]);
    await step(conn);
    expect(await store.listPlacements([p.id])).toEqual(once);
    expect((await store.getTodo(first.id))!.body).toBe(moved.body);
    await conn.db.prepare("ALTER TABLE todos DROP COLUMN milestone_position").run();
  });

  it("reads which open todos name each journey, an epic's criteria standing for a member's and the journey recorder's fix todos left out, and each item's done", async () => {
    const conn = openConnection(TEST_DB);
    const store = storeOver(conn);
    await conn.db.ready;
    const p = await store.createProduct(`Reads ${Math.random()}`);
    const j = await store.addJourney({ productId: p.id, title: "A guest orders", roles: ["Guest"], why: "It is the point." });
    const named = await store.createTodo(p.id, "Names it", BY_HUMAN);
    await store.setTodoAcceptance(BY_PLATFORM, named.id, `1. It orders.\n2. Journey: ${j.ref}, the order form.`);
    // A longer ref with this one at its head, and a mention outside a Journey: line, name nothing.
    const longer = await store.createTodo(p.id, "Names a longer ref", BY_HUMAN);
    await store.setTodoAcceptance(BY_PLATFORM, longer.id, `Journey: ${j.ref}0`);
    const mentions = await store.createTodo(p.id, "Mentions it", BY_HUMAN);
    await store.setTodoAcceptance(BY_PLATFORM, mentions.id, `Like ${j.ref}.\nNo journey: nothing moves.`);
    const epic = await store.createEpic({ productId: p.id, title: "The orders" });
    await store.setEpicAcceptance(epic.id, `Journey: ${j.ref}`);
    const member = await store.createTodo(p.id, "Its epic names it", BY_HUMAN);
    await store.setTodoEpic(BY_PLATFORM, member.id, epic.id);
    const closed = await store.createTodo(p.id, "Named it, done", BY_HUMAN);
    await store.setTodoAcceptance(BY_PLATFORM, closed.id, `Journey: ${j.ref}`);
    await store.setTodoEpic(BY_PLATFORM, closed.id, epic.id);
    await store.setTodoState(BY_PLATFORM, closed.id, "closed", "done");
    // The journey recorder's fix todos name it too, and are upkeep, never its item's (AFK-7101).
    for (const title of ["A replay fix", "A recording fix"]) {
      const fix = await store.createTodo(p.id, title, { creator: "agent", part: "journey_recorder" });
      await store.setTodoAcceptance(BY_PLATFORM, fix.id, `1. It passes.\nJourney: ${j.ref}`);
    }
    const m = await store.createTodo(p.id, "Milestone: orders", BY_HUMAN);
    await store.addTodoNeed(BY_PLATFORM, m.id, closed.id);
    await store.setMilestone(BY_PLATFORM, m.id, true);

    const read = await store.orderItems([p.id]);
    expect(read.journeys).toEqual([{ id: j.id, ref: j.ref, title: "A guest orders", productId: p.id }]);
    expect(read.naming.map((n) => n.todoId).sort()).toEqual([named.id, member.id].sort());
    expect(read.journeyDone).toEqual([{ productId: p.id, journeyId: j.id, n: 1 }]);
    expect(read.epicDone).toEqual([{ productId: p.id, epicId: epic.id, n: 1 }]);
    expect(read.milestoneDone).toEqual([{ productId: p.id, milestoneId: m.id, n: 1 }]);
  });

  it("keeps each journey's done as todos close, reopen and change their criteria, epic or product, and as epics change (AFK-3788)", async () => {
    const conn = openConnection(TEST_DB);
    const store = storeOver(conn);
    await conn.db.ready;
    const p = await store.createProduct(`Kept ${Math.random()}`);
    const other = await store.createProduct(`Kept elsewhere ${Math.random()}`);
    const j = await store.addJourney({ productId: p.id, title: "A guest orders", roles: ["Guest"], why: "It is the point." });
    // What the old read counted: every closed-as-done todo on its product naming it, matched afresh.
    const recount = async (journeyId: string) => {
      const row = (await conn.db
        .prepare(
          `SELECT count(*) AS n FROM journeys j JOIN todos t ON t.product_id = j.product_id LEFT JOIN epics e ON e.id = t.epic_id
            WHERE j.id = ? AND t.state = 'closed' AND t.outcome = 'done'
              AND coalesce(t.acceptance, e.acceptance) ~* ('(?n)^\\s*(\\d+[.)]\\s*)?journey\\s*:.*\\y' || j.ref || '\\y')`,
        )
        .get(journeyId)) as { n: number | string };
      return Number(row.n);
    };
    const kept = async (journeyId: string) => Number(((await conn.db.prepare("SELECT done FROM journeys WHERE id = ?").get(journeyId)) as { done: number }).done);
    const same = async (want: number, journeyId = j.id) => {
      expect(await recount(journeyId)).toBe(want);
      expect(await kept(journeyId)).toBe(want);
    };

    const own = await store.createTodo(p.id, "Names it", BY_HUMAN);
    await store.setTodoAcceptance(BY_PLATFORM, own.id, `Journey: ${j.ref}`);
    await same(0);
    await store.setTodoState(BY_PLATFORM, own.id, "closed", "done");
    await same(1);
    await store.setTodoState(BY_PLATFORM, own.id, "open");
    await same(0);
    await store.setTodoState(BY_PLATFORM, own.id, "closed", "wont_do");
    await same(0);
    await store.setTodoState(BY_PLATFORM, own.id, "open");
    await store.setTodoState(BY_PLATFORM, own.id, "closed", "done");
    await same(1);
    // Criteria edited after the close.
    await store.setTodoAcceptance(BY_PLATFORM, own.id, "Nothing named.");
    await same(0);
    await store.setTodoAcceptance(BY_PLATFORM, own.id, `1. Journey: ${j.ref}, again.`);
    await same(1);

    // A member with no criteria reads its epic's, through its epic's edits, its own and a move out.
    const epic = await store.createEpic({ productId: p.id, title: "The orders" });
    const member = await store.createTodo(p.id, "A member", BY_HUMAN);
    await store.setTodoEpic(BY_PLATFORM, member.id, epic.id);
    await store.setTodoState(BY_PLATFORM, member.id, "closed", "done");
    await same(1);
    await store.setEpicAcceptance(epic.id, `Journey: ${j.ref}`);
    await same(2);
    await store.setTodoAcceptance(BY_PLATFORM, member.id, "Its own, naming nothing.");
    await same(1);
    await store.setTodoAcceptance(BY_PLATFORM, member.id, "");
    await same(2);
    await store.setTodoEpic(BY_PLATFORM, member.id, null);
    await same(1);
    await store.setTodoEpic(BY_PLATFORM, member.id, epic.id);
    await same(2);
    // A member on another product counts under that product's journeys alone.
    const away = await store.createTodo(other.id, "Elsewhere", BY_HUMAN);
    await store.setTodoEpic(BY_PLATFORM, away.id, epic.id);
    await store.setTodoState(BY_PLATFORM, away.id, "closed", "done");
    await same(2);
    await store.setEpicAcceptance(epic.id, "No journey here.");
    await same(1);
    await store.setEpicAcceptance(epic.id, `Journey: ${j.ref}`);
    await same(2);
    // Moved to another product, a todo leaves this product's count.
    await conn.db.prepare("UPDATE todos SET product_id = ? WHERE id = ?").run(other.id, member.id);
    await same(1);
    await conn.db.prepare("UPDATE todos SET product_id = ? WHERE id = ?").run(p.id, member.id);
    await same(2);
    // A deleted epic takes its criteria from its members.
    await conn.db.prepare("DELETE FROM epics WHERE id = ?").run(epic.id);
    await same(1);

    // A journey made after its namers closed counts them as it is made.
    const later = await store.createTodo(p.id, "Names a journey to come", BY_HUMAN);
    const next = await store.addJourney({ productId: p.id, title: "A guest pays", roles: ["Guest"], why: "Money." });
    await store.setTodoAcceptance(BY_PLATFORM, later.id, `Journey: ${next.ref}`);
    await store.setTodoState(BY_PLATFORM, later.id, "closed", "done");
    await same(1, next.id);
    await conn.db.prepare("UPDATE journeys SET done = 0 WHERE id = ?").run(next.id);
    await conn.db.prepare("UPDATE journeys SET ref = ref WHERE id = ?").run(next.id);
    await same(1, next.id);

    // Deleted, a todo leaves the count.
    await conn.db.prepare("DELETE FROM todos WHERE id = ?").run(own.id);
    await same(0);
    expect((await store.orderItems([p.id])).journeyDone).toEqual([{ productId: p.id, journeyId: next.id, n: 1 }]);
  });

  it("counts an epic's done only where it has open work on the product, which is all the order makes a row of (AFK-3788)", async () => {
    const conn = openConnection(TEST_DB);
    const store = storeOver(conn);
    await conn.db.ready;
    const p = await store.createProduct(`Epics ${Math.random()}`);
    const live = await store.createEpic({ productId: p.id, title: "Under way" });
    const delivered = await store.createEpic({ productId: p.id, title: "Delivered" });
    for (const epic of [live, delivered]) {
      const closed = await store.createTodo(p.id, `Done in ${epic.title}`, BY_HUMAN);
      await store.setTodoEpic(BY_PLATFORM, closed.id, epic.id);
      await store.setTodoState(BY_PLATFORM, closed.id, "closed", "done");
    }
    const open = await store.createTodo(p.id, "Still open", BY_HUMAN);
    await store.setTodoEpic(BY_PLATFORM, open.id, live.id);
    expect((await store.orderItems([p.id])).epicDone).toEqual([{ productId: p.id, epicId: live.id, n: 1 }]);
  });
});

