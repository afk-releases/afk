// AFK-760. The Inbox reads like mail: one list newest first, each row From ·
// Subject · Time, one row per asker, unread until opened. AFK-790: it lists
// only what needs you, and what left says how and by whom it was settled,
// for History.

import { afterEach, describe, expect, it, vi } from "vitest";
import { clearUsageLimit, clearCredentialUnreadable, clearTokenRefused, createAccount, getAccount, markCredentialUnreadable, markTokenRefused, markUsageLimit } from "./store/bound/accounts";
import { createClient, updateClient } from "./store/bound/clients";
import { answerDeferredQuestion, deferQuestion, withdrawDeferredQuestion } from "./store/bound/deferred-questions";
import { keepInboxStayRow, listInboxPushes, openInboxStayRow, recordInboxArrival, recordInboxGone } from "./store/bound/inbox-pushes";
import { setTodoNeeds } from "./store/bound/needs";
import { setPool } from "./store/bound/pools";
import { createProduct, markParkSurfaced, recordLostStart, recordStartFailure, setTodoHold, setTodoIced, setTodoOnActivity, setTodoRest, setTodoWait, todoClosers } from "./store/bound/products";
import { markSessionLimited, appendSessionEvent, createSession, recordSessionStatus, setSessionCliId, setSessionPresence } from "./store/bound/sessions";
import { createTodo, setTodoState } from "./store/bound/todo-writes";
import { clearOrders, queue } from "./order-testing";
import { INBOX_RETURN_MS, INBOX_STUCK_COOL_MS, type InboxItem, type InboxPush } from "./domain/activity";
import { type HarnessSession } from "./domain/sessions";
import { BY_HUMAN, BY_PLATFORM } from "./domain/todos";
import { heldKeys, inboxCount, newestFirst, readInbox, settledRows, stuckArrival, behindOf } from "./inbox";
import { isUnread } from "./inbox-unread";
import { newestDo, plainSnippet, sessionFrom } from "./inbox/shared";
import { questionSettled, questionAsked, questionSubject } from "./inbox/questions";
import { wokenHow } from "./inbox/stuck-history";
import { parkedError } from "./inbox/stuck";
import { RUNNER_DIED_LINE, RUNNER_STOPPED_LINE } from "./runner-protocol";
import { movedLine, podWentLine } from "./cells/moves";
import { RESTARTED_MID_TURN } from "./store/sessions";
import { roleWakes } from "./role-wakes";
import { livePresence } from "./live-presence";
import { liveSessions } from "./live-sessions";
import { spareForAdoption } from "./session-boot-sweep";
import { routeHeard } from "@/lib/adoption-grace";
import { LOST_START_LINE } from "./start-failure";
import { countStatements } from "./store/connection";
import { inboxTime, settledLine } from "./inbox-format";
import { markOpened } from "./inbox-push";
import { draftCard, findingOf } from "./loose-end-drafts";

const tick = () => new Promise((r) => setTimeout(r, 5));

async function ask(productId: string, todoId: string | null, sessionId: string, question: string, header: string | null = null) {
  const q = await deferQuestion({ productId, todoId, sessionId, question, header, options: [{ label: "Yes", recommended: true }, { label: "No" }] });
  await tick();
  return q;
}

const mine = (items: InboxItem[], productId: string) => items.filter((i) => i.product?.id === productId);

describe("the Inbox as one list", () => {
  it("makes a Do's questions one row, From its ref, its subject and time its newest question's", async () => {
    const product = await createProduct("Mail inbox");
    const todo = await createTodo(product.id, "Ask twice", BY_HUMAN);
    const first = await createSession("todo", todo.id, "Do", "do");
    const second = await createSession("todo", todo.id, "Do again", "do");
    await ask(product.id, todo.id, first.id, "Which vault? The first batch asks this.", "Vault");
    const newest = await ask(product.id, todo.id, second.id, "Which region should it live in? And more.");

    const rows = mine((await readInbox()).items, product.id);
    expect(rows).toHaveLength(1);
    const [row] = rows;
    expect(row).toMatchObject({
      key: `questions:${todo.id}`,
      kind: "question",
      ref: todo.ref,
      from: { lead: todo.ref, trail: "Mail inbox Do" },
      subject: "Which region should it live in?",
      snippet: newest.question,
      count: 2,
      at: newest.createdAt,
      unread: true,
      settled: null,
    });
    // The pane answers the first asked.
    expect(row.question!.question).toBe("Which vault? The first batch asks this.");
    expect(row.unblocks.map((u) => u.ref)).toEqual([todo.ref]);
  });

  it("lists what waits further down as Behind it, beyond what it unblocks, iced ones left out (AFK-1021)", async () => {
    const product = await createProduct("Chains");
    const other = await createProduct("Chains elsewhere");
    const todo = await createTodo(product.id, "Ask at the top", BY_HUMAN);
    const direct = await createTodo(product.id, "Waits on the Do", BY_HUMAN);
    const deeper = await createTodo(other.id, "Waits two down", BY_HUMAN);
    const iced = await createTodo(product.id, "Put away", BY_HUMAN);
    const deepest = await createTodo(product.id, "Waits behind the iced one", BY_HUMAN);
    await setTodoNeeds(BY_PLATFORM, direct.id, [todo.ref]);
    await setTodoNeeds(BY_PLATFORM, deeper.id, [direct.ref]);
    await setTodoNeeds(BY_PLATFORM, iced.id, [direct.ref]);
    await setTodoNeeds(BY_PLATFORM, deepest.id, [iced.ref]);
    await setTodoIced(BY_PLATFORM, iced.id, true);
    const session = await createSession("todo", todo.id, "Do", "do");
    await ask(product.id, todo.id, session.id, "Which?");

    const [row] = mine((await readInbox()).items, product.id);
    expect(row.unblocks.map((u) => u.ref)).toEqual([todo.ref, direct.ref]);
    // The item counts them (AFK-1774); its pane reads the list as it opens.
    expect(row.behind).toBe(2);
    // Nearest first, across products; the walk goes through the iced todo but leaves it out.
    expect((await behindOf(todo.id)).map((u) => u.ref)).toEqual([deeper.ref, deepest.ref]);
  });

  it("leaves Behind it empty where nothing lies beyond what it unblocks", async () => {
    const product = await createProduct("No chain");
    const todo = await createTodo(product.id, "Ask alone", BY_HUMAN);
    const session = await createSession("todo", todo.id, "Do", "do");
    await ask(product.id, todo.id, session.id, "Which?");
    const [row] = mine((await readInbox()).items, product.id);
    expect(row.behind).toBe(0);
    expect(await behindOf(todo.id)).toEqual([]);
  });

  it("names a role by its product and job, and an exploration by its product with its ref", async () => {
    const product = await createProduct("Senders");
    const ops = await createSession("product", product.id, "Ops manager", "ops_manager");
    const explore = await createSession("product", product.id, "An exploration");
    await ask(product.id, null, ops.id, "Token on argv?", "Token on argv");
    await ask(product.id, null, explore.id, "How often?", "How often");

    const rows = mine((await readInbox()).items, product.id);
    expect(rows.map((r) => [r.key, r.from])).toEqual([
      [`questions:${explore.id}`, { lead: "Senders exploration", trail: explore.ref }],
      [`questions:${ops.id}`, { lead: "Senders ops manager", trail: null }],
    ]);
    expect(rows.map((r) => r.session?.title)).toEqual(["An exploration", "Ops manager"]);
  });

  it("reads a row until it is opened, and unread again once its asker asks anew", async () => {
    const product = await createProduct("Unread");
    const todo = await createTodo(product.id, "Unread Do", BY_HUMAN);
    const session = await createSession("todo", todo.id, "Do", "do");
    await ask(product.id, todo.id, session.id, "First?");
    const key = `questions:${todo.id}`;
    const row = () => readInbox().then((p) => p.items.find((i) => i.key === key)!);

    expect((await row()).unread).toBe(true);
    // Recorded by the push tick, as it is within seconds of arriving.
    await recordInboxArrival(key, (await row()).at, new Date().toISOString());
    await markOpened(key);
    expect((await row()).unread).toBe(false);
    await ask(product.id, todo.id, session.id, "Second?");
    expect((await row()).unread).toBe(true);
  });

  it("lists only what needs you, and says how each item that left was settled, for History", async () => {
    const product = await createProduct("Settled");
    const answered = await createTodo(product.id, "Answered Do", BY_HUMAN);
    const withdrawn = await createTodo(product.id, "Withdrawn Do", BY_HUMAN);
    const open = await createTodo(product.id, "Still open", BY_HUMAN);
    const [a, w, o] = await Promise.all([answered, withdrawn, open].map((t) => createSession("todo", t.id, "Do", "do")));
    const qa = await ask(product.id, answered.id, a.id, "Which plan?", "Plan");
    const qw = await ask(product.id, withdrawn.id, w.id, "Which name?", "Name");
    await ask(product.id, open.id, o.id, "Which colour?", "Colour");

    // The push tick's record, as it stood while each was in the Inbox.
    const before = new Date(Date.now() - 60_000).toISOString();
    for (const t of [answered, withdrawn]) await recordInboxArrival(`questions:${t.id}`, null, before, before);
    await answerDeferredQuestion(qa.id, ["No"], null);
    await withdrawDeferredQuestion(qw.id, "overtaken by the next todo");
    const now = new Date();
    for (const t of [answered, withdrawn]) await recordInboxGone(`questions:${t.id}`, now.toISOString());

    // Needs you: no crossed-out rows, and the count is the list.
    const rows = mine((await readInbox(now)).items, product.id);
    expect(rows.map((r) => r.key)).toEqual([`questions:${open.id}`]);
    expect(rows[0].settled).toBeNull();
    expect(rows[0].session).toMatchObject({ id: o.id, title: "Still open" });
    expect(inboxCount({ items: rows })).toBe(1);

    // History's rows, as the push tick writes them onto the stays.
    const gone = (await listInboxPushes()).filter((r) => r.key === `questions:${answered.id}` || r.key === `questions:${withdrawn.id}`);
    const settled = await settledRows(gone);
    const byTodo = (id: string) => settled.find((r) => r.key === `questions:${id}`)!;
    expect(byTodo(answered.id).settled).toMatchObject({ how: "Answered by you", then: " (No)" });
    expect(byTodo(withdrawn.id).settled).toEqual({
      how: "Withdrawn by the Do",
      at: expect.any(String),
      then: ": overtaken by the next todo",
    });
    expect(byTodo(answered.id)).toMatchObject({ subject: "Plan", from: { lead: answered.ref } });
    // Its pane is its asking session, headed by its todo's title (AFK-763).
    expect(byTodo(answered.id).session).toMatchObject({ id: a.id, title: "Answered Do" });
    expect(byTodo(answered.id)).not.toHaveProperty("sessionId");
  });

  it("says who closed an ask: you, its check, or the session that closed it", async () => {
    const product = await createProduct("Closers");
    const ops = await createSession("product", product.id, "Ops manager", "ops_manager");
    const [mine1, theirs, checked, old] = await Promise.all(
      ["By you", "By the ops manager", "By its check", "Before the record"].map((t) => createTodo(product.id, t, BY_HUMAN)),
    );
    await setTodoState(BY_PLATFORM, mine1.id, "closed", "done", "user");
    await setTodoState(BY_PLATFORM, theirs.id, "closed", "done", ops.id);
    await setTodoState(BY_PLATFORM, checked.id, "closed", "done", "check");
    await setTodoState(BY_PLATFORM, old.id, "closed", "done");
    const stamp = new Date().toISOString();
    const gone = [mine1, theirs, checked, old].map((t) => ({
      key: `ask:${t.id}`, appearance: null, arrivedAt: stamp, pushedAt: null, seenAt: null, openedAt: null, tag: null, goneAt: stamp, clearedAt: null,
    }));
    const how = new Map((await settledRows(gone)).map((r) => [r.key, r.settled!]));
    expect(how.get(`ask:${mine1.id}`)).toMatchObject({ how: "Done by you", then: "" });
    expect(how.get(`ask:${theirs.id}`)).toMatchObject({ how: "Closed by Closers ops manager" });
    expect(how.get(`ask:${checked.id}`)).toMatchObject({ how: "Done", then: ": the check passed" });
    expect(how.get(`ask:${old.id}`)).toMatchObject({ how: "Done", then: "" });
    // A reopen forgets who closed it.
    await setTodoState(BY_PLATFORM, mine1.id, "open");
    expect((await todoClosers([mine1.id])).has(mine1.id)).toBe(false);
  });
});

describe("a conversation you are having from the Inbox (AFK-790)", () => {
  const row = (over: Partial<InboxPush>): InboxPush => ({
    key: "stuck:s1", appearance: null, arrivedAt: "2026-10-12T10:00:00.000Z", pushedAt: null, seenAt: null, openedAt: null, tag: null, goneAt: null, clearedAt: null, ...over,
  });

  it("is a stuck item opened in the stay still going, and nothing else", () => {
    expect(heldKeys([row({ openedAt: "2026-10-12T10:01:00.000Z" })])).toEqual(new Set(["stuck:s1"]));
    // Opened in an earlier stay, not this one.
    expect(heldKeys([row({ openedAt: "2026-10-12T09:00:00.000Z" })]).size).toBe(0);
    // The stay is over.
    expect(heldKeys([row({ openedAt: "2026-10-12T10:01:00.000Z", goneAt: "2026-10-12T10:05:00.000Z" })]).size).toBe(0);
    // Not opened, or not a session.
    expect(heldKeys([row({}), row({ key: "questions:t1", openedAt: "2026-10-12T10:01:00.000Z" })]).size).toBe(0);
  });

  it("stays listed while it waits on you in your own turn, and while you have it on screen, and Explorations does not count it", async () => {
    const product = await createProduct("Talking");
    const session = await createSession("product", product.id, "An exploration");
    const live = {
      id: session.id, status: "idle" as const, statusSince: new Date(Date.now() - 10 * 60_000).toISOString(),
      rest: { state: "needs_you" as const, line: "Which one?", at: new Date().toISOString() }, userTurn: false, wokenByRoute: false,
    };
    const listLive = vi.spyOn(liveSessions, "listLive").mockReturnValue([live] as never);
    const watched = vi.spyOn(livePresence, "isWatched").mockReturnValue(false);
    const key = `stuck:${session.id}`;
    const listed = async () => mine((await readInbox()).items, product.id).find((i) => i.key === key);
    try {
      expect((await listed())?.stuck?.why).toBe("asking");
      await recordInboxArrival(key, null, new Date(Date.now() - 5 * 60_000).toISOString(), new Date().toISOString());
      await markOpened(key);

      // You typed: your turn, and it is working while you watch.
      Object.assign(live, { userTurn: true, status: "running", rest: null });
      watched.mockReturnValue(true);
      expect((await listed())?.stuck?.why).toBe("talking");
      // It asks back; you move away: still yours, whoever started the turn.
      Object.assign(live, { status: "idle", rest: { state: "needs_you", line: "And this?", at: new Date().toISOString() } });
      watched.mockReturnValue(false);
      expect((await listed())?.stuck?.why).toBe("asking");
      const ids = new Set((await readInbox()).items.flatMap((i) => (i.stuck?.sessionId ? [i.stuck.sessionId] : [])));
      expect(ids.has(session.id)).toBe(true);
      // Working, and you have moved away: it no longer needs you.
      Object.assign(live, { status: "running", rest: null });
      expect(await listed()).toBeUndefined();
    } finally {
      listLive.mockRestore();
      watched.mockRestore();
    }
  });
});

describe("a stuck item's time, and its cool-down (AFK-791)", () => {
  afterEach(() => vi.restoreAllMocks());
  const later = (ms: number) => new Date(Date.now() + ms);

  it("lists a Do parked with nothing to wake it at its park time, once it has cooled", async () => {
    const product = await createProduct("Parked arrival");
    const todo = await createTodo(product.id, "Parked Do", BY_HUMAN);
    await setTodoOnActivity(BY_PLATFORM, todo.id, true);
    const run = await createSession("todo", todo.id, "Do", "do");
    const ended = await appendSessionEvent(run.id, "session_ended", { by: "finished" });
    const key = `stuck:${todo.id}`;

    expect((await readInbox()).items.find((i) => i.key === key)).toBeUndefined();
    const row = (await readInbox(later(INBOX_STUCK_COOL_MS + 1_000))).items.find((i) => i.key === key)!;
    expect(row).toMatchObject({ kind: "stuck", at: ended.createdAt, stuck: { why: "parked", sessionId: run.id } });
    expect(row.stuck?.parkedBy).toBeUndefined();
  });

  // AFK-5675: End it's hint reads whether the todo has a place, from the orders' shared reading.
  it("says whether a parked Do's todo has a place in the order", async () => {
    const product = await createProduct("Parked places");
    const inOrder = await createTodo(product.id, "In upkeep's order", BY_HUMAN);
    const unplaced = await createTodo(product.id, "Nowhere in the order", BY_HUMAN);
    await queue([inOrder.id]);
    for (const t of [inOrder, unplaced]) {
      await setTodoOnActivity(BY_PLATFORM, t.id, true);
      const run = await createSession("todo", t.id, "Do", "do");
      await appendSessionEvent(run.id, "session_ended", { by: "finished" });
    }
    // The server's first sighting starts each item's cool-down (AFK-3127).
    await readInbox();
    const items = (await readInbox(later(INBOX_STUCK_COOL_MS + 1_000))).items;
    expect(items.find((i) => i.key === `stuck:${inOrder.id}`)?.stuck).toMatchObject({ why: "parked", placed: true });
    expect(items.find((i) => i.key === `stuck:${unplaced.id}`)?.stuck).toMatchObject({ why: "parked", placed: false });
  });

  // AFK-3127: a revive clears a Do's wait a moment before its session is
  // live. A read in that gap sees nothing live and no wait, on a park its
  // last words date long ago; it cools from when it was first seen so.
  it("cools a park from when it was first seen, not from its last words", async () => {
    const product = await createProduct("Revive gap");
    const todo = await createTodo(product.id, "Woken by its Verify", BY_HUMAN);
    await setTodoOnActivity(BY_PLATFORM, todo.id, true);
    const run = await createSession("todo", todo.id, "Do", "do");
    await appendSessionEvent(run.id, "session_ended", { by: "finished" });
    await setTodoWait(BY_PLATFORM, todo.id, { on: { kind: "todo", todoId: todo.id, ref: todo.ref }, why: "its Verify" });
    const key = `stuck:${todo.id}`;

    // Waiting an hour: not stuck.
    expect((await readInbox(later(3_600_000))).items.find((i) => i.key === key)).toBeUndefined();
    // The revive clears the wait: the gap's read sees a park an hour old, and lists nothing.
    await setTodoRest(BY_PLATFORM, todo.id, null);
    expect((await readInbox(later(3_600_000))).items.find((i) => i.key === key)).toBeUndefined();
    // Live again by the next read, it is forgotten; parked again, it cools afresh.
    await setTodoWait(BY_PLATFORM, todo.id, { on: { kind: "todo", todoId: todo.id, ref: todo.ref }, why: "its landing" });
    expect((await readInbox(later(3_601_000))).items.find((i) => i.key === key)).toBeUndefined();
    await setTodoRest(BY_PLATFORM, todo.id, null);
    expect((await readInbox(later(3_602_000))).items.find((i) => i.key === key)).toBeUndefined();
    // Still parked past the cool-down from that sighting, it is stuck, at its park time.
    expect((await readInbox(later(3_602_000 + INBOX_STUCK_COOL_MS))).items.find((i) => i.key === key)).toMatchObject({ stuck: { why: "parked" } });
  });

  // AFK-3127: after a restart, a Do whose runner is still coming back is not parked.
  it("lists no parked row for a Do whose session waits to be adopted", async () => {
    const product = await createProduct("Adopting");
    const todo = await createTodo(product.id, "Waiting on its suite", BY_HUMAN);
    await setTodoOnActivity(BY_PLATFORM, todo.id, true);
    const run = await createSession("todo", todo.id, "Do", "do");
    await appendSessionEvent(run.id, "session_ended", { by: "finished" });
    const key = `stuck:${todo.id}`;
    spareForAdoption([run.id]);
    routeHeard();
    try {
      await readInbox();
      expect((await readInbox(later(INBOX_STUCK_COOL_MS + 1_000))).items.find((i) => i.key === key)).toBeUndefined();
    } finally {
      spareForAdoption([]);
    }
    await readInbox();
    expect((await readInbox(later(INBOX_STUCK_COOL_MS + 1_000))).items.find((i) => i.key === key)).toMatchObject({ stuck: { why: "parked" } });
  });

  // AFK-2973: a Do afk parked from its rest says why, which its pane words.
  it("says why afk parked a parked Do", async () => {
    const product = await createProduct("Parked on a hung task");
    const todo = await createTodo(product.id, "Hung Do", BY_HUMAN);
    await setTodoOnActivity(BY_PLATFORM, todo.id, true);
    const run = await createSession("todo", todo.id, "Do", "do");
    const ended = await appendSessionEvent(run.id, "session_ended", { by: "afk", parked: "waiting" });

    await readInbox();
    const row = (await readInbox(later(INBOX_STUCK_COOL_MS + 1_000))).items.find((i) => i.key === `stuck:${todo.id}`)!;
    expect(row).toMatchObject({ kind: "stuck", at: ended.createdAt, stuck: { why: "parked", sessionId: run.id, parkedBy: "waiting" } });
  });

  // AFK-10914: a Do the hour ceiling parked on its own sandbox copy has that wait to wake it, so it is no parked item.
  it("lists no parked row for a Do waiting on its own sandbox copy", async () => {
    const product = await createProduct("Waiting on its copy");
    const todo = await createTodo(product.id, "Copy Do", BY_HUMAN);
    await setTodoOnActivity(BY_PLATFORM, todo.id, true);
    const run = await createSession("todo", todo.id, "Do", "do");
    await appendSessionEvent(run.id, "session_ended", { by: "finished" });
    await setTodoWait(BY_PLATFORM, todo.id, { on: { kind: "copy", group: "afk-tw-afk-3-kind", name: "kind", state: "queued", place: 2 }, why: "its kind copy" });

    await readInbox();
    expect((await readInbox(later(INBOX_STUCK_COOL_MS + 1_000))).items.find((i) => i.key === `stuck:${todo.id}`)).toBeUndefined();
  });

  // AFK-7028: what its park left ahead of main comes from the park's event, with no git read here.
  it("carries what afk's park left ahead of main onto the parked Do's card", async () => {
    const product = await createProduct("Parked ahead of main");
    const todo = await createTodo(product.id, "Ahead Do", BY_HUMAN);
    await setTodoOnActivity(BY_PLATFORM, todo.id, true);
    const run = await createSession("todo", todo.id, "Do", "do");
    const ahead = { branches: [{ repo: "app", branch: `s/${todo.ref}/fix`, head: "abc1234" }], docs: [{ id: "d1", title: "Testing", version: 2 }], moreDocs: 0 };
    await appendSessionEvent(run.id, "session_ended", { by: "afk", parked: "waiting", ahead });

    await readInbox();
    const row = (await readInbox(later(INBOX_STUCK_COOL_MS + 1_000))).items.find((i) => i.key === `stuck:${todo.id}`)!;
    expect(row.stuck).toMatchObject({ why: "parked", parkedBy: "waiting", ahead });
  });

  // AFK-6041: a parked Do whose newest session stopped on an error carries it, read in the same one statement.
  it("carries the error a parked Do's session stopped on, and whether its runner died again soon after a revive", async () => {
    const product = await createProduct("Parked on an error");
    const parked = async (title: string, events: [string, Record<string, unknown>][]) => {
      const todo = await createTodo(product.id, title, BY_HUMAN);
      await setTodoOnActivity(BY_PLATFORM, todo.id, true);
      const run = await createSession("todo", todo.id, "Do", "do");
      for (const [type, payload] of events) await appendSessionEvent(run.id, type, payload);
      return todo;
    };
    const died = await parked("Runner died", [["session_ended", { by: "finished" }], ["user_input", { text: "Go on" }], ["error", { message: "its runner died" }]]);
    const again = await parked("Died again", [["runner_lost", { kind: "mid_turn", cause: "runner_died" }], ["error", { message: "its runner died", lost: "mid_turn" }]]);
    const failing = await parked("Claude.ai failing", [["error", { message: "Claude.ai has been failing for 4h (8 attempts). Retrying stopped — send a message to pick it up." }]]);
    const ended = await parked("Ended after its error", [["error", { message: "its runner died" }], ["session_ended", { by: "finished" }]]);
    // AFK-8214: a revive whose new pod was refused stopped on an error, though the message names a pod.
    const refused = "its pod in Acme's cell was refused: Failed to create Pod";
    const refusedRevive = await parked("Revive refused", [["runner_lost", { kind: "mid_turn", cause: "runner_died" }], ["error", { message: refused }]]);

    await readInbox();
    const items = (await readInbox(later(INBOX_STUCK_COOL_MS + 1_000))).items;
    const stuckOf = (todoId: string) => items.find((i) => i.key === `stuck:${todoId}`)?.stuck;
    expect(stuckOf(died.id)).toMatchObject({ why: "parked", stopped: { message: "its runner died", runner: true } });
    expect(stuckOf(died.id)?.stopped?.again).toBeUndefined();
    expect(stuckOf(died.id)?.stopped?.gaveUp).toBeUndefined();
    expect(stuckOf(again.id)?.stopped).toMatchObject({ runner: true, again: expect.any(Number) });
    expect(stuckOf(failing.id)?.stopped).toEqual({ message: "Claude.ai has been failing for 4h (8 attempts). Retrying stopped — send a message to pick it up.", runner: false });
    expect(stuckOf(ended.id)).toMatchObject({ why: "parked" });
    expect(stuckOf(ended.id)?.stopped).toBeUndefined();
    expect(stuckOf(refusedRevive.id)?.stopped).toEqual({ message: refused, runner: false });

    // One statement for them all: a fifth parked Do on an error reads no more.
    const four = await countStatements(() => readInbox(later(INBOX_STUCK_COOL_MS + 1_000)));
    await parked("Another runner died", [["error", { message: "its pod was evicted", lost: "mid_turn" }]]);
    await readInbox();
    const five = await countStatements(() => readInbox(later(INBOX_STUCK_COOL_MS + 1_000)));
    expect(five.count, five.statements.join("\n---\n")).toBe(four.count);
  });

  // AFK-6041: why afk left a runner down, from its error's `lost` mark and its last revive.
  it("says a revive gave up once the 12 hours have passed on a lost runner, and not before", () => {
    const at = "2026-11-09T09:28:30.000Z";
    const t = Date.parse(at);
    expect(parkedError({ message: "its runner died", lost: true, at, revivedAt: null }, t + 11 * 3_600_000)).toEqual({ message: "its runner died", runner: true });
    expect(parkedError({ message: "its runner died", lost: true, at, revivedAt: null }, t + 12 * 3_600_000)).toEqual({ message: "its runner died", runner: true, gaveUp: true });
    // Unmarked, nothing tried to revive it, so nothing gave up.
    expect(parkedError({ message: "its runner died", lost: false, at, revivedAt: null }, t + 13 * 3_600_000)).toEqual({ message: "its runner died", runner: true });
    // Died 95 s after its revive: again, however long ago.
    expect(parkedError({ message: "its runner died", lost: true, at, revivedAt: new Date(t - 95_000).toISOString() }, t + 13 * 3_600_000)).toEqual({ message: "its runner died", runner: true, again: 95 });
    // A revive longer ago than the quiet window is no reason.
    expect(parkedError({ message: "its runner died", lost: false, at, revivedAt: new Date(t - 3_600_000).toISOString() }, t)).toEqual({ message: "its runner died", runner: true });
    expect(parkedError({ message: RESTARTED_MID_TURN, lost: false, at, revivedAt: null }, t).runner).toBe(false);
  });

  // AFK-8214: a runner's death is read from the lines afk writes when it loses one, never from a word they share.
  it("reads a runner death from afk's own loss lines, and a start that never came up as an error", () => {
    const at = "2026-11-17T10:20:00.000Z";
    const runner = (message: string) => parkedError({ message, lost: false, at, revivedAt: null }, Date.parse(at)).runner;
    const losses = [
      RUNNER_DIED_LINE,
      RUNNER_STOPPED_LINE,
      movedLine("evicted", null, 6 * 1024 ** 3),
      `${movedLine("oom_killed", null, 8 * 1024 ** 3, "no node of Acme's cell holds that much")}, so it was not revived`,
      podWentLine("preempted", null),
      // An admission cell's lines, as sessions from before every cell placed by Kubernetes carry them (AFK-11053).
      "its pod ran out of memory at 4.5 GiB",
      "its pod ran out of memory",
      "its pod was evicted: The node was low on resource: memory.",
      "its pod was evicted",
      "its pod ran out of memory again, 95s after its revive, so it was not revived again",
      "its pod was evicted again, 95s after its revive, so it was not revived again",
    ];
    for (const message of losses) expect(runner(message), message).toBe(true);
    const errors = [
      "its pod in Acme's cell was refused: Failed to create Pod: admission webhook denied the request",
      "its runner in Acme's cell did not say hello within 20 min",
      "reading afk/runner:08bef91aef3f in the cell's Zot answered 401",
      "the branch moved under the landing, so it stopped",
    ];
    for (const message of errors) {
      expect(runner(message), message).toBe(false);
      expect(parkedError({ message, lost: false, at, revivedAt: null }, Date.parse(at))).toEqual({ message, runner: false });
    }
  });

  // AFK-3841: a failed start the ready sweep will try again is not the person's.
  it("lists nothing for a failed start the sweep will retry, past the cool-down and inside a 4-minute backoff", async () => {
    const product = await createProduct("Retry coming");
    const failed = async (title: string) => {
      const todo = await createTodo(product.id, title, BY_HUMAN);
      await setTodoOnActivity(BY_PLATFORM, todo.id, true);
      const run = await createSession("todo", todo.id, "Do", "do");
      await recordSessionStatus(run.id, "error");
      return { todo, run };
    };
    // A runner that died before it came up, three times: a 4-minute backoff.
    const died = await failed("Runner died");
    for (let i = 0; i < 3; i++) await recordStartFailure(died.todo.id, "didn't start · its runner died");
    // A start the restart took (AFK-3841).
    const lost = await failed("Lost to a restart");
    await recordLostStart(lost.todo.id, LOST_START_LINE);
    // One with a resume handle: nothing retries it, so it is still the person's.
    const handled = await failed("Has a handle");
    await recordStartFailure(handled.todo.id, "didn't start · its runner died");
    await setSessionCliId(handled.run.id, "cli-handled");

    // The server's first sighting starts each item's cool-down (AFK-3127).
    await readInbox();
    const keys = new Set((await readInbox(later(INBOX_STUCK_COOL_MS + 1_000))).items.map((i) => i.key));
    expect(keys.has(`stuck:${died.todo.id}`)).toBe(false);
    expect(keys.has(`stuck:${lost.todo.id}`)).toBe(false);
    expect(keys.has(`stuck:${handled.todo.id}`)).toBe(true);
  });

  // AFK-3841: the retry check reads the board's failed starts in one statement, never one per todo.
  it("makes the same statements at one failed start the sweep will retry as at four", async () => {
    const product = await createProduct("Retries counted");
    const lostStart = async () => {
      const todo = await createTodo(product.id, "Lost to a restart", BY_HUMAN);
      await setTodoOnActivity(BY_PLATFORM, todo.id, true);
      const run = await createSession("todo", todo.id, "Do", "do");
      await recordSessionStatus(run.id, "error");
      await recordLostStart(todo.id, LOST_START_LINE);
      return todo;
    };
    const first = await lostStart();
    // The paces keep a reading of their own, which the orders read for End it's hint (AFK-5675): warm it first.
    await readInbox(later(INBOX_STUCK_COOL_MS + 1_000));
    const one = await countStatements(() => readInbox(later(INBOX_STUCK_COOL_MS + 1_000)));
    const more = [await lostStart(), await lostStart(), await lostStart()];
    const four = await countStatements(() => readInbox(later(INBOX_STUCK_COOL_MS + 1_000)));
    expect(four.count, four.statements.join("\n---\n")).toBe(one.count);
    const keys = new Set(four.value.items.map((i) => i.key));
    for (const todo of [first, ...more]) expect(keys.has(`stuck:${todo.id}`)).toBe(false);
  });

  it("lists no stuck row for a clock rest put to its filer that is still ahead of its hour (AFK-1169)", async () => {
    const product = await createProduct("Surfaced soak");
    const resting = await createTodo(product.id, "Soaking", BY_HUMAN);
    const waiting = await createTodo(product.id, "Waiting on a todo", BY_HUMAN);
    for (const todo of [resting, waiting]) {
      await setTodoOnActivity(BY_PLATFORM, todo.id, true);
      const run = await createSession("todo", todo.id, "Do", "do");
      await appendSessionEvent(run.id, "session_ended", { by: "finished" });
    }
    await setTodoRest(BY_PLATFORM, resting.id, { at: later(3 * 86_400_000).toISOString(), why: "the week's soak", for: "proving" });
    await setTodoWait(BY_PLATFORM, waiting.id, { on: { kind: "todo", todoId: resting.id, ref: resting.ref }, why: "its soak" });
    await markParkSurfaced(resting.id);
    await markParkSurfaced(waiting.id);

    const items = (await readInbox(later(INBOX_STUCK_COOL_MS + 1_000))).items;
    expect(items.find((i) => i.key === `stuck:${resting.id}`)).toBeUndefined();
    // A park on a plain todo, put to its filer, is Blocked: no row either (AFK-1177).
    expect(items.find((i) => i.key === `stuck:${waiting.id}`)).toBeUndefined();
  });

  it("lists no stuck row for a park put to its filer on an ask, a peer or a todo, and one for a park on nothing (AFK-1177)", async () => {
    const product = await createProduct("Surfaced waits");
    const ask = await createTodo(product.id, "Wipe the Mac", BY_HUMAN);
    await setTodoHold(ask.id, "ask", null, null);
    const plain = await createTodo(product.id, "Plain work", BY_HUMAN);
    const onAsk = await createTodo(product.id, "Waits on the ask", BY_HUMAN);
    const onPeer = await createTodo(product.id, "Waits on a peer", BY_HUMAN);
    const onTodo = await createTodo(product.id, "Waits on a todo", BY_HUMAN);
    const onNothing = await createTodo(product.id, "Parked on nothing", BY_HUMAN);
    for (const todo of [onAsk, onPeer, onTodo, onNothing]) {
      await setTodoOnActivity(BY_PLATFORM, todo.id, true);
      const run = await createSession("todo", todo.id, "Do", "do");
      await appendSessionEvent(run.id, "session_ended", { by: "finished" });
    }
    await setTodoWait(BY_PLATFORM, onAsk.id, { on: { kind: "todo", todoId: ask.id, ref: ask.ref }, why: "the wipe" });
    await setTodoWait(BY_PLATFORM, onPeer.id, { on: { kind: "session", name: "afk/do/AFK-9" }, why: "its word" });
    await setTodoWait(BY_PLATFORM, onTodo.id, { on: { kind: "todo", todoId: plain.id, ref: plain.ref }, why: "its landing" });
    for (const todo of [onAsk, onPeer, onTodo, onNothing]) await markParkSurfaced(todo.id);

    await readInbox();
    const items = mine((await readInbox(later(INBOX_STUCK_COOL_MS + 1_000))).items, product.id);
    for (const todo of [onAsk, onPeer, onTodo]) expect(items.find((i) => i.key === `stuck:${todo.id}`)).toBeUndefined();
    // The ask is the item.
    expect(items.find((i) => i.ref === ask.ref)).toBeDefined();
    expect(items.find((i) => i.key === `stuck:${onNothing.id}`)).toMatchObject({ kind: "stuck", stuck: { why: "parked" } });
  });

  it("lists a session the user is not in that asks them only once it has stayed asking past the cool-down, at when it came to rest", async () => {
    const product = await createProduct("Asking arrival");
    const role = await createSession("product", product.id, "Ops manager", "ops_manager");
    const rested = new Date(Date.now() - 5_000).toISOString();
    vi.spyOn(liveSessions, "listLive").mockReturnValue([
      { id: role.id, status: "idle", statusSince: rested, rest: null, wokenByRoute: false, userTurn: false, asksFirst: false, known: null },
    ]);
    const key = `stuck:${role.id}`;

    // Its rest verdict has not landed: no row, and so nothing to push.
    expect((await readInbox()).items.find((i) => i.key === key)).toBeUndefined();
    const row = (await readInbox(later(INBOX_STUCK_COOL_MS))).items.find((i) => i.key === key)!;
    expect(row).toMatchObject({ kind: "stuck", at: rested, stuck: { why: "asking" } });
    // Not its start: a session that has run for days comes in at the top.
    expect(row.at).not.toBe(role.createdAt);
  });

  // AFK-304: ended holding a finding it took over, with nothing raised since.
  it("lists a session that ended holding a finding it took over, until a card, a filing or Let it go clears it", async () => {
    const product = await createProduct("Held finding");
    const origin = await createSession("product", product.id, "Drew it");
    const stillLive = await createSession("product", product.id, "Still here");
    await appendSessionEvent(origin.id, "finding_taken", { todo: "HF-1", questions: ["The footer clips at 320."] });
    await appendSessionEvent(stillLive.id, "finding_taken", { todo: "HF-2", questions: ["Another."] });
    const ended = await appendSessionEvent(origin.id, "session_ended", { by: "user" });
    vi.spyOn(liveSessions, "listLive").mockReturnValue([
      { id: stillLive.id, status: "idle", statusSince: new Date().toISOString(), rest: null, wokenByRoute: false, userTurn: true, asksFirst: false, known: null },
    ]);
    const key = `stuck:${origin.id}`;

    expect((await readInbox()).items.find((i) => i.key === key)).toBeUndefined();
    const items = (await readInbox(later(INBOX_STUCK_COOL_MS + 1_000))).items;
    expect(items.find((i) => i.key === key)).toMatchObject({
      kind: "stuck",
      subject: "Ended holding a loose end",
      snippet: "The footer clips at 320.",
      at: ended.createdAt,
      stuck: { why: "holding", sessionId: origin.id, live: false, todoId: null, finding: { todo: "HF-1", text: "The footer clips at 320." } },
    });
    // A live one is the rest verdict's guard's, not this row's.
    expect(items.find((i) => i.key === `stuck:${stillLive.id}`)).toBeUndefined();

    await appendSessionEvent(origin.id, "finding_discharged", { tool: "inbox", by: null });
    expect((await readInbox(later(INBOX_STUCK_COOL_MS + 1_000))).items.find((i) => i.key === key)).toBeUndefined();
  });

  /*
   * AFK-13839: an exploration the idle hold ended while it asked you, in a
   * turn you didn't start, keeps the item it had while live, under the same
   * key, until a reply revives it or a person ends it.
   */
  it("keeps an exploration that ended asking you in a turn you didn't start under its live key, until a person ends it", async () => {
    const product = await createProduct("Ended asking");
    const exploration = await createSession("product", product.id, "Which layout");
    await setSessionCliId(exploration.id, "cli-asking");
    await appendSessionEvent(exploration.id, "sdk", { type: "assistant", session_id: "cli-asking", parent_tool_use_id: null, message: { role: "assistant", content: [{ type: "text", text: "Which of the two layouts, A or B?" }] } });
    const rest = await appendSessionEvent(exploration.id, "rest", { state: "needs_you", line: "Asks which layout" });
    const key = `stuck:${exploration.id}`;
    const live = vi.spyOn(liveSessions, "listLive");
    live.mockReturnValue([
      { id: exploration.id, status: "idle", statusSince: rest.createdAt, rest: { state: "needs_you", line: "Asks which layout", read: false }, wokenByRoute: false, userTurn: false, asksFirst: false, known: null },
    ]);
    const liveRows = (await readInbox(later(INBOX_STUCK_COOL_MS))).items.filter((i) => i.key === key);
    expect(liveRows).toHaveLength(1);
    expect(liveRows[0]).toMatchObject({ kind: "stuck", subject: "Asking you", stuck: { why: "asking", live: true } });

    await appendSessionEvent(exploration.id, "session_ended", { by: "afk", idle: true, asking: true });
    live.mockReturnValue([]);
    const ended = (await readInbox(later(INBOX_STUCK_COOL_MS))).items.find((i) => i.key === key);
    expect(ended).toMatchObject({
      kind: "stuck",
      subject: "Asking you",
      snippet: "Which of the two layouts, A or B?",
      at: rest.createdAt,
      product: { id: product.id },
      stuck: { why: "asking", sessionId: exploration.id, todoId: null, live: false },
      session: { id: exploration.id },
    });

    // One that also ended holding a finding it took is listed once, as holding it.
    const holding = await createSession("product", product.id, "Holding");
    await setSessionCliId(holding.id, "cli-holding");
    await appendSessionEvent(holding.id, "finding_taken", { todo: "HF-9", questions: ["The footer clips."] });
    await appendSessionEvent(holding.id, "rest", { state: "needs_you", line: "Asks" });
    await appendSessionEvent(holding.id, "session_ended", { by: "afk", idle: true, asking: true });
    const held = (await readInbox(later(INBOX_STUCK_COOL_MS))).items.filter((i) => i.key === `stuck:${holding.id}`);
    expect(held.map((i) => i.stuck?.why)).toEqual(["holding"]);

    // A role's session ended asking is not this row's.
    const role = await createSession("product", product.id, "Ops", "ops_manager");
    await setSessionCliId(role.id, "cli-role");
    await appendSessionEvent(role.id, "rest", { state: "needs_you", line: "Asks" });
    expect((await readInbox(later(INBOX_STUCK_COOL_MS))).items.find((i) => i.key === `stuck:${role.id}`)).toBeUndefined();

    // A person's End takes it out.
    await appendSessionEvent(exploration.id, "session_ended", { by: "you" });
    expect((await readInbox(later(INBOX_STUCK_COOL_MS))).items.find((i) => i.key === key)).toBeUndefined();
  });

  /*
   * AFK-14835: the idle hold now ends a client's exploration asking you, so
   * it keeps its item too, under its client and no product. Main listed
   * none, so its item dropped out once it ended.
   */
  it("keeps a client's exploration that ended asking you, named by its client", async () => {
    const client = await createClient("Ended asking client");
    const exploration = await createSession("client", client.id, "Which client");
    await setSessionCliId(exploration.id, "cli-client-asking");
    await appendSessionEvent(exploration.id, "sdk", { type: "assistant", session_id: "cli-client-asking", parent_tool_use_id: null, message: { role: "assistant", content: [{ type: "text", text: "Which product first?" }] } });
    const rest = await appendSessionEvent(exploration.id, "rest", { state: "needs_you", line: "Asks which product" });
    await appendSessionEvent(exploration.id, "session_ended", { by: "afk", idle: true, asking: true });
    vi.spyOn(liveSessions, "listLive").mockReturnValue([]);
    const key = `stuck:${exploration.id}`;
    expect((await readInbox(later(INBOX_STUCK_COOL_MS))).items.find((i) => i.key === key)).toMatchObject({
      kind: "stuck",
      subject: "Asking you",
      snippet: "Which product first?",
      at: rest.createdAt,
      product: null,
      client: { id: client.id, name: "Ended asking client" },
      stuck: { why: "asking", sessionId: exploration.id, live: false },
    });
  });

  it("leaves out an exploration that ended asking in a person's own turn, or once a person wrote to it", async () => {
    const product = await createProduct("Ended asking, yours");
    const yours = await createSession("product", product.id, "Yours");
    await setSessionCliId(yours.id, "cli-yours");
    await appendSessionEvent(yours.id, "rest", { state: "needs_you", line: "Asks" });
    await setSessionPresence(yours.id, { presentFor: 0, typedIntoTurn: true, lastTurnUsers: true });
    const written = await createSession("product", product.id, "Written to");
    await setSessionCliId(written.id, "cli-written");
    await appendSessionEvent(written.id, "rest", { state: "needs_you", line: "Asks" });
    await appendSessionEvent(written.id, "user_input", { text: "B" });
    vi.spyOn(liveSessions, "listLive").mockReturnValue([]);
    const items = (await readInbox(later(INBOX_STUCK_COOL_MS))).items;
    for (const s of [yours, written]) expect(items.find((i) => i.key === `stuck:${s.id}`)).toBeUndefined();
  });

  it("holds back a session afk is still asking first, however long it has read as asking (AFK-803)", async () => {
    const product = await createProduct("Asked first");
    const role = await createSession("product", product.id, "Ops manager", "ops_manager");
    const rested = new Date(Date.now() - 5_000).toISOString();
    const rest = { state: "needs_you" as const, line: "SHOP-688: add UptimeRobot monitors", read: false };
    const live = vi.spyOn(liveSessions, "listLive");
    live.mockReturnValue([
      { id: role.id, status: "idle", statusSince: rested, rest, wokenByRoute: false, userTurn: false, asksFirst: true, known: null },
    ]);
    const key = `stuck:${role.id}`;
    expect((await readInbox(later(INBOX_STUCK_COOL_MS * 10))).items.find((i) => i.key === key)).toBeUndefined();

    // Answered the nudge and still ended on asking: listed, once cooled.
    live.mockReturnValue([
      { id: role.id, status: "idle", statusSince: rested, rest, wokenByRoute: false, userTurn: false, asksFirst: false, known: null },
    ]);
    expect((await readInbox(later(INBOX_STUCK_COOL_MS))).items.find((i) => i.key === key)).toMatchObject({ stuck: { why: "asking" } });
  });

  it("keeps a listed item where it arrived, and one back within the return allowance in its old place", () => {
    const now = new Date("2026-10-12T12:00:00.000Z");
    const ago = (ms: number) => new Date(now.getTime() - ms).toISOString();
    const arrived = ago(60 * 60_000);
    // Cooling: not listed, whatever its record.
    expect(stuckArrival(ago(INBOX_STUCK_COOL_MS - 1), undefined, now)).toBeNull();
    expect(stuckArrival(ago(INBOX_STUCK_COOL_MS - 1), { arrivedAt: arrived, goneAt: ago(60_000) }, now)).toBeNull();
    // Past it: when it got stuck.
    expect(stuckArrival(ago(INBOX_STUCK_COOL_MS), undefined, now)).toBe(ago(INBOX_STUCK_COOL_MS));
    // Listed already: where it arrived, though a restart re-read its status just now.
    expect(stuckArrival(ago(1_000), { arrivedAt: arrived, goneAt: null }, now)).toBe(arrived);
    // Blinked and back: its old place; gone longer: anew.
    expect(stuckArrival(ago(INBOX_STUCK_COOL_MS), { arrivedAt: arrived, goneAt: ago(INBOX_RETURN_MS - 1) }, now)).toBe(arrived);
    expect(stuckArrival(ago(INBOX_STUCK_COOL_MS), { arrivedAt: arrived, goneAt: ago(INBOX_RETURN_MS) }, now)).toBe(ago(INBOX_STUCK_COOL_MS));
    // AFK-3127: it cools from when it was first seen, where that is later than its source says.
    expect(stuckArrival(ago(3_600_000), undefined, now, { seenAt: Date.parse(ago(INBOX_STUCK_COOL_MS - 1)) })).toBeNull();
    expect(stuckArrival(ago(3_600_000), undefined, now, { seenAt: Date.parse(ago(INBOX_STUCK_COOL_MS)) })).toBe(ago(3_600_000));
    // Back for the cause it left with, it takes its old place however long it was gone; for another, it arrives anew.
    const gone = { arrivedAt: arrived, goneAt: ago(6 * 3_600_000), appearance: "holding::the loose end" };
    expect(stuckArrival(ago(INBOX_STUCK_COOL_MS), gone, now, { cause: "holding::the loose end" })).toBe(arrived);
    expect(stuckArrival(ago(INBOX_STUCK_COOL_MS), gone, now, { cause: "holding::another" })).toBe(ago(INBOX_STUCK_COOL_MS));
  });
});

describe("a stuck item's History row (AFK-861)", () => {
  const minutesAgo = (n: number) => new Date(Date.now() - n * 60_000).toISOString();
  const stuckRow = (subject: string, snippet = "Which one?") =>
    JSON.stringify({ kind: "stuck", ref: null, title: "t", product: null, from: { lead: "x", trail: null }, subject, snippet, count: 1, settled: null });
  /** A stay as the push tick leaves it: arrived stuck, its row kept while listed, then gone now. */
  async function leftNeedsYou(key: string, subject: string) {
    await recordInboxArrival(key, null, minutesAgo(5), minutesAgo(5), stuckRow("Stalled"));
    await keepInboxStayRow(key, stuckRow(subject));
    const [push] = (await listInboxPushes()).filter((r) => r.key === key);
    const goneAt = new Date().toISOString();
    const [row] = await settledRows([{ ...push, goneAt }]);
    await recordInboxGone(key, goneAt);
    return { row, goneAt };
  }

  it("reads what woke a session from what it wrote after it got stuck", () => {
    const at = "2026-10-13T10:00:00.000Z";
    const e = (type: string, payload: Record<string, unknown> = {}) => ({ type, payload, at });
    // Its own stuck turn's rest lands after it got stuck, and says nothing of what woke it.
    expect(wokenHow([e("rest", { startedBy: "peer", from: "afk/do/AFK-1" }), e("user_input")])).toEqual({ how: "Resumed by you" });
    expect(wokenHow([e("status", { status: "running" }), e("rest", { startedBy: "peer", from: "afk/do/AFK-801" })])).toEqual({ how: "Resumed by AFK-801's message" });
    expect(wokenHow([e("status", { status: "running" }), e("rest", { state: "finished" })])).toEqual({ how: "Resumed" });
    expect(wokenHow([e("sitting_answered")])).toEqual({ how: "Resumed with the answers" });
    expect(wokenHow([e("ask_nudged")])).toEqual({ how: "Resumed by afk's nudge" });
    expect(wokenHow([e("no_wake_told", { todo: "AFK-1" })])).toEqual({ how: "Resumed by afk's nudge" });
    expect(wokenHow([e("ceiling_told", { todo: "AFK-1" })])).toEqual({ how: "Resumed by afk's nudge" });
    expect(wokenHow([e("session_ended", { by: "you" })])).toEqual({ how: "Ended by you" });
    expect(wokenHow([e("session_ended", { by: "finished" })])).toEqual({ how: "Finished" });
    expect(wokenHow([e("status", { status: "running" })])).toBeNull();
    // Who typed, and who pressed End, where a person did (AFK-1040), and a role's replace as its own.
    const sam = { id: "p-sam", name: "Sam Okafor" };
    expect(wokenHow([e("user_input", { person: sam })])).toEqual({ how: "Resumed", by: sam });
    expect(wokenHow([e("session_ended", { by: "you", byPerson: sam })])).toEqual({ how: "Ended", by: sam });
    expect(wokenHow([e("session_ended", { by: "replaced" })])).toEqual({ how: "Replaced by the role's next wake" });
    // A role afk ended idle (AFK-8246), and any other end afk wrote.
    expect(wokenHow([e("session_ended", { by: "afk", idle: true })])).toEqual({ how: "Ended by afk after an hour idle" });
    expect(wokenHow([e("session_ended", { by: "afk" })])).toEqual({ how: "Ended by afk" });
    // A person's Revive on its todo is theirs, never afk's (AFK-2300, AFK-11146).
    expect(wokenHow([e("start_revived", { person: sam })])).toEqual({ how: "Revived", by: sam });
    expect(wokenHow([e("start_revived")])).toEqual({ how: "Revived by you" });
    // Only the last turn counts: you answered, it asked again, and a peer woke it.
    expect(
      wokenHow([e("user_input"), e("status", { status: "running" }), e("rest"), e("status", { status: "running" }), e("rest", { startedBy: "peer", from: "afk/do/AFK-9" })]),
    ).toEqual({ how: "Resumed by AFK-9's message" });
    expect(wokenHow([e("status", { status: "running" }), e("rest"), e("user_input"), e("status", { status: "running" })])).toEqual({ how: "Resumed by you" });
    // A finding let go of from the Inbox (AFK-304), and one a revived turn filed.
    expect(wokenHow([e("finding_discharged", { tool: "inbox", byPerson: sam })])).toEqual({ how: "Let go", by: sam });
    expect(wokenHow([e("finding_discharged", { tool: "inbox", byPerson: null })])).toEqual({ how: "Let go by you" });
    expect(wokenHow([e("user_input"), e("status", { status: "running" }), e("finding_discharged", { tool: "mcp__harness__add_todo" }), e("rest")])).toEqual({ how: "Resumed by you" });
  });

  it("keeps the row Needs you last showed on the open stay, and none once it has left", async () => {
    const key = "stuck:kept-row";
    await recordInboxArrival(key, null, minutesAgo(5), null, stuckRow("Stalled"));
    await keepInboxStayRow(key, stuckRow("Asking you"));
    expect(JSON.parse((await openInboxStayRow(key))!)).toMatchObject({ subject: "Asking you" });
    await recordInboxGone(key, new Date().toISOString());
    expect(await openInboxStayRow(key)).toBeNull();
  });

  it("says a session you answered by typing was resumed by you, under the subject it was listed with, at when it left", async () => {
    const product = await createProduct("Typed");
    const session = await createSession("product", product.id, "An exploration");
    const key = `stuck:${session.id}`;
    await recordInboxArrival(key, null, minutesAgo(5), minutesAgo(5), stuckRow("Asking you"));
    await appendSessionEvent(session.id, "user_input", { text: "Go with B" });
    await appendSessionEvent(session.id, "status", { status: "running" });
    const [push] = (await listInboxPushes()).filter((r) => r.key === key);
    const goneAt = new Date().toISOString();
    const [row] = await settledRows([{ ...push, goneAt }]);
    expect(row).toMatchObject({ subject: "Asking you", snippet: "Which one?", settled: { how: "Resumed by you", at: goneAt, then: "" } });
    expect(settledLine(row.settled!)).toMatch(/^Resumed by you at \d\d:\d\d$/);
  });

  it("names the session whose message woke a stalled one", async () => {
    const product = await createProduct("Peer woke");
    const session = await createSession("product", product.id, "An exploration");
    await appendSessionEvent(session.id, "status", { status: "running" });
    await appendSessionEvent(session.id, "rest", { state: "finished", startedBy: "peer", from: "afk/do/AFK-801" });
    const { row } = await leftNeedsYou(`stuck:${session.id}`, "Stalled");
    expect(row).toMatchObject({ subject: "Stalled", settled: { how: "Resumed by AFK-801's message" } });
  });

  it("asks a live turn afk sent nothing into who woke it, before its rest names them", async () => {
    const product = await createProduct("Peer now");
    const session = await createSession("product", product.id, "An exploration");
    const listLive = vi.spyOn(liveSessions, "listLive").mockReturnValue([{ id: session.id }] as never);
    const get = vi.spyOn(liveSessions, "get").mockReturnValue({ wokenBy: async () => "afk/explore/AFK-751" } as never);
    try {
      await appendSessionEvent(session.id, "status", { status: "running" });
      const { row } = await leftNeedsYou(`stuck:${session.id}`, "Asking you");
      expect(row).toMatchObject({ subject: "Asking you", settled: { how: "Resumed by AFK-751's message" } });
    } finally {
      listLive.mockRestore();
      get.mockRestore();
    }
  });

  it("says what started the last turn of a stay back within the return allowance, not the first", async () => {
    const product = await createProduct("Back again");
    const session = await createSession("product", product.id, "An exploration");
    const key = `stuck:${session.id}`;
    await recordInboxArrival(key, null, minutesAgo(5), minutesAgo(5), stuckRow("Asking you"));
    // You answered it the first time, and it asked again; then another session's message woke it.
    await appendSessionEvent(session.id, "user_input", { text: "Teal" });
    await appendSessionEvent(session.id, "status", { status: "running" });
    await appendSessionEvent(session.id, "rest", { state: "needs_you", line: "Bold?" });
    await keepInboxStayRow(key, stuckRow("Asking you", "Bold?"));
    await appendSessionEvent(session.id, "status", { status: "running" });
    await appendSessionEvent(session.id, "rest", { state: "finished", startedBy: "peer", from: "afk/do/AFK-861" });
    const [push] = (await listInboxPushes()).filter((r) => r.key === key);
    const [row] = await settledRows([{ ...push, goneAt: new Date().toISOString() }]);
    expect(row).toMatchObject({ subject: "Asking you", snippet: "Bold?", settled: { how: "Resumed by AFK-861's message" } });
  });

  it("says you ended a stuck Do from its pane", async () => {
    const product = await createProduct("Ended Do");
    const todo = await createTodo(product.id, "Stuck Do", BY_HUMAN);
    await setTodoOnActivity(BY_PLATFORM, todo.id, true);
    const run = await createSession("todo", todo.id, "Do", "do");
    await appendSessionEvent(run.id, "session_ended", { by: "you" });
    await setTodoOnActivity(BY_PLATFORM, todo.id, false);
    const { row } = await leftNeedsYou(`stuck:${todo.id}`, "Waiting on a permission");
    expect(row).toMatchObject({ subject: "Waiting on a permission", settled: { how: "Taken off Activity by you" } });
  });

  it("says a stuck Do's todo closed", async () => {
    const product = await createProduct("Closed Do");
    const todo = await createTodo(product.id, "Closing Do", BY_HUMAN);
    await createSession("todo", todo.id, "Do", "do");
    await setTodoState(BY_PLATFORM, todo.id, "closed");
    const { row } = await leftNeedsYou(`stuck:${todo.id}`, "Parked, nothing will wake it");
    expect(row).toMatchObject({ subject: "Parked, nothing will wake it", settled: { how: "The todo closed" } });
  });
});

describe("a pane's session (AFK-763)", () => {
  it("gives a settled stuck Do the newest Do session on its todo", async () => {
    const product = await createProduct("Stuck pane");
    const todo = await createTodo(product.id, "Was parked", BY_HUMAN);
    await createSession("todo", todo.id, "Do", "do");
    await tick();
    const newest = await createSession("todo", todo.id, "Do again", "do");
    const stamp = new Date().toISOString();
    const [row] = await settledRows([
      { key: `stuck:${todo.id}`, appearance: null, arrivedAt: stamp, pushedAt: null, seenAt: null, openedAt: null, tag: null, goneAt: stamp, clearedAt: null },
    ]);
    expect(row.settled).not.toBeNull();
    expect(row.session).toMatchObject({ id: newest.id, title: "Was parked" });
  });
});

describe("a row's words", () => {
  it("takes a question's header for its subject, or its first sentence", () => {
    expect(questionSubject({ header: "Vault", question: "Which? More." })).toBe("Vault");
    expect(questionSubject({ header: null, question: "AFK-46's premise doesn't hold. Close it?" })).toBe("AFK-46's premise doesn't hold.");
    expect(questionSubject({ header: "  ", question: "No stop at all" })).toBe("No stop at all");
    // A drafted loose end's row names the todo it would file (AFK-1282), whatever its Do wrote.
    const card = draftCard({
      title: "Cells leave room for a landing's check",
      body: "",
      productId: "p1",
      product: "afk",
      epic: null,
      epicTitle: null,
      finding: "Checks can't fit, for AFK-1. Is it yours, or already filed?",
      from: "AFK-2",
    });
    const asked = { header: "Checks can't fit", question: "Checks can't fit, for AFK-1. Is it yours, or already filed?", card };
    expect(questionSubject(asked)).toBe("Cells leave room for a landing's check");
    expect(questionAsked(asked)).toBe("AFK-2 found this. File it as a todo on afk?");
    expect(questionAsked({ question: "Which vault?", card: null })).toBe("Which vault?");
  });

  it("reads a snippet as plain words", () => {
    expect(plainSnippet("Open [the keys page](https://x.example/keys) and press **Create**, naming it `afk`.\n\nThen save it.")).toBe(
      "Open the keys page and press Create, naming it afk. Then save it.",
    );
    // AFK-10865: a fence reads as its first line of code, with no marks or info string.
    expect(plainSnippet("Run this in your terminal:\n\n```bash\naz login\naz account show\n```")).toBe("Run this in your terminal: az login …");
  });

  it("names a pass and an exploration apart from a role", () => {
    expect(sessionFrom({ job: "architecture", ref: "AFK-9", title: "x" }, "afk")).toEqual({ lead: "afk codebase pass", trail: "AFK-9" });
    expect(sessionFrom({ job: "product_manager", ref: "AFK-8", title: "x" }, "acme-shop")).toEqual({
      lead: "acme-shop product manager",
      trail: null,
    });
  });

  it("says how a question was settled", () => {
    const base = { answeredAt: null, labels: null, typed: null, withdrawnAt: "2026-10-11T12:46:00.000Z", withdrawnReason: null };
    expect(questionSettled({ ...base, answeredAt: "2026-10-11T12:19:00.000Z", labels: ["Sitting limit"], withdrawnAt: null }, true)).toMatchObject({
      how: "Answered by you",
      then: " (Sitting limit)",
    });
    expect(questionSettled(base, false)).toEqual({ how: "Withdrawn", at: base.withdrawnAt, then: "" });
    expect(questionSettled({ ...base, withdrawnReason: "it assumed Yes, and you answered No" }, true)).toEqual({
      how: "Dropped",
      at: null,
      then: ": it assumed Yes, and you answered No",
    });
    expect(questionSettled({ ...base, withdrawnReason: "its todo closed before the user answered it" }, true).how).toBe("The todo closed");
    expect(questionSettled({ ...base, withdrawnReason: "stale" }, false)).toMatchObject({ how: "Withdrawn by the asker", then: ": stale" });
    expect(settledLine({ how: "Dropped", at: null, then: ": it assumed Yes" })).toBe("Dropped: it assumed Yes");
  });

  it("reads time as a clock today, Yesterday, then a date", () => {
    const now = new Date();
    const today = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 5);
    expect(inboxTime(today.toISOString())).toBe("00:05");
    const yesterday = new Date(today.getTime() - 24 * 60 * 60_000);
    expect(inboxTime(yesterday.toISOString())).toBe("Yesterday");
    expect(inboxTime(new Date(2026, 8, 3, 12).toISOString())).toBe("3 Sep");
  });

  it("orders newest first, and is unread until opened after it arrived", () => {
    const item = (key: string, at: string) => ({ key, at }) as InboxItem;
    expect([item("old", "2026-10-10T07:00:00.000Z"), item("new", "2026-10-10T09:00:00.000Z")].sort(newestFirst).map((i) => i.key)).toEqual([
      "new",
      "old",
    ]);
    const at = "2026-10-10T09:00:00.000Z";
    expect(isUnread({ at }, undefined)).toBe(true);
    expect(isUnread({ at }, { openedAt: "2026-10-10T08:59:00.000Z" })).toBe(true);
    expect(isUnread({ at }, { openedAt: "2026-10-10T09:01:00.000Z" })).toBe(false);
  });
});

describe("a drafted loose end's finding (AFK-1282)", () => {
  it("drops the question it closed on, which asked whoever the Do expected to read it", () => {
    expect(findingOf("Checks can't fit, for AFK-1. Is it yours, or already filed?")).toBe("Checks can't fit, for AFK-1.");
    expect(findingOf("Checks can't fit.\n\nIs it yours? Or already filed?")).toBe("Checks can't fit.");
    expect(findingOf("Checks can't fit: a landing's check needs 4 GiB.")).toBe("Checks can't fit: a landing's check needs 4 GiB.");
  });

  it("keeps a finding that is nothing but a question as written", () => {
    expect(findingOf("The sweep re-reads every row — file a todo for it?")).toBe("The sweep re-reads every row — file a todo for it?");
  });
});

/* AFK-1230: a subscription at its usage limit is one line per account, and
   the sessions its window paused are not stuck items. */
describe("an account out of usage", () => {
  it("is one line saying when it resets and how many sessions wait, and leaves at the reset", async () => {
    const account = await createAccount(`Limited ${Math.random().toString(36).slice(2)}`, "/nowhere", { provider: "subscription" });
    // Its client's pool is that one account, so the whole pool is held (AFK-2754).
    const client = await createClient(`Limited client ${Math.random()}`);
    await setPool({ kind: "client", id: client.id }, [{ accountId: account.id }]);
    const product = await createProduct(`Limited inbox ${Math.random()}`, { clientId: client.id });
    const until = new Date(Date.now() + 3 * 3_600_000).toISOString();
    await markUsageLimit(account.id, until);
    const sessions = [];
    for (const title of ["First", "Second"]) {
      const todo = await createTodo(product.id, title, BY_HUMAN);
      await setTodoOnActivity(BY_PLATFORM, todo.id, true);
      const row = await createSession("todo", todo.id, "Do", "do");
      await setTodoRest(BY_PLATFORM, todo.id, { at: until, why: "waits on its usage window", for: "blocked" });
      await markSessionLimited(row.id, account.id, until);
      sessions.push({ todo, row });
    }
    try {
      const items = (await readInbox()).items;
      const lines = items.filter((i) => i.key === `limit:${account.id}`);
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatchObject({
        kind: "limit",
        product: null,
        subject: expect.stringMatching(new RegExp(`^${account.name} is out of usage until \\d\\d:\\d\\d|^${account.name} is out of usage until \\w{3} `)),
        snippet: "2 sessions waiting",
        limit: { accountId: account.id, until },
      });
      expect(lines[0].limit!.sessions.map((s) => s.ref).sort()).toEqual(sessions.map((s) => s.todo.ref).sort());
      expect(mine(items, product.id).filter((i) => i.kind === "stuck")).toEqual([]);

      // Past the reset it is gone, and nothing it paused reads as stuck.
      const later = new Date(Date.parse(until) + 60_000);
      const after = (await readInbox(later)).items;
      expect(after.some((i) => i.key === `limit:${account.id}`)).toBe(false);
    } finally {
      await clearUsageLimit(account.id);
    }
  });

  it("lists a Kiro seat in no pool in its credits' words, with the sessions sent to it (AFK-6742)", async () => {
    const n = Math.random().toString(36).slice(2);
    const account = await createAccount(`Seat ${n}`, `/nowhere/seat-${n}`, { provider: "kiro", providerSettings: { region: "eu-central-1" } });
    const product = await createProduct(`Seat inbox ${Math.random()}`);
    const until = new Date(Date.now() + 3 * 86_400_000).toISOString();
    await markUsageLimit(account.id, until);
    const row = await createSession("product", product.id, "On Kiro");
    await markSessionLimited(row.id, account.id, until);
    try {
      const lines = (await readInbox()).items.filter((i) => i.key === `limit:${account.id}`);
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatchObject({
        subject: expect.stringMatching(new RegExp(`^${account.name}'s credits are used up until \\w{3} \\d+ \\w{3} \\d\\d:\\d\\d$`)),
        from: { lead: account.name, trail: "model account" },
        snippet: "1 session waiting",
        limit: { accountId: account.id, until, credits: true },
      });
    } finally {
      await clearUsageLimit(account.id);
    }
  });

  it("lists a Kiro seat its organization's lock holds in that lock's own line (AFK-7095)", async () => {
    const n = Math.random().toString(36).slice(2);
    const account = await createAccount(`Locked ${n}`, `/nowhere/locked-${n}`, { provider: "kiro", providerSettings: { region: "eu-central-1" } });
    const client = await createClient(`Locked client ${Math.random()}`);
    await setPool({ kind: "client", id: client.id }, [{ accountId: account.id }]);
    const until = new Date(Date.now() + 3_600_000).toISOString();
    const line = `${account.name}'s Kiro organization locks steering in Kiro's cloud config, so afk can't give this session its briefing, and stopped it.`;
    await markUsageLimit(account.id, until, line);
    try {
      const lines = (await readInbox()).items.filter((i) => i.key === `limit:${account.id}`);
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatchObject({ subject: line, from: { lead: account.name, trail: "model account" }, limit: { accountId: account.id, until, reason: line } });
      expect(lines[0].limit!.credits).toBeUndefined();
    } finally {
      await clearUsageLimit(account.id);
    }
    expect((await getAccount(account.id))!.usageLimit).toBeNull();
  });

  it("isn't listed while its pool has another account with room, and counts no session the pool can move (AFK-2754)", async () => {
    const n = Math.random().toString(36).slice(2);
    const account = await createAccount(`Spent ${n}`, `/nowhere/spent-${n}`, { provider: "subscription" });
    const spare = await createAccount(`Spare ${n}`, `/nowhere/spare-${n}`, { provider: "subscription" });
    const client = await createClient(`Pooled client ${Math.random()}`);
    await setPool({ kind: "client", id: client.id }, [{ accountId: account.id }, { accountId: spare.id }]);
    const product = await createProduct(`Pooled inbox ${Math.random()}`, { clientId: client.id });
    const until = new Date(Date.now() + 3 * 3_600_000).toISOString();
    await markUsageLimit(account.id, until);
    const todo = await createTodo(product.id, "Pooled", BY_HUMAN);
    const row = await createSession("todo", todo.id, "Do", "do");
    await markSessionLimited(row.id, account.id, until);
    try {
      expect((await readInbox()).items.some((i) => i.key === `limit:${account.id}`)).toBe(false);
      // With the spare out of usage too, the pool is wholly held: listed, its session counted.
      await markUsageLimit(spare.id, until);
      const lines = (await readInbox()).items.filter((i) => i.key === `limit:${account.id}`);
      expect(lines).toHaveLength(1);
      expect(lines[0].snippet).toBe("1 session waiting");
    } finally {
      await clearUsageLimit(account.id);
      await clearUsageLimit(spare.id);
    }
  });
});

/* AFK-1983: an account whose credential holds its work is one line per
   account, saying what is wrong and how much waits, and leaves with the stamp. */
describe("an account whose credential holds its work", () => {
  it("is one line per stamped account, unreadable said first, and leaves once cleared", async () => {
    const n = Math.random().toString(36).slice(2);
    const client = await createClient(`Unread ${n}`);
    const account = await createAccount(`Unread ${n}`, `/nowhere-${n}`, { provider: "subscription" });
    await setPool({ kind: "client", id: client.id }, [{ accountId: account.id }]);
    const product = await createProduct(`Unread inbox ${n}`, { clientId: client.id });
    const todos = [await createTodo(product.id, "a", BY_HUMAN), await createTodo(product.id, "b", BY_HUMAN)];
    await queue(todos.map((t) => t.id));
    await markTokenRefused(account.id);
    await markCredentialUnreadable(account.id, `${account.name}'s Claude token could not be read from /nowhere-${n} (ENOENT).`);
    try {
      const lines = (await readInbox()).items.filter((i) => i.key === `alert:credential:${account.id}`);
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatchObject({
        // An alert, so a tab on the release before draws it (rule 2.5).
        kind: "alert",
        product: null,
        subject: `${account.name}'s Claude token can't be read`,
        alert: { id: `credential:${account.id}`, body: [expect.stringContaining("so nothing on it can start"), expect.stringContaining("ENOENT")] },
        snippet: "2 todos waiting",
        to: expect.objectContaining({ kind: "admins" }),
        credential: { accountId: account.id, why: "unreadable", detail: expect.stringContaining("ENOENT"), waiting: 2 },
      });

      await clearCredentialUnreadable(account.id);
      const refused = (await readInbox()).items.find((i) => i.key === `alert:credential:${account.id}`);
      expect(refused).toMatchObject({ subject: `Claude refused ${account.name}'s token`, credential: { why: "refused", detail: null } });

      await clearTokenRefused(account.id);
      expect((await readInbox()).items.some((i) => i.key === `alert:credential:${account.id}`)).toBe(false);
    } finally {
      await clearCredentialUnreadable(account.id);
      await clearTokenRefused(account.id);
      await clearOrders();
    }
  });
});

describe("a proposal (AFK-1951)", () => {
  async function proposed() {
    const { publishDesign } = await import("./store/bound/designs");
const { createProduct } = await import("./store/bound/products");
const { createProposal } = await import("./store/bound/proposals");
    const product = await createProduct(`proposal-${Math.random().toString(36).slice(2, 8)}`);
    const { design } = await publishDesign({
      owner: { productId: product.id },
      manifest: { title: "Account", boards: [{ file: "a.html", title: "A", frame: "desk", w: 10, h: 10 }], notes: [] },
      files: [],
      note: "v1",
      sessionId: null,
    });
    const p = await createProposal({ productId: product.id, title: "Account", line: "A venue sees what it pays", points: [], designId: design.id, version: 1, sessionId: null });
    return { product, p, design };
  }

  it("is one item from the product manager, which leaves Needs you while redrawn and comes back in place, unread, on its new version", async () => {
    const { answerProposal, addProposalVersion } = await import("./store/bound/proposals");
    const { product, p } = await proposed();
    const [row] = mine((await readInbox()).items, product.id);
    expect(row).toMatchObject({ key: `proposal:${p.id}`, kind: "proposal", subject: "Account", snippet: "A venue sees what it pays", from: { lead: `${product.name} product manager` }, unread: true, proposal: { id: p.id, version: 1 } });
    // Opened now, it is read until its next version.
    expect(isUnread(row, { openedAt: new Date().toISOString() })).toBe(false);
    const opened = new Date().toISOString();

    await answerProposal(p.id, "redirected", "Show the card", null);
    expect(mine((await readInbox()).items, product.id)).toEqual([]);

    await tick();
    await addProposalVersion(p.id, 2, ["The card is on it"]);
    const [again] = mine((await readInbox()).items, product.id);
    expect(again).toMatchObject({ key: row.key, proposal: { version: 2, versions: 2 } });
    expect(isUnread(again, { openedAt: opened })).toBe(true);
  });

  it("brings a wordless Reject back once the product manager asks why, unread, with its box, until the person says why", async () => {
    const { answerProposal, addProposalMessage, getProposal } = await import("./store/bound/proposals");
    const { messageProposalAsPerson } = await import("./proposals");
    const told = vi.spyOn(roleWakes, "tell").mockResolvedValue({ dropped: "none live" });
    const { product, p } = await proposed();
    await answerProposal(p.id, "rejected", null, { id: "p1", name: "Sam Okafor" });
    expect(mine((await readInbox()).items, product.id)).toEqual([]);

    await tick();
    await addProposalMessage(p.id, "agent", "What fell short?", { sessionId: null });
    const [asking] = mine((await readInbox()).items, product.id);
    expect(asking).toMatchObject({ key: `proposal:${p.id}`, proposal: { state: "rejected" } });
    expect(isUnread(asking, { openedAt: p.updatedAt })).toBe(true);

    const sent = await messageProposalAsPerson(product.id, p.id, "Too costly for now.", { id: "p1", name: "Sam Okafor" });
    expect(sent).toMatchObject({ ok: true });
    await sent.tell();
    expect((await getProposal(p.id))).toMatchObject({ state: "rejected", settledNote: "Too costly for now." });
    expect(told.mock.calls.at(-1)).toBeTruthy();
    expect(mine((await readInbox()).items, product.id)).toEqual([]);
    told.mockRestore();
  });

  it("keeps a settled proposal in History, saying how it was settled", async () => {
    const { answerProposal } = await import("./store/bound/proposals");
    const { product, p } = await proposed();
    await answerProposal(p.id, "rejected", "Not now", { id: "p1", name: "Sam Okafor" });
    const now = new Date().toISOString();
    const [row] = await settledRows([{ key: `proposal:${p.id}`, arrivedAt: now, goneAt: now, openedAt: null, appearance: null } as unknown as InboxPush]);
    expect(row).toMatchObject({ kind: "proposal", product: { id: product.id }, settled: { how: "Rejected", by: { name: "Sam Okafor" }, then: ": Not now" } });
  });
});

describe("a changed journey (AFK-1862)", () => {
  const steps = [{ title: "Guest: orders a coffee", offsetMs: 0 }];
  async function record(productId: string, journeyId: string, ref: string, sha: string) {
    const { markJourneysChanged, openRecordings, startRecording, endRecording } = await import("./store/bound/journey-recordings");
    await markJourneysChanged(productId, "app", [{ ref, reason: `its test changed (${sha.slice(0, 3)})` }]);
    const open = (await openRecordings()).find((r) => r.journeyId === journeyId && r.state === "waiting")!;
    await startRecording(open.id, sha);
    await endRecording(open.id, { state: "recorded", file: "clip.mp4", durationMs: 41_000, steps });
    return open.id;
  }
  async function changed() {
    const { completeJourneys } = await import("./store/bound/journey-runs");
const { addJourney } = await import("./store/bound/journeys");
    const product = await createProduct(`journey-${Math.random().toString(36).slice(2, 8)}`);
    const j = await addJourney({ productId: product.id, title: "A guest orders a coffee", roles: ["Guest"], why: "Most visits end in an order." });
    return { product, j, complete: () => completeJourneys(product.id, [j.ref]) };
  }

  it("is one item per journey, from the product's journey, which refreshes in place and unread on a second recording", async () => {
    const { product, j, complete } = await changed();
    expect(mine((await readInbox()).items, product.id)).toEqual([]);
    await complete();
    const first = await record(product.id, j.id, j.ref, "a".repeat(40));
    const [row] = mine((await readInbox()).items, product.id);
    expect(row).toMatchObject({
      key: `journey:${j.id}`,
      kind: "journey",
      subject: "A guest orders a coffee",
      from: { lead: `${product.name} journey`, trail: null },
      snippet: "Recorded after its test changed (aaa)",
      unread: true,
      journey: { id: j.id, ref: j.ref, recording: first, durationMs: 41_000 },
    });
    const opened = new Date().toISOString();
    expect(isUnread(row, { openedAt: opened })).toBe(false);

    await tick();
    const second = await record(product.id, j.id, j.ref, "b".repeat(40));
    const items = mine((await readInbox()).items, product.id);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ key: row.key, journey: { recording: second } });
    expect(isUnread(items[0], { openedAt: opened })).toBe(true);
  });

  it("leaves Needs you on an Accept, and History says who accepted it at which commit", async () => {
    const { acceptJourneyRecording } = await import("./store/bound/journey-answers");
    const { product, j, complete } = await changed();
    await complete();
    const arrived = new Date(Date.now() - 1000).toISOString();
    const rec = await record(product.id, j.id, j.ref, "c".repeat(40));
    await acceptJourneyRecording({ journeyId: j.id, version: "c".repeat(40), recording: rec, personId: "p-sam" });
    expect(mine((await readInbox()).items, product.id)).toEqual([]);
    const [row] = await settledRows([{ key: `journey:${j.id}`, arrivedAt: arrived, goneAt: new Date().toISOString(), openedAt: null, appearance: null } as unknown as InboxPush]);
    expect(row).toMatchObject({ kind: "journey", product: { id: product.id }, settled: { how: "Accepted", then: ", as recorded at ccccccc" } });
  });

  it("keeps a redirect in History, saying where the words went", async () => {
    const { redirectJourneyRecording } = await import("./store/bound/journey-answers");
    const { product, j, complete } = await changed();
    await complete();
    const arrived = new Date(Date.now() - 1000).toISOString();
    const rec = await record(product.id, j.id, j.ref, "d".repeat(40));
    await redirectJourneyRecording({ journeyId: j.id, recording: rec, step: 1, stepTitle: steps[0].title, words: "Offer oat milk", personId: "p-sam", sentTo: "exploration", sessionId: null });
    expect(mine((await readInbox()).items, product.id)).toEqual([]);
    const [row] = await settledRows([{ key: `journey:${j.id}`, arrivedAt: arrived, goneAt: new Date().toISOString(), openedAt: null, appearance: null } as unknown as InboxPush]);
    expect(row.settled).toMatchObject({ how: "Redirected at step 1", then: ": Offer oat milk, which started an exploration" });
  });
});

describe("a todo's still (AFK-1866)", () => {
  async function taken(line: string | null = "the order form, empty") {
    const { nameStill, startTakingStill, endStill } = await import("./store/bound/stills");
const { createTodo } = await import("./store/bound/todo-writes");
    const product = await createProduct(`still-${Math.random().toString(36).slice(2, 8)}`);
    const todo = await createTodo(product.id, "The order form, empty", { creator: "human" } as never);
    const still = await nameStill({ productId: product.id, todoId: todo.id, todoRef: todo.ref, repoName: "app", line, check: "e2e", test: { file: "e2e/s.spec.js", name: "empty" }, attachment: "still", sessionId: null });
    const take = async () => {
      await startTakingStill(still.id, "landing", "e".repeat(40));
      await endStill(still.id, { state: "taken", file: `${still.id}.png`, mediaType: "image/png" });
    };
    return { product, todo, still, take };
  }

  it("is one item per still once taken, from the product's still, with its todo's title and its Still line", async () => {
    const { product, todo, still, take } = await taken();
    expect(mine((await readInbox()).items, product.id)).toEqual([]);
    await take();
    const [row] = mine((await readInbox()).items, product.id);
    expect(row).toMatchObject({
      key: `still:${still.id}`,
      kind: "still",
      ref: todo.ref,
      subject: "The order form, empty",
      from: { lead: `${product.name} still`, trail: null },
      snippet: "the order form, empty",
      unread: true,
      still: { id: still.id, todoRef: todo.ref, line: "the order form, empty" },
    });
  });

  it("leaves Needs you on an answer, and History says how it was settled", async () => {
    const { answerStill } = await import("./store/bound/stills");
    const { product, still, take } = await taken();
    await take();
    const arrived = new Date(Date.now() - 1000).toISOString();
    await answerStill({ stillId: still.id, how: "accepted", version: "e".repeat(40), words: null, personId: "p-sam", sentTo: null });
    expect(mine((await readInbox()).items, product.id)).toEqual([]);
    const [row] = await settledRows([{ key: `still:${still.id}`, arrivedAt: arrived, goneAt: new Date().toISOString(), openedAt: null, appearance: null } as unknown as InboxPush]);
    expect(row).toMatchObject({ kind: "still", product: { id: product.id }, settled: { how: "Accepted", then: ", as taken at eeeeeee" } });
  });
});

describe("a todo's still taken again at its branch (AFK-7229)", () => {
  async function named() {
    const { nameStill } = await import("./store/bound/stills");
    const product = await createProduct(`still-${Math.random().toString(36).slice(2, 8)}`);
    const todo = await createTodo(product.id, "The order form, empty", { creator: "human" } as never);
    await nameStill({ productId: product.id, todoId: todo.id, todoRef: todo.ref, repoName: "app", line: "the order form, empty", check: "e2e", test: { file: "e2e/s.spec.js", name: "empty" }, attachment: "still", sessionId: null });
    const take = async (sha: string) => {
      const { queueStill, startTakingQueued, endStill } = await import("./store/bound/stills");
      const still = (await queueStill({ todoId: todo.id, repoName: "app", branch: "form", sha }))!;
      await startTakingQueued(still.id);
      await endStill(still.id, { state: "taken", file: `${still.id}.png`, mediaType: "image/png" });
      return still;
    };
    return { product, todo, take };
  }

  it("refreshes its one item in place, unread again, with the new head and time", async () => {
    const { product, todo, take } = await named();
    const first = await take("a".repeat(40));
    const [row] = mine((await readInbox()).items, product.id);
    expect(row).toMatchObject({ key: `still:${todo.id}:app`, kind: "still", snippet: `Taken at aaaaaaa, before ${todo.ref} lands: the order form, empty`, still: { id: first.id } });
    const opened = new Date().toISOString();
    expect(isUnread(row, { openedAt: opened })).toBe(false);

    await tick();
    const second = await take("b".repeat(40));
    const items = mine((await readInbox()).items, product.id);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ key: row.key, snippet: `Taken at bbbbbbb, before ${todo.ref} lands: the order form, empty`, still: { id: second.id } });
    expect(items[0].at > row.at).toBe(true);
    expect(isUnread(items[0], { openedAt: opened })).toBe(true);
  });

  it("stands for the one before once answered, and History reads the still answered since it arrived", async () => {
    const { answerStill } = await import("./store/bound/stills");
    const { product, todo, take } = await named();
    await take("a".repeat(40));
    await tick();
    const arrived = new Date().toISOString();
    const second = await take("b".repeat(40));
    await answerStill({ stillId: second.id, how: "accepted", version: "b".repeat(40), words: null, personId: "p-sam", sentTo: null });
    expect(mine((await readInbox()).items, product.id)).toEqual([]);
    const [row] = await settledRows([{ key: `still:${todo.id}:app`, arrivedAt: arrived, goneAt: new Date().toISOString(), openedAt: null, appearance: null } as unknown as InboxPush]);
    expect(row).toMatchObject({ key: `still:${todo.id}:app`, kind: "still", still: { id: second.id }, settled: { how: "Accepted", then: ", as taken at bbbbbbb" } });
  });
});

describe("a parked Do's newest Do (AFK-4509)", () => {
  // As SessionManager.dosOn reads it for the retry pass: a Do is a session whose mode is `do`.
  const session = (id: string, mode: string | undefined) => ({ id, mode }) as unknown as HarnessSession;

  it("picks neither a session with no mode nor one of a retired job over an older Do", () => {
    expect(newestDo([session("do", "do"), session("none", undefined)])?.id).toBe("do");
    expect(newestDo([session("do", "do"), session("chat", "chat")])?.id).toBe("do");
    expect(newestDo([session("old", "do"), session("new", "do"), session("none", undefined)])?.id).toBe("new");
  });

  it("finds none where no session is a Do", () => {
    expect(newestDo([session("none", undefined), session("chat", "chat")])).toBeNull();
  });
});
