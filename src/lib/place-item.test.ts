import { describe, expect, it, vi } from "vitest";
import { answerDeferredQuestion, deferQuestion } from "./store/bound/deferred-questions";
import { createEpic, milestoneOfEpic, setTodoEpic } from "./store/bound/epics";
import { connection } from "./store/bound/connection";
import { addTodoNeed, needsOf } from "./store/bound/needs";
import { createProduct, getTodo } from "./store/bound/products";
import { listPlacements, placeRow, setMilestone, setRowIced } from "./store/bound/roadmap";
import { appendSessionEvent, createSession } from "./store/bound/sessions";
import { createTodo, setTodoState } from "./store/bound/todo-writes";
import { BY_HUMAN, byPerson, bySession, BY_PLATFORM } from "./domain/todos";
import { epicKey, itemKeyOfTodo, milestoneKey, todoKey, UPKEEP } from "./order";
import { readOrders } from "./order-read";
import { itemOfRef, personAnswerRefusal, placeItem, PlaceRefused, type ItemHand } from "./place";
import { decisionStanding, DECISION_WORDS, needTakingDecision, rowKeyOf, alone } from "./order-testing";
import { placeItemTool } from "./tools/exploration";

vi.mock("./ready-sweep", async (actual) => ({ ...(await actual<typeof import("./ready-sweep")>()), nudgeTick: () => {} }));

/**
 * Placing an item (AFK-3594, P4 of AFK-3553's plan): Place's menu on a pane
 * and an exploration's `place_item` put an epic, a milestone, a journey or a
 * lone todo at the top of the Plan, after another item, at the end, or into
 * a milestone, and `place_item` acts only on a person's answer.
 */
const PERSON: ItemHand = { move: { by: "person" }, actor: byPerson({ id: "p1", name: "Laurence" }) };

async function world() {
  const product = await createProduct(`Place item ${Math.random().toString(36).slice(2)}`);
  const epicWith = async (title: string) => {
    const epic = await createEpic({ productId: product.id, title });
    const member = await createTodo(product.id, `${title}'s work`, BY_HUMAN);
    await setTodoEpic(BY_PLATFORM, member.id, epic.id);
    return { epic, member };
  };
  const placed = async () =>
    (await listPlacements([product.id])).filter((p) => p.position !== null).sort((a, b) => a.position! - b.position!);
  return { product, epicWith, placed };
}

describe("placeItem", () => {
  it("puts an epic at the top, at the end and after another item", async () => {
    const { product, epicWith, placed } = await world();
    const a = await epicWith("A");
    const b = await epicWith("B");
    const c = await epicWith("C");
    await placeRow(BY_PLATFORM, product.id, epicKey(a.epic.id), "end");
    await placeRow(BY_PLATFORM, product.id, epicKey(b.epic.id), "end");

    expect(await placeItem(product.id, epicKey(c.epic.id), "top", PERSON)).toMatchObject({ placed: true, moved: false });
    expect((await placed()).map((p) => p.key)).toEqual([epicKey(c.epic.id), epicKey(a.epic.id), epicKey(b.epic.id)]);

    expect(await placeItem(product.id, epicKey(c.epic.id), { after: epicKey(a.epic.id) }, PERSON)).toMatchObject({ moved: true });
    expect((await placed()).map((p) => p.key)).toEqual([epicKey(a.epic.id), epicKey(c.epic.id), epicKey(b.epic.id)]);

    // After the last item is the end.
    await placeItem(product.id, epicKey(c.epic.id), { after: epicKey(b.epic.id) }, PERSON);
    expect((await placed()).map((p) => p.key)).toEqual([epicKey(a.epic.id), epicKey(b.epic.id), epicKey(c.epic.id)]);

    await placeItem(product.id, epicKey(a.epic.id), "end", PERSON);
    expect((await placed()).map((p) => p.key)).toEqual([epicKey(b.epic.id), epicKey(c.epic.id), epicKey(a.epic.id)]);
    expect((await placed()).every((p) => p.movedBy === "person")).toBe(true);
  });

  it("makes a lone todo an item of its own, out of upkeep", async () => {
    const { product, placed } = await world();
    const lone = await createTodo(product.id, "a lone fix", BY_HUMAN);
    expect((await readOrders()).byProduct.get(product.id)!.rowOf.get(lone.id)).toBe("upkeep");

    await placeItem(product.id, todoKey(lone.id), "top", PERSON);
    expect((await placed()).map((p) => p.key)).toEqual([todoKey(lone.id)]);
    expect((await readOrders()).byProduct.get(product.id)!.rowOf.get(lone.id)).toBe(todoKey(lone.id));
  });

  it("refuses an exploration's ref, whose lone todos are upkeep, not a row (AFK-5668)", async () => {
    const { product } = await world();
    const exploration = await createSession("product", product.id, "Explore");
    const lone = await createTodo(product.id, "a lone fix it found", { creator: "agent", sessionId: exploration.id });
    await expect(itemOfRef(exploration.ref!, product.id)).rejects.toThrow(PlaceRefused);
    await expect(placeItem(product.id, `exploration:${exploration.id}`, "end", PERSON)).rejects.toThrow(PlaceRefused);
    const order = (await readOrders()).byProduct.get(product.id)!;
    expect(order.rowOf.get(lone.id)).toBe(UPKEEP);
    expect(order.rows.some((r) => r.key.startsWith("exploration:"))).toBe(false);
  });

  it("reads a todo in an epic, or a milestone, as the item that holds it", async () => {
    const { product, epicWith } = await world();
    const { epic, member } = await epicWith("Docs");
    const milestone = await createTodo(product.id, "Milestone: shipped", BY_HUMAN);
    await setMilestone(BY_PLATFORM, milestone.id, true);
    expect(itemKeyOfTodo((await getTodo(member.id))!)).toBe(epicKey(epic.id));
    expect(await itemOfRef(member.ref, product.id)).toBe(epicKey(epic.id));
    expect(await itemOfRef(milestone.ref, product.id)).toBe(milestoneKey(milestone.id));
    // A row of the member's own would hold nothing, so it is refused.
    await expect(placeItem(product.id, todoKey(member.id), "top", PERSON)).rejects.toThrow(/its epic/);
  });

  it("puts an item into a milestone as the milestone's needs, recorded as whose", async () => {
    const { product, epicWith, placed } = await world();
    const { epic, member } = await epicWith("Watched");
    const second = await createTodo(product.id, "Watched's second", BY_HUMAN);
    await setTodoEpic(BY_PLATFORM, second.id, epic.id);
    const milestone = await createTodo(product.id, "Milestone: installed", BY_HUMAN);
    await setMilestone(BY_PLATFORM, milestone.id, true);
    await addTodoNeed(BY_PLATFORM, milestone.id, member.id);

    const result = await placeItem(product.id, epicKey(epic.id), { milestone: milestone.id }, PERSON);
    // Only what the milestone didn't already need is new.
    expect(result.added).toEqual([second.ref]);
    expect((await needsOf(milestone.id)).needs.map((n) => n.id).sort()).toEqual([member.id, second.id].sort());
    // Nothing is placed by it: the milestone holds them wherever it stands.
    expect(await placed()).toEqual([]);
    await placeRow(BY_PLATFORM, product.id, milestoneKey(milestone.id), "end");
    const order = (await readOrders()).byProduct.get(product.id)!;
    expect(order.rowOf.get(second.id)).toBe(milestoneKey(milestone.id));
  });

  /* AFK-12521: an epic put into a milestone is recorded there, and a todo that joins the epic later joins the milestone. */
  it("records the one milestone an epic was put into, moving it on a second, and keeps the first's needs", async () => {
    const { product, epicWith } = await world();
    const { epic, member } = await epicWith("Orders");
    const milestoneOn = async (title: string) => {
      const m = await createTodo(product.id, title, BY_HUMAN);
      await setMilestone(BY_PLATFORM, m.id, true);
      return m;
    };
    const first = await milestoneOn("The shop takes orders");
    const second = await milestoneOn("The shop ships");
    expect(await milestoneOfEpic(epic.id)).toBeNull();
    await placeItem(product.id, epicKey(epic.id), { milestone: first.id }, PERSON);
    expect(await milestoneOfEpic(epic.id)).toBe(first.id);
    await placeItem(product.id, epicKey(epic.id), { milestone: second.id }, PERSON);
    expect(await milestoneOfEpic(epic.id)).toBe(second.id);
    expect((await needsOf(first.id)).needs.map((n) => n.id)).toEqual([member.id]);
    // A journey or a lone todo put into a milestone records no epic.
    const lone = await createTodo(product.id, "Lone", BY_HUMAN);
    await placeItem(product.id, todoKey(lone.id), { milestone: first.id }, PERSON);
    expect(await milestoneOfEpic(epic.id)).toBe(second.id);
  });

  it("makes a todo filed or moved into an epic a milestone holds that milestone's need, added by whoever wrote it", async () => {
    const { product, epicWith } = await world();
    const { epic } = await epicWith("Orders");
    const other = await epicWith("Elsewhere");
    const milestone = await createTodo(product.id, "The shop takes orders", BY_HUMAN);
    await setMilestone(BY_PLATFORM, milestone.id, true);
    await placeItem(product.id, epicKey(epic.id), { milestone: milestone.id }, PERSON);
    const session = await createSession("product", product.id, "PM", "product_manager");
    const adders = async () =>
      (await connection.db
        .prepare(`SELECT needs_todo_id AS id, added_by_session_id AS "session", added_by_person_id AS "person" FROM todo_needs WHERE todo_id = ?`)
        .all(milestone.id)) as { id: string; session: string | null; person: string | null }[];

    // Filed into it by a session, and moved into it from another epic by a person.
    const filed = await createTodo(product.id, "Card payments", BY_HUMAN);
    await setTodoEpic(bySession(session.id), filed.id, epic.id);
    await setTodoEpic(byPerson({ id: "p2", name: "Jo" }), other.member.id, epic.id);
    const now = await adders();
    expect(now.find((e) => e.id === filed.id)).toMatchObject({ session: session.id, person: null });
    expect(now.find((e) => e.id === other.member.id)).toMatchObject({ session: null, person: "p2" });

    // Leaving the epic keeps the need.
    await setTodoEpic(BY_PLATFORM, filed.id, null);
    expect((await needsOf(milestone.id)).needs.map((n) => n.id)).toContain(filed.id);

    // A todo that needs the milestone joins the epic without closing a loop.
    const after = await createTodo(product.id, "After the milestone", BY_HUMAN);
    await addTodoNeed(BY_PLATFORM, after.id, milestone.id);
    await setTodoEpic(BY_PLATFORM, after.id, epic.id);
    expect((await getTodo(after.id))!.epicId).toBe(epic.id);
    expect((await needsOf(milestone.id)).needs.map((n) => n.id)).not.toContain(after.id);

    // A todo on another product, a closed todo, and any todo once the milestone closes join the epic alone.
    const away = await createProduct(`Away ${Math.random().toString(36).slice(2)}`);
    const theirs = await createTodo(away.id, "Their part", BY_HUMAN);
    await setTodoEpic(BY_PLATFORM, theirs.id, epic.id);
    const shut = await createTodo(product.id, "Already done", BY_HUMAN);
    await setTodoState(BY_PLATFORM, shut.id, "closed", "done");
    await setTodoEpic(BY_PLATFORM, shut.id, epic.id);
    await setTodoState(BY_PLATFORM, milestone.id, "closed", "done");
    const late = await createTodo(product.id, "Late", BY_HUMAN);
    await setTodoEpic(BY_PLATFORM, late.id, epic.id);
    const needs = (await needsOf(milestone.id)).needs.map((n) => n.id);
    for (const t of [theirs, shut, late]) expect(needs).not.toContain(t.id);
  });

  it("refuses an iced item, an after that names nothing placed, and a milestone into itself", async () => {
    const { product, epicWith } = await world();
    const a = await epicWith("A");
    const b = await epicWith("B");
    await setRowIced(BY_PLATFORM, product.id, epicKey(a.epic.id), true);
    await expect(placeItem(product.id, epicKey(a.epic.id), "top", PERSON)).rejects.toBeInstanceOf(PlaceRefused);
    await expect(placeItem(product.id, epicKey(b.epic.id), { after: epicKey(a.epic.id) }, PERSON)).rejects.toThrow(/isn't in this product's Plan/);
    const milestone = await createTodo(product.id, "Milestone", BY_HUMAN);
    await setMilestone(BY_PLATFORM, milestone.id, true);
    await expect(placeItem(product.id, milestoneKey(milestone.id), { milestone: milestone.id }, PERSON)).rejects.toThrow(/into itself/);
  });

  it("refuses, as a placing, a milestone need that would close a loop", async () => {
    const { product } = await world();
    const milestone = await createTodo(product.id, "Milestone", BY_HUMAN);
    await setMilestone(BY_PLATFORM, milestone.id, true);
    const lone = await createTodo(product.id, "Needs the milestone", BY_HUMAN);
    await addTodoNeed(BY_PLATFORM, lone.id, milestone.id);
    await expect(placeItem(product.id, todoKey(lone.id), { milestone: milestone.id }, PERSON)).rejects.toBeInstanceOf(PlaceRefused);
  });

  it("records an exploration's placing as its hand, with the answer it acted on", async () => {
    const { product, epicWith, placed } = await world();
    const { epic } = await epicWith("Watched");
    const exploration = await createSession("product", product.id, "Explore");
    await placeItem(product.id, epicKey(epic.id), "end", {
      move: { by: "exploration", sessionId: exploration.id, answer: "event:42" },
      actor: bySession(exploration.id),
    });
    const [row] = await placed();
    expect(row).toMatchObject({ movedBy: "exploration", movedBySessionId: exploration.id, movedOnAnswer: "event:42" });
  });
});

describe("personAnswerRefusal", () => {
  it("takes a live card's answer a person gave on this session, and nothing else", async () => {
    const product = await createProduct(`Answers ${Math.random().toString(36).slice(2)}`);
    const exploration = await createSession("product", product.id, "Explore");
    const other = await createSession("product", product.id, "Explore");
    const theirs = await appendSessionEvent(exploration.id, "question_answered", {
      question: "Where does Watched go?",
      labels: ["After Docs"],
      by: { id: "p1", name: "Laurence" },
    });
    const nobody = await appendSessionEvent(exploration.id, "question_answered", { question: "q", labels: ["A"] });
    const notAnAnswer = await appendSessionEvent(exploration.id, "status", { status: "idle" });

    expect(await personAnswerRefusal(exploration.id, `event:${theirs.seq}`)).toBeNull();
    expect(await personAnswerRefusal(other.id, `event:${theirs.seq}`)).toMatch(/no answer to a question this session asked/);
    expect(await personAnswerRefusal(exploration.id, `event:${nobody.seq}`)).toMatch(/no person/);
    expect(await personAnswerRefusal(exploration.id, `event:${notAnAnswer.seq}`)).toMatch(/no answer/);
  });

  it("takes a stored card a person answered, never one unanswered or another session's", async () => {
    const product = await createProduct(`Stored ${Math.random().toString(36).slice(2)}`);
    const exploration = await createSession("product", product.id, "Explore");
    const other = await createSession("product", product.id, "Explore");
    const ask = () =>
      deferQuestion({ productId: product.id, todoId: null, sessionId: exploration.id, question: "Where?", options: [{ label: "Top" }, { label: "End" }] });
    const answered = await ask();
    await answerDeferredQuestion(answered.id, ["Top"], null, "person:p1", { id: "p1", name: "Laurence" });
    const open = await ask();

    expect(await personAnswerRefusal(exploration.id, answered.id)).toBeNull();
    expect(await personAnswerRefusal(other.id, answered.id)).toMatch(/no question this session asked/);
    expect(await personAnswerRefusal(exploration.id, open.id)).toMatch(/not answered yet/);
    expect(await personAnswerRefusal(exploration.id, "not-an-id")).toMatch(/no question/);
  });
});

/* AFK-12885: a need that takes a decision refuses no placing; it is left as it was, and the answer names it. */
describe("placing an item whose need takes a decision", () => {
  it.each(DECISION_WORDS)("placeItem places it where the need is %s, brings the plain need, and leaves that one as it was", async (why) => {
    const { product, placed } = await world();
    const item = await alone(product.id, "needs both");
    const plain = await alone(product.id, "a plain need");
    const need = await needTakingDecision(product.id, why);
    await addTodoNeed(BY_PLATFORM, item.id, plain.id);
    await addTodoNeed(BY_PLATFORM, item.id, need.id);
    const before = await decisionStanding(need.id);

    expect(await placeItem(product.id, rowKeyOf(item), "top", PERSON)).toEqual({
      key: rowKeyOf(item),
      placed: true,
      moved: false,
      needs: [plain.ref],
      waiting: [{ ref: need.ref, productId: product.id, why }],
      added: [],
    });
    expect((await placed()).map((p) => p.key)).toEqual([rowKeyOf(plain), rowKeyOf(item)]);
    expect(await decisionStanding(need.id)).toEqual(before);
  });

  it.each(DECISION_WORDS)("place_item places it where the need is %s, and its answer names the need with its word", async (why) => {
    const { product, placed } = await world();
    const exploration = await createSession("product", product.id, "Explore");
    const asked = await deferQuestion({ productId: product.id, todoId: null, sessionId: exploration.id, question: "Where?", options: [{ label: "End" }] });
    await answerDeferredQuestion(asked.id, ["End"], null, "person:p1", { id: "p1", name: "Laurence" });
    const item = await alone(product.id, "filed by the exploration");
    const need = await needTakingDecision(product.id, why);
    await addTodoNeed(BY_PLATFORM, item.id, need.id);
    const before = await decisionStanding(need.id);

    const answer = JSON.parse((await placeItemTool(exploration.id, product.id).run({ item: item.ref, at: "end", answer: asked.id } as never)) as string);
    expect(answer).toMatchObject({ placed: true, moved: false, waitingOnADecision: [`${need.ref} (${why})`] });
    expect((await placed()).map((p) => p.key)).toEqual([rowKeyOf(item)]);
    expect(await decisionStanding(need.id)).toEqual(before);
  });
});
