// AFK-13479. A redraft, or a question asked again, within a minute of what
// it replaces stands in that Inbox item: no second push, no second stay,
// and unread again where the earlier one was opened.

import { beforeAll, describe, expect, it } from "vitest";
import { draftAmendment } from "@/lib/store/bound/amendments";
import { connection } from "@/lib/store/bound/connection";
import { deferQuestion, withdrawDeferredQuestion } from "@/lib/store/bound/deferred-questions";
import { getInboxPush, listInboxHistory, newestInboxStayOf } from "@/lib/store/bound/inbox-pushes";
import { createProduct } from "@/lib/store/bound/products";
import { createSession } from "@/lib/store/bound/sessions";
import { createTodo, fileHold } from "@/lib/store/bound/todo-writes";
import { BY_HUMAN } from "@/lib/domain/todos";
import { INBOX_REPLACE_MS, type InboxItem, type InboxPayload } from "./domain/activity";
import { inboxPushTick, markOpened, markSeen, WINDOW_MS, type InboxPushWorld } from "./inbox-push";
import { replacedKeys } from "./inbox-replaces";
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
