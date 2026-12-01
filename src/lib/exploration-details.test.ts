import { describe, expect, it } from "vitest";
import { createClient } from "@/lib/store/bound/clients";
import { createDoc, deleteDoc, moveDoc, updateDoc } from "@/lib/store/bound/docs";
import { createEpic, setTodoEpic } from "@/lib/store/bound/epics";
import { createProduct } from "@/lib/store/bound/products";
import { appendSessionEvent, createSession } from "@/lib/store/bound/sessions";
import { recordTurnSpend } from "@/lib/store/bound/spend";
import { createTodo, setTodoState } from "@/lib/store/bound/todo-writes";
import { BY_HUMAN, BY_PLATFORM } from "@/lib/domain/todos";
import { explorationDetailsFor } from "@/lib/exploration-details";

let n = 0;
const unique = (name: string) => `${name} ${++n} ${Math.random().toString(36).slice(2)}`;

/* AFK-231: the store's half of the details pane. */
describe("explorationDetailsFor", () => {
  it("reads the yield with each todo's state, and the epics and products it made", async () => {
    const client = await createClient(unique("Detailed"));
    const home = await createProduct(unique("Home"), { clientId: client.id });
    const session = await createSession("product", home.id, "Plan refunds");
    const made = await createProduct(unique("Made"), { clientId: client.id, creatorSessionId: session.id });
    const epic = await createEpic({ productId: home.id, title: "Refunds", creatorSessionId: session.id });
    const open = await createTodo(home.id, "Open one", { creator: "agent", sessionId: session.id });
    const done = await createTodo(home.id, "Done one", { creator: "agent", sessionId: session.id });
    await setTodoState(BY_PLATFORM, done.id, "closed");
    await createTodo(home.id, "Someone else's", BY_HUMAN);

    const details = await explorationDetailsFor(session.id);
    expect(details.created).toEqual([{ id: made.id, name: made.name }]);
    expect(details.epics).toMatchObject([{ ref: epic.ref, title: "Refunds", members: 0, done: 0 }]);
    expect(details.todos.map((r) => [r.todo.ref, r.todo.state, r.live])).toEqual([
      [open.ref, "open", false],
      [done.ref, "closed", false],
    ]);
    expect(details.todos[0].href).toBe(`/todos/${open.ref}`);
    expect(details).not.toHaveProperty("trust");
    expect(details.documents).toEqual([]);
  });

  /* AFK-1592: the yield by epic, whoever made the epic. */
  it("groups the todos it filed by the epic each sits in, its own epics first", async () => {
    const product = await createProduct(unique("Grouped"));
    const session = await createSession("product", product.id, "Plan it");
    const other = await createSession("product", product.id, "Someone else's plan");
    const theirs = await createEpic({ productId: product.id, title: "Theirs", creatorSessionId: other.id });
    const mine = await createEpic({ productId: product.id, title: "Mine", creatorSessionId: session.id });
    const empty = await createEpic({ productId: product.id, title: "Empty", creatorSessionId: session.id });
    const inTheirs = await createTodo(product.id, "In theirs", { creator: "agent", sessionId: session.id });
    await setTodoEpic(BY_PLATFORM, inTheirs.id, theirs.id);
    const theirOwn = await createTodo(product.id, "Their own", { creator: "agent", sessionId: other.id });
    await setTodoEpic(BY_PLATFORM, theirOwn.id, theirs.id);
    await setTodoState(BY_PLATFORM, theirOwn.id, "closed");
    const inMine = await createTodo(product.id, "In mine", { creator: "agent", sessionId: session.id });
    await setTodoEpic(BY_PLATFORM, inMine.id, mine.id);
    await setTodoState(BY_PLATFORM, inMine.id, "closed");
    const lone = await createTodo(product.id, "Lone", { creator: "agent", sessionId: session.id });

    const { groups, todos } = await explorationDetailsFor(session.id);
    expect(groups.map((g) => [g.epic.ref, g.created, g.filed, g.progress.members, g.progress.done, g.progress.open])).toEqual([
      [mine.ref, true, [inMine.ref], 1, 1, 0],
      [empty.ref, true, [], 0, 0, 0],
      [theirs.ref, false, [inTheirs.ref], 2, 1, 1],
    ]);
    expect(groups[2].epic).toMatchObject({ title: "Theirs", href: `/todos/${theirs.ref}` });
    expect(todos.map((r) => r.todo.ref)).toContain(lone.ref);
  });

  it("reads the documents it wrote, edited or moved, with where each lives (AFK-233)", async () => {
    const client = await createClient(unique("Documented"));
    const product = await createProduct(unique("Written"), { clientId: client.id });
    const session = await createSession("product", product.id, "Write things down");
    const onTree = await createDoc({ productId: product.id }, "URLs", "", "", session.id);
    const onPlan = await createDoc({ sessionId: session.id, plan: true }, "The plan", "", "", session.id);
    const edited = await createDoc({ clientId: client.id }, "Engagement", "");
    await updateDoc(edited.id, { content: "a" }, session.id);
    await updateDoc(edited.id, { content: "b" }, session.id);
    const moved = await createDoc({ productId: product.id }, "Stray", "");
    const todo = await createTodo(product.id, "Home for it", BY_HUMAN);
    await moveDoc(moved.id, { todoId: todo.id }, undefined, session.id);
    const gone = await createDoc({ productId: product.id }, "Gone", "", "", session.id);
    await deleteDoc(gone.id);
    await createDoc({ productId: product.id }, "By hand", "");

    const rows = (await explorationDetailsFor(session.id)).documents;
    expect(rows.map((r) => [r.doc.title, r.written, r.edits, r.moves, r.where])).toEqual([
      ["The plan", true, 0, 0, { kind: "session", own: true, record: false, plan: true }],
      ["URLs", true, 0, 0, { kind: "product", name: product.name }],
      ["Engagement", false, 2, 0, { kind: "client", name: client.name }],
      ["Stray", false, 0, 1, { kind: "todo", ref: todo.ref }],
    ]);
    expect(rows[0].href).toContain(`doc=${onPlan.id}`);
    expect(rows[1].href).toContain(`doc=${onTree.id}`);
  });

  it("reads what it has cost off the ledger, and not what the todos it filed cost (AFK-318)", async () => {
    const product = await createProduct(unique("Costly"));
    const session = await createSession("product", product.id, "Plan it");
    expect((await explorationDetailsFor(session.id)).spend).toBeNull();

    const filed = await createTodo(product.id, "Filed", { creator: "agent", sessionId: session.id });
    const doing = await createSession("todo", filed.id, "Do");
    for (const [id, cum] of [
      [session.id, 4],
      [doing.id, 30],
    ] as const) {
      const r = await appendSessionEvent(id, "sdk", { type: "result", total_cost_usd: cum });
      await recordTurnSpend({
        accountId: "default",
        sessionId: id,
        eventSeq: r.seq,
        at: new Date().toISOString(),
        cumUsd: cum,
        cliProcess: `/tmp/cc-socks/${id}.sock`,
      });
    }
    expect((await explorationDetailsFor(session.id)).spend).toMatchObject({ costUsd: 4, sessions: 1 });
  });
});
