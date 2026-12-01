// AFK-2957. A parked Do's stored cards and Activity's queued card take its
// line from one shared read: worked out once while nothing is written, and
// again once a table it read is.

import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { GET as activity } from "@/app/api/activity/route";
import { GET as storedQuestions } from "@/app/api/sessions/[id]/stored-questions/route";
import { answerDeferredQuestion, deferQuestion } from "./store/bound/deferred-questions";
import { createProduct, listDueRests, markWaitMet, setTodoOnActivity, setTodoRest, setTodoWait } from "./store/bound/products";
import { createSession } from "./store/bound/sessions";
import { createTodo } from "./store/bound/todo-writes";
import { type ActivityBoard } from "./domain/route-contracts";
import { BY_HUMAN, BY_PLATFORM } from "./domain/todos";
import { LOCAL_CELL_ID, localCell, resumeCell, setLocalCeiling } from "./capacity";
import { queuedSessionLine } from "./answers-queued";
import { macPerson } from "./people";
import { forgetReads } from "./read-memo";
import { countStatements } from "./store/connection";
import { createAccount } from "./store/bound/accounts";
import { setPool } from "./store/bound/pools";

/** The due rests' read (`listDueRests`), which only the shared read makes on these routes. */
const readsDueRests = (sql: string) => /AS held_by_needs/.test(sql);

/** A Do parked on a stored card, answered and untold: its answers queued for a slot. */
async function parkedWithAnswers() {
  const product = await createProduct(`Queued lines ${Math.random()}`);
  // Off a hub only a scripted account starts a session (AFK-2282), so its pool holds one.
  const tag = Math.random().toString(36).slice(2);
  const account = await createAccount(`Queued lines ${tag}`, `/nonexistent/queued-lines-${tag}`, { provider: "scripted" });
  await setPool({ kind: "product", id: product.id }, [{ accountId: account.id }]);
  const todo = await createTodo(product.id, "Parked on a card", BY_HUMAN);
  await setTodoOnActivity(BY_PLATFORM, todo.id, true);
  const session = await createSession("todo", todo.id, "Do", "do");
  await setTodoWait(BY_PLATFORM, todo.id, { on: { kind: "card" }, why: "the user's answer" });
  const q = await deferQuestion({
    productId: product.id,
    todoId: todo.id,
    sessionId: session.id,
    question: "Go on?",
    options: [{ label: "Yes" }, { label: "No" }],
  });
  await answerDeferredQuestion(q.id, ["Yes"], null);
  await markWaitMet(todo.id);
  return { todo, session };
}

async function pane(sessionId: string): Promise<string | null> {
  const res = await storedQuestions(new Request(`http://x/api/sessions/${sessionId}/stored-questions`), {
    params: Promise.resolve({ id: sessionId }),
  });
  return ((await res.json()) as { queued: string | null }).queued;
}

async function board(): Promise<ActivityBoard> {
  // With a request, as Next calls it, so the read memo answers.
  const res = await (activity as unknown as (req: Request) => Promise<Response>)(new Request("http://x/api/activity"));
  return (await res.json()) as ActivityBoard;
}

beforeAll(async () => {
  await macPerson();
});

beforeEach(async () => {
  for (const t of await listDueRests("9999-12-31T00:00:00.000Z")) {
    await setTodoRest(BY_PLATFORM, t.id, null);
    await setTodoOnActivity(BY_PLATFORM, t.id, false);
  }
  await resumeCell(LOCAL_CELL_ID);
  await setLocalCeiling(0);
  forgetReads();
});

describe("a queued Do's line (AFK-2957)", () => {
  it("is worked out once for two looks with nothing written between, and again after a write to a table it reads", async () => {
    const { session } = await parkedWithAnswers();
    const held = queuedSessionLine(`nothing can start on ${(await localCell())!.name}: its ceiling is 0`);

    const twice = await countStatements(async () => [await pane(session.id), await pane(session.id)], { warm: true });
    expect(twice.value).toEqual([held, held]);
    expect(twice.statements.filter(readsDueRests)).toHaveLength(1);

    // The second look reads what a pane with nothing queued reads, and no more.
    const again = await countStatements(() => pane(session.id), { warm: true });
    const quiet = await createSession("todo", (await createTodo((await createProduct(`Quiet ${Math.random()}`)).id, "Not on Activity", BY_HUMAN)).id, "Do", "do");
    const nothing = await countStatements(() => pane(quiet.id), { warm: true });
    expect(again.count).toBeLessThanOrEqual(nothing.count);

    // A write to the cells the admission reads: the next look has the new line.
    await setLocalCeiling(4);
    const after = await countStatements(() => pane(session.id), { warm: true });
    expect(after.value).toBe(queuedSessionLine("resuming now"));
    expect(after.statements.filter(readsDueRests)).toHaveLength(1);
  });

  it("gives the next look no line once the Do parks again", async () => {
    const { session, todo } = await parkedWithAnswers();
    expect(await pane(session.id)).not.toBeNull();
    // The Do resumed and parked again: its wait is unmet, so nothing is queued.
    await setTodoWait(BY_PLATFORM, todo.id, { on: { kind: "card" }, why: "another" });
    expect(await pane(session.id)).toBeNull();
  });

  it("is never read for a Do whose question is unanswered, cold or warm (AFK-8532)", async () => {
    const product = await createProduct(`Unanswered ${Math.random()}`);
    const todo = await createTodo(product.id, "Parked on an unanswered card", BY_HUMAN);
    await setTodoOnActivity(BY_PLATFORM, todo.id, true);
    const session = await createSession("todo", todo.id, "Do", "do");
    await setTodoWait(BY_PLATFORM, todo.id, { on: { kind: "card" }, why: "the user's answer" });
    await deferQuestion({ productId: product.id, todoId: todo.id, sessionId: session.id, question: "Go on?", options: [{ label: "Yes" }, { label: "No" }] });
    // Another Do's answers queued, so the board's queued lines have a row to read.
    await parkedWithAnswers();

    forgetReads();
    const cold = await countStatements(() => pane(session.id), { warm: true });
    const warm = await countStatements(() => pane(session.id), { warm: true });
    expect([cold.value, warm.value]).toEqual([null, null]);
    expect(cold.statements.filter(readsDueRests)).toHaveLength(0);
    expect(warm.statements.filter(readsDueRests)).toHaveLength(0);

    // Only the stored questions' statements: the session, its todo and the todo's open questions.
    expect(cold.statements.map((sql) => /FROM (\w+)/.exec(sql)?.[1])).toEqual(["sessions", "todos", "deferred_questions"]);
  });

  it("is the reason Activity's card draws, from the same computation", async () => {
    const { todo, session } = await parkedWithAnswers();
    const both = await countStatements(async () => Promise.all([board(), pane(session.id)]), { warm: true });
    const [{ cards }, line] = both.value;
    const card = cards.find((c) => c.kind === "todo" && c.todo.id === todo.id);
    expect(card?.kind === "todo" && card.queued?.reason).toBeTruthy();
    expect(line).toBe(queuedSessionLine(card?.kind === "todo" ? card.queued!.reason : ""));
    expect(both.statements.filter(readsDueRests)).toHaveLength(1);
  });
});
