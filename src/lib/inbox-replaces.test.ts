// AFK-13479. A redraft, or a question asked again, within a minute of what
// it replaces stands in that Inbox item: no second push, no second stay,
// and unread again where the earlier one was opened. AFK-14537: so does a
// redraft after its document moved, and a question another session of the
// same role re-places, once the item it replaces has left.

import { beforeAll, describe, expect, it, vi } from "vitest";
import { draftAmendment, settleAmendment } from "@/lib/store/bound/amendments";
import { REWRITE_MOVED, STALE_EDIT_NOTE, movedNote } from "@/lib/store/amendments";
import { connection } from "@/lib/store/bound/connection";
import { deferQuestion, getDeferredQuestion, joinInboxItem, listOpenDeferredQuestions, withdrawDeferredQuestion } from "@/lib/store/bound/deferred-questions";
import { askerKey } from "@/lib/store/inbox-cutover";
import { productTools } from "@/lib/harness-mcp";
import type { TextTool } from "./harness-tool";
import type { DeferredQuestion } from "./domain/cards";
import { deliveryCards } from "./delivery-cards";
import { getInboxPush, listInboxHistory, newestInboxStayOf } from "@/lib/store/bound/inbox-pushes";
import { createProduct } from "@/lib/store/bound/products";
import { createSession } from "@/lib/store/bound/sessions";
import { createTodo, fileHold } from "@/lib/store/bound/todo-writes";
import { BY_HUMAN } from "@/lib/domain/todos";
import { INBOX_REPLACE_MS, type InboxItem, type InboxPayload } from "./domain/activity";
import { inboxPushTick, markOpened, markSeen, WINDOW_MS, type InboxPushWorld } from "./inbox-push";
import { joinReplaced, replacedKeys } from "./inbox-replaces";
import { isUnread } from "./inbox-unread";
import { EVERYTHING } from "./sight";

const t0 = new Date("2026-12-04T20:18:00.000Z");
const at = (ms: number) => new Date(t0.getTime() + ms);

let n = 0;
function item(kind: "amendment" | "question", over: Partial<InboxItem> = {}): InboxItem {
  n += 1;
  return {
    key: kind === "amendment" ? `amendment:a${n}-${Math.random()}` : `questions:t${n}-${Math.random()}`,
    kind,
    ref: "AFK-1",
    title: "Let the runs read a credential",
    product: { id: "p1", name: "afk" },
    client: null,
    from: { lead: "afk security lead", trail: null },
    subject: kind === "amendment" ? "Security standard amendment" : "Add staging product",
    snippet: "Let the runs read a credential",
    count: 1,
    at: t0.toISOString(),
    due: null,
    unblocks: [],
    behind: 0,
    unread: true,
    settled: null,
    ...over,
  };
}

/** A scripted world: the Inbox as set, what each arrival replaces, and every push it sends, in order. */
function world(items: InboxItem[], replaces: Record<string, string> = {}) {
  const state = { items };
  const sent: string[][] = [];
  const w: InboxPushWorld = {
    read: async (): Promise<InboxPayload> => ({ items: state.items }),
    watched: () => false,
    notify: async (push) => {
      sent.push(push.keys);
      return 1;
    },
    close: async () => {},
    sightOf: async () => EVERYTHING,
    replaced: async (i) => (replaces[i.key] ? [replaces[i.key]] : []),
  };
  return { state, sent, w };
}

/** Every History row these keys have, once they have all left. */
async function historyOf(keys: string[]) {
  return (await listInboxHistory(null, 500)).filter((s) => keys.includes(s.key));
}

beforeAll(async () => {
  // What stands when the record first starts is taken as seen.
  const { state, w } = world([item("question")]);
  await inboxPushTick(w, at(-10 * 60_000));
  state.items = [];
  await inboxPushTick(w, at(-9 * 60_000));
});

describe("an item standing in the one it replaces", () => {
  it("keeps a pushed amendment's push and stay when a redraft replaces it 4 s later", async () => {
    const first = item("amendment");
    const redraft = item("amendment", { at: at(WINDOW_MS + 4_000).toISOString() });
    const { state, sent, w } = world([first], { [redraft.key]: first.key });
    await inboxPushTick(w, at(0));
    await inboxPushTick(w, at(WINDOW_MS));
    expect(sent).toEqual([[first.key]]);

    state.items = [redraft];
    await inboxPushTick(w, at(WINDOW_MS + 4_000));
    await inboxPushTick(w, at(WINDOW_MS * 3));
    expect(sent).toEqual([[first.key]]);
    expect(await getInboxPush(first.key)).toBeNull();
    expect(await getInboxPush(redraft.key)).toMatchObject({ arrivedAt: at(0).toISOString(), goneAt: null });

    state.items = [];
    await inboxPushTick(w, at(WINDOW_MS * 4));
    const history = await historyOf([first.key, redraft.key]);
    expect(history.map((s) => [s.key, s.arrivedAt, s.row?.subject])).toEqual([[redraft.key, at(0).toISOString(), "Security standard amendment"]]);
  });

  it("pushes once, naming the redraft, where the redraft comes before the first one's push", async () => {
    const first = item("amendment");
    const redraft = item("amendment", { at: at(4_000).toISOString() });
    const { state, sent, w } = world([first], { [redraft.key]: first.key });
    await inboxPushTick(w, at(0));
    state.items = [redraft];
    expect(await inboxPushTick(w, at(4_000))).toBe(WINDOW_MS - 4_000);
    await inboxPushTick(w, at(WINDOW_MS));
    await inboxPushTick(w, at(WINDOW_MS * 3));
    expect(sent).toEqual([[redraft.key]]);
  });

  it("never pushes a redraft already on screen before the tick recorded it", async () => {
    const first = item("amendment");
    const redraft = item("amendment", { at: at(4_000).toISOString() });
    const { state, sent, w } = world([first], { [redraft.key]: first.key });
    await inboxPushTick(w, at(0));
    state.items = [redraft];
    await markSeen([redraft.key], at(3_000));
    await inboxPushTick(w, at(4_000));
    await inboxPushTick(w, at(WINDOW_MS * 3));
    expect(sent).toEqual([]);
  });

  it("keeps a question asked again 14 s after its withdrawal as one stay, unread again since it was opened", async () => {
    const asked = item("question");
    const { state, sent, w } = world([asked], { [asked.key]: asked.key });
    await inboxPushTick(w, at(0));
    await inboxPushTick(w, at(WINDOW_MS));
    await markOpened(asked.key, at(WINDOW_MS + 1_000));
    state.items = [];
    await inboxPushTick(w, at(WINDOW_MS + 10_000));
    expect((await getInboxPush(asked.key))?.goneAt).toBe(at(WINDOW_MS + 10_000).toISOString());

    const again = { ...asked, snippet: "Add staging product, at £20 a month?", at: at(WINDOW_MS + 24_000).toISOString() };
    state.items = [again];
    await inboxPushTick(w, at(WINDOW_MS + 24_000));
    await inboxPushTick(w, at(WINDOW_MS * 4));
    expect(sent).toEqual([[asked.key]]);
    const record = await getInboxPush(asked.key);
    expect(record).toMatchObject({ arrivedAt: at(0).toISOString(), goneAt: null, appearance: again.at });
    expect(isUnread(again, record ?? undefined)).toBe(true);
    const stay = await newestInboxStayOf([asked.key]);
    expect(stay).toMatchObject({ arrivedAt: at(0).toISOString(), goneAt: null });
    expect(stay?.row?.snippet).toBe("Add staging product, at £20 a month?");
  });

  it("arrives anew, and pushes again, where what it replaces left more than a minute before", async () => {
    const asked = item("question");
    const { state, sent, w } = world([asked], { [asked.key]: asked.key });
    await inboxPushTick(w, at(0));
    await inboxPushTick(w, at(WINDOW_MS));
    state.items = [];
    await inboxPushTick(w, at(WINDOW_MS + 1_000));
    const late = at(WINDOW_MS + 1_000 + INBOX_REPLACE_MS + 1_000);
    state.items = [{ ...asked, at: late.toISOString() }];
    await inboxPushTick(w, late);
    await inboxPushTick(w, new Date(late.getTime() + WINDOW_MS));
    expect(sent).toEqual([[asked.key], [asked.key]]);
    expect((await getInboxPush(asked.key))?.arrivedAt).toBe(late.toISOString());
  });

  it("keeps a re-placed question in its predecessor's stay where another session of the role withdrew it 2 s later", async () => {
    const first = item("question");
    const placed = item("question", { at: at(WINDOW_MS + 4_000).toISOString() });
    const { state, sent, w } = world([first], { [placed.key]: first.key });
    await inboxPushTick(w, at(0));
    await inboxPushTick(w, at(WINDOW_MS));
    state.items = [];
    await inboxPushTick(w, at(WINDOW_MS + 2_000));
    state.items = [placed];
    await inboxPushTick(w, at(WINDOW_MS + 6_000));
    await inboxPushTick(w, at(WINDOW_MS * 4));
    expect(sent).toEqual([[first.key]]);
    expect(await getInboxPush(first.key)).toBeNull();
    expect(await getInboxPush(placed.key)).toMatchObject({ arrivedAt: at(0).toISOString(), goneAt: null });
  });

  it("leaves a re-placed question an item of its own, pushed, while its predecessor still holds another", async () => {
    const first = item("question");
    const placed = item("question", { at: at(WINDOW_MS + 4_000).toISOString() });
    const { state, sent, w } = world([first], { [placed.key]: first.key });
    await inboxPushTick(w, at(0));
    await inboxPushTick(w, at(WINDOW_MS));
    state.items = [first, placed];
    await inboxPushTick(w, at(WINDOW_MS + 6_000));
    await inboxPushTick(w, at(WINDOW_MS * 4));
    expect(sent).toEqual([[first.key], [placed.key]]);
    expect(await getInboxPush(first.key)).toMatchObject({ arrivedAt: at(0).toISOString(), goneAt: null });
  });

  it("never takes over an item still listed under its own key", async () => {
    const first = item("amendment");
    const other = item("amendment");
    const { state, sent, w } = world([first], { [other.key]: first.key });
    await inboxPushTick(w, at(0));
    await inboxPushTick(w, at(WINDOW_MS));
    state.items = [first, other];
    await inboxPushTick(w, at(WINDOW_MS + 1_000));
    await inboxPushTick(w, at(WINDOW_MS * 3));
    expect(sent).toEqual([[first.key], [other.key]]);
    expect(await getInboxPush(first.key)).toMatchObject({ goneAt: null });
  });
});

describe("replacedKeys", () => {
  async function trustTodo() {
    const p = await createProduct(`Replaces ${Math.random().toString(36).slice(2)}`);
    const { hold } = await fileHold({ productId: p.id, hold: "trust", title: "Widen it", body: "Why.", action: null, check: null, filedBy: BY_HUMAN, forTodos: [] });
    return { p, trust: hold };
  }

  it("names the amendment a redraft replaced on its trust todo, and nothing for a first draft", async () => {
    const { p, trust } = await trustTodo();
    const draft = (s: string) => draftAmendment({ productId: p.id, trustTodoId: trust.id, sessionId: null, oldString: "old", newString: s, replaceAll: false });
    const first = await draft("new");
    expect(await replacedKeys(item("amendment", { key: `amendment:${first.id}`, at: first.createdAt }))).toEqual([]);
    const redraft = await draft("newer");
    expect(await replacedKeys(item("amendment", { key: `amendment:${redraft.id}`, at: redraft.createdAt }))).toEqual([`amendment:${first.id}`]);

    // Replaced more than a minute before the redraft was drafted, it is another item's.
    await connection.db.prepare("UPDATE policy_amendments SET answered_at = answered_at - interval '61 seconds' WHERE id = ?").run(first.id);
    expect(await replacedKeys(item("amendment", { key: `amendment:${redraft.id}`, at: redraft.createdAt }))).toEqual([]);
  });

  it("names a draft refused because its document moved, and not one refused for another reason", async () => {
    for (const why of [movedNote, STALE_EDIT_NOTE, `${REWRITE_MOVED}: it rewrites version 3, and version 4 is the accepted one`]) {
      const { p, trust } = await trustTodo();
      const draft = (s: string) => draftAmendment({ productId: p.id, trustTodoId: trust.id, sessionId: null, oldString: "old", newString: s, replaceAll: false });
      const refused = await draft("new");
      await settleAmendment(refused.id, "refused", why);
      const redraft = await draft("newer");
      expect(await replacedKeys(item("amendment", { key: `amendment:${redraft.id}`, at: redraft.createdAt }))).toEqual([`amendment:${refused.id}`]);
    }
    const { p, trust } = await trustTodo();
    const draft = (s: string) => draftAmendment({ productId: p.id, trustTodoId: trust.id, sessionId: null, oldString: "old", newString: s, replaceAll: false });
    const refused = await draft("new");
    await settleAmendment(refused.id, "refused", "It can't be written as AFK-1 could not be, as the relationship moved");
    const redraft = await draft("newer");
    expect(await replacedKeys(item("amendment", { key: `amendment:${redraft.id}`, at: redraft.createdAt }))).toEqual([]);
  });

  it("names the item of a question another session of the same role withdrew as re-placed, and no other", async () => {
    const p = await createProduct(`Replaces ${Math.random().toString(36).slice(2)}`);
    const [earlier, later, tech] = await Promise.all([
      createSession("product", p.id, "Ops", "ops_manager"),
      createSession("product", p.id, "Ops", "ops_manager"),
      createSession("product", p.id, "Tech", "tech_lead"),
    ]);
    const ask = (sessionId: string, question: string) =>
      deferQuestion({ productId: p.id, todoId: null, sessionId, question, options: [{ label: "Yes", recommended: true }, { label: "No" }] });
    const asked = (q: { sessionId: string; createdAt: string }) =>
      item("question", { key: `questions:${q.sessionId}`, at: q.createdAt, product: { id: p.id, name: p.name }, question: { sessionId: q.sessionId } as InboxItem["question"] });

    const first = await ask(earlier.id, "Drop the stalled replica slot?");
    const again = await ask(later.id, "Drop the stalled replica slot, now?");
    expect(await replacedKeys(asked(again))).toEqual([]);
    await withdrawDeferredQuestion(first.id, `Re-placed as ${again.id.slice(0, 8)}`);
    expect(await replacedKeys(asked(again))).toEqual([`questions:${earlier.id}`]);

    // Another role's withdrawal naming it, or one naming another question, is not its predecessor.
    const theirs = await ask(tech.id, "Drop the stalled replica slot?");
    const other = await ask(later.id, "Restart afk-pg-1?");
    await withdrawDeferredQuestion(theirs.id, `Re-placed as ${other.id}`);
    expect(await replacedKeys(asked(other))).toEqual([`questions:${earlier.id}`]);

    // Withdrawn more than a minute before the question, it is a new one.
    await connection.db.prepare("UPDATE deferred_questions SET withdrawn_at = withdrawn_at - interval '61 seconds' WHERE id = ?").run(first.id);
    expect(await replacedKeys(asked(again))).toEqual([]);
  });

  it("names no predecessor withdrawn on another product, by a prefix under 8 characters, by a Do, or naming a command placed for it", async () => {
    const [p, elsewhere] = await Promise.all([1, 2].map(() => createProduct(`Replaces ${Math.random().toString(36).slice(2)}`)));
    const [mine, theirs, shy] = await Promise.all([
      createSession("product", p.id, "Ops", "ops_manager"),
      createSession("product", elsewhere.id, "Ops", "ops_manager"),
      createSession("product", p.id, "Ops", "ops_manager"),
    ]);
    const ask = (productId: string, todoId: string | null, sessionId: string) =>
      deferQuestion({ productId, todoId, sessionId, question: "Drop the slot?", options: [{ label: "Yes", recommended: true }, { label: "No" }] });
    const asked = (q: { sessionId: string; todoId: string | null; createdAt: string }) =>
      item("question", { key: `questions:${q.todoId ?? q.sessionId}`, at: q.createdAt, product: { id: p.id, name: p.name }, question: { sessionId: q.sessionId } as InboxItem["question"] });

    const placed = await ask(p.id, null, mine.id);
    await withdrawDeferredQuestion((await ask(elsewhere.id, null, theirs.id)).id, `Re-placed as ${placed.id}`);
    await withdrawDeferredQuestion((await ask(p.id, null, shy.id)).id, `Re-placed as ${placed.id.slice(0, 7)}`);
    // A command placed for the same session is an item of its own (`askerKey`'s ":placed").
    const command = { title: "Drop the slot", why: "It holds WAL.", command: "psql -c 'select 1'", productId: p.id, ref: null };
    const forIt = await deferQuestion({ productId: p.id, todoId: null, sessionId: mine.id, question: "Drop the slot", options: [{ label: "Done", recommended: true }, { label: "Not done" }], forwardedBy: "the ops manager", command });
    await withdrawDeferredQuestion((await ask(p.id, null, shy.id)).id, `Re-placed as ${forIt.id}`);
    expect(await replacedKeys(asked(placed))).toEqual([]);

    const [a, b] = await Promise.all(["One", "Two"].map((t) => createTodo(p.id, t, BY_HUMAN)));
    const [doA, doB] = await Promise.all([createSession("todo", a.id, "Do", "do"), createSession("todo", b.id, "Do", "do")]);
    const next = await ask(p.id, b.id, doB.id);
    await withdrawDeferredQuestion((await ask(p.id, a.id, doA.id)).id, `Re-placed as ${next.id}`);
    expect(await replacedKeys(asked(next))).toEqual([]);
  });

  it("names a question's own item where its asker withdrew a question just before, and not where one was dropped", async () => {
    const p = await createProduct(`Replaces ${Math.random().toString(36).slice(2)}`);
    const todo = await createTodo(p.id, "Live check", BY_HUMAN);
    const session = await createSession("todo", todo.id, "Do", "do");
    const ask = (question: string) =>
      deferQuestion({ productId: p.id, todoId: todo.id, sessionId: session.id, question, options: [{ label: "Yes", recommended: true }, { label: "No" }] });
    const key = `questions:${todo.id}`;

    const dropped = await ask("Add a staging product?");
    await withdrawDeferredQuestion(dropped.id, "it assumed the answer was Yes");
    const next = await ask("Which plan?");
    expect(await replacedKeys(item("question", { key, at: next.createdAt }))).toEqual([]);

    await withdrawDeferredQuestion(next.id, "asking again with the price");
    const again = await ask("Which plan, at £20 a month?");
    expect(await replacedKeys(item("question", { key, at: again.createdAt }))).toEqual([key]);

    // Withdrawn more than a minute before the batch, it is a new question.
    await connection.db.prepare("UPDATE deferred_questions SET withdrawn_at = withdrawn_at - interval '61 seconds' WHERE id = ?").run(next.id);
    expect(await replacedKeys(item("question", { key, at: again.createdAt }))).toEqual([]);
  });
});

// AFK-14540. A question another session of the same role re-places, while
// the item of the one it replaces still lists another question, joins that
// item rather than arriving as a second one.
describe("joinReplaced", () => {
  const options = [{ label: "Yes", recommended: true }, { label: "No" }];

  /** Two ops manager sessions on one product: the earlier's item holds two questions, and the later re-places one of them. */
  async function rePlacing() {
    const p = await createProduct(`Joins ${Math.random().toString(36).slice(2)}`);
    const [earlier, later] = await Promise.all([createSession("product", p.id, "Ops", "ops_manager"), createSession("product", p.id, "Ops", "ops_manager")]);
    const ask = (sessionId: string, question: string) => deferQuestion({ productId: p.id, todoId: null, sessionId, question, options });
    const old = await ask(earlier.id, "Drop the stalled replica slot?");
    const restart = await ask(earlier.id, "Restart afk-pg-1?");
    const placed = await ask(later.id, "Drop the stalled replica slot, now?");
    const tools = await productTools(p.id, later.id, undefined, { ask: vi.fn(async () => "asked") });
    const withdraw = (ids: string[], reason: string) => (tools.find((t) => t.name === "withdraw_questions") as TextTool).run({ questions: ids, reason } as never);
    return { p, earlier, later, old, restart, placed, withdraw };
  }

  const keysOf = async (productId: string) => [...new Set((await listOpenDeferredQuestions(productId)).map(askerKey))];

  it("puts a question re-placed while its predecessor's item still lists another in that item, and its Delivery link with it", async () => {
    const { p, earlier, old, placed, withdraw } = await rePlacing();
    expect(await keysOf(p.id)).toEqual([`questions:${earlier.id}`, `questions:${placed.sessionId}`]);
    await withdraw([old.id], `Re-placed as ${placed.id.slice(0, 8)} with the corrected fill time.`);
    expect((await getDeferredQuestion(placed.id))?.itemKey).toBe(`questions:${earlier.id}`);
    expect(await keysOf(p.id)).toEqual([`questions:${earlier.id}`]);

    const card = { tool: "mcp__harness__delivery", proposal: { kind: "delivery", target: "hub", version: "abc" } };
    expect(deliveryCards([{ ...(await getDeferredQuestion(placed.id))!, card } as DeferredQuestion])).toEqual([{ target: "hub", version: "abc", key: `questions:${earlier.id}` }]);
  });

  it("moves nothing where the predecessor's item has gone, named by another role, or asked more than a minute before", async () => {
    const gone = await rePlacing();
    await withdrawDeferredQuestion(gone.restart.id, "settled in the conversation");
    expect(await joinReplaced(await getDeferredQuestion(gone.old.id).then((q) => q!), `Re-placed as ${gone.placed.id}`)).toEqual([]);
    await gone.withdraw([gone.old.id], `Re-placed as ${gone.placed.id}`);
    expect((await getDeferredQuestion(gone.placed.id))?.itemKey).toBeNull();

    const late = await rePlacing();
    expect(await joinReplaced(late.old, `Re-placed as ${late.placed.id}`, new Date(Date.now() + INBOX_REPLACE_MS + 1_000))).toEqual([]);
    const tech = await createSession("product", late.p.id, "Tech", "tech_lead");
    const theirs = await deferQuestion({ productId: late.p.id, todoId: null, sessionId: tech.id, question: "Drop it?", options });
    expect(await joinReplaced(late.old, `Re-placed as ${theirs.id}`)).toEqual([]);
    expect(await joinReplaced(late.old, `Re-placed as ${late.placed.id.slice(0, 7)}`)).toEqual([]);
    expect(await joinReplaced(late.old, `Re-placed as ${late.placed.id}`)).toEqual([late.placed.id]);
    // Written once: a second withdrawal naming it moves it nowhere else.
    expect(await joinReplaced(late.restart, `Re-placed as ${late.placed.id}`)).toEqual([]);
    expect(await joinInboxItem(late.placed.id, "questions:elsewhere")).toBe(false);
    expect((await getDeferredQuestion(late.placed.id))?.itemKey).toBe(`questions:${late.earlier.id}`);
  });

  it("moves the re-placing's whole batch, and never a Do's question or a command placed for its asker", async () => {
    const { p, earlier, later, old } = await rePlacing();
    const batch = "b-" + Math.random().toString(36).slice(2);
    const head = await deferQuestion({ productId: p.id, todoId: null, sessionId: later.id, question: "Drop it at 10:25?", options, batchId: batch, position: 0 });
    const next = await deferQuestion({ productId: p.id, todoId: null, sessionId: later.id, question: "Then restart?", options, batchId: batch, position: 1 });
    expect((await joinReplaced(old, `Re-placed as ${head.id}`)).sort()).toEqual([head.id, next.id].sort());

    const command = { title: "Drop the slot", why: "It holds WAL.", command: "psql -c 'select 1'", productId: p.id, ref: null };
    const forIt = await deferQuestion({ productId: p.id, todoId: null, sessionId: later.id, question: "Drop the slot", options, forwardedBy: "the ops manager", command });
    expect(await joinReplaced(old, `Re-placed as ${forIt.id}`)).toEqual([]);
    // Nor does a command placed for an asker give up its item, whose sender is the ops manager.
    const placedFor = (title: string) => deferQuestion({ productId: p.id, todoId: null, sessionId: earlier.id, question: title, options, forwardedBy: "the ops manager", command: { ...command, title } });
    const [taken] = await Promise.all([placedFor("Drop the slot"), placedFor("Restart afk-pg-1")]);
    const plain = await deferQuestion({ productId: p.id, todoId: null, sessionId: later.id, question: "Drop it now?", options });
    expect(await joinReplaced(taken, `Re-placed as ${plain.id}`)).toEqual([]);
    const todo = await createTodo(p.id, "Drop it", BY_HUMAN);
    const doSession = await createSession("todo", todo.id, "Do", "do");
    const theirs = await deferQuestion({ productId: p.id, todoId: todo.id, sessionId: doSession.id, question: "Drop it?", options });
    expect(await joinReplaced(old, `Re-placed as ${theirs.id}`)).toEqual([]);
    expect((await getDeferredQuestion(theirs.id))?.itemKey).toBeNull();
  });

  it("never pushes the re-placed question, nor lists it apart, even where a tick ran before the withdrawal", async () => {
    const { p, earlier, old, placed, withdraw } = await rePlacing();
    const key = `questions:${earlier.id}`;
    // The Inbox as the store groups it: one item per key, at its newest question.
    const inbox = async () => {
      const open = await listOpenDeferredQuestions(p.id);
      return [...new Set(open.map(askerKey))].map((k) => {
        const asked = open.filter((q) => askerKey(q) === k);
        const newest = asked.at(-1)!;
        return item("question", { key: k, at: newest.createdAt, product: { id: p.id, name: p.name }, question: { sessionId: asked[0]!.sessionId } as InboxItem["question"] });
      });
    };
    const t = Date.parse(placed.createdAt);
    const { state, sent, w } = world((await inbox()).filter((i) => i.key === key));
    w.replaced = replacedKeys;
    await inboxPushTick(w, new Date(t - WINDOW_MS - 10_000));
    await inboxPushTick(w, new Date(t - 10_000));
    expect(sent).toEqual([[key]]);

    // A tick between the placement and the withdrawal reads it as its own item.
    state.items = await inbox();
    expect(state.items).toHaveLength(2);
    await inboxPushTick(w, new Date(t + 1_000));
    await withdraw([old.id], `Re-placed as ${placed.id}`);
    state.items = await inbox();
    expect(state.items.map((i) => i.key)).toEqual([key]);
    await inboxPushTick(w, new Date(t + 4_000));
    await inboxPushTick(w, new Date(t + WINDOW_MS * 3));
    expect(sent).toEqual([[key]]);
    expect(await getInboxPush(key)).toMatchObject({ goneAt: null });
  });
});
