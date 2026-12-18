// AFK-686. New Inbox items push: once each, a minute's worth as one, never
// for a seen item, and an acted-on item's notification is closed. AFK-760:
// a push reads From, then "Subject: snippet"; a stored question's item is
// its asker's, and a new batch from that asker pushes again; Install is no
// item; a settled row never pushes.

import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { getInboxPush, inboxReadsOf, keepInboxSights, keepInboxStayRow, listInboxHistory, openInboxStayRow, recordInboxArrival } from "@/lib/store/bound/inbox-pushes";
import { listPushLog } from "@/lib/store/bound/push-log";
import { countStatements } from "@/lib/store/connection";
import { INBOX_BOARD_READER, INBOX_STUCK_COOL_MS, type InboxItem, type InboxPayload } from "./domain/activity";
import { type TodoNeed } from "./domain/todos";
import { inboxPushTick, itemPush, markOpened, markSeen, pushFor, RETURN_MS, WINDOW_MS, windowPush, type InboxPushWorld } from "./inbox-push";
import { inboxWithheld } from "./push";
import { BY_EYE_SET_UP_BOUND_MS, setUpStateOf } from "./by-eye-set-up";
import { EVERYTHING, type Sight } from "./sight";

const need = (ref: string): TodoNeed => ({
  ref,
  id: ref,
  title: ref,
  state: "open",
  outcome: null,
  productId: "p1",
  productName: "afk",
});

let n = 0;
function question(over: Partial<InboxItem> = {}): InboxItem {
  n += 1;
  return {
    key: `questions:t${n}-${Math.random()}`,
    kind: "question",
    ref: "AFK-1",
    title: "Which?",
    product: { id: "p1", name: "afk" },
    client: null,
    from: { lead: "AFK-1", trail: "afk Do" },
    subject: "Vault subscription",
    snippet: "Which subscription should the vaults live in?",
    count: 1,
    at: "2026-10-10T08:00:00.000Z",
    due: null,
    unblocks: [],
    behind: 0,
    unread: true,
    settled: null,
    question: {
      id: `q${n}`,
      question: "Which subscription should the vaults live in?",
      header: null,
      multiSelect: false,
      options: [],
      forwardedBy: null,
      why: null,
      canvasUrl: null,
      design: null,
      hasImage: false,
      hand: null,
      sessionId: `s${n}`,
      sessionHref: null,
      todoId: `t${n}`,
    },
    ...over,
  };
}

/** A scripted world: the Inbox as set, and every push and close recorded. */
function world(items: InboxItem[] = []) {
  const state = { items, watched: new Set<string>(), sights: new Map<string, Sight>() };
  const notify = vi.fn(async (_push: { title: string; body: string; url: string; tag: string; keys: string[] }, _people?: readonly string[] | null) => 1);
  const close = vi.fn(async (_tag: string) => {});
  const w: InboxPushWorld = {
    read: async (): Promise<InboxPayload> => ({ items: state.items }),
    watched: (id) => state.watched.has(id),
    notify,
    close,
    sightOf: async (id) => state.sights.get(id) ?? EVERYTHING,
  };
  return { state, notify, close, w };
}

const t0 = new Date("2026-10-10T12:00:00.000Z");
const at = (ms: number) => new Date(t0.getTime() + ms);

beforeAll(async () => {
  // What stands when the record first starts is taken as seen.
  const { state, w, notify } = world([question()]);
  await inboxPushTick(w, at(-10 * 60_000));
  state.items = [];
  await inboxPushTick(w, at(-9 * 60_000));
  expect(notify).not.toHaveBeenCalled();
});

describe("inboxPushTick", () => {
  it("pushes a new item once, when its minute is up, tagged by item and opening the Inbox at it", async () => {
    const item = question();
    const { notify, w } = world([item]);
    expect(await inboxPushTick(w, at(0))).toBe(WINDOW_MS);
    expect(notify).not.toHaveBeenCalled();
    await inboxPushTick(w, at(WINDOW_MS));
    expect(notify).toHaveBeenCalledOnce();
    expect(notify.mock.calls[0][0]).toMatchObject({
      title: "AFK-1 afk Do",
      body: "Vault subscription: Which subscription should the vaults live in?",
      tag: `inbox:${item.key}`,
      url: `/inbox?item=${encodeURIComponent(item.key)}`,
      keys: [item.key],
    });
    await inboxPushTick(w, at(WINDOW_MS * 5));
    expect(notify).toHaveBeenCalledOnce();
  });

  // AFK-9105. The read a tick takes may be a few seconds settled; the push it sends is a decision on it (rule 2.16).
  it("reads the Inbox past its settle before it sends, and never pushes an item that left inside it", async () => {
    const [gone, staying] = [question(), question()];
    const { state, notify, w } = world([gone, staying]);
    const fresh = vi.fn(async (): Promise<InboxPayload> => ({ items: [staying] }));
    w.readFresh = fresh;
    await inboxPushTick(w, at(0));
    expect(fresh).not.toHaveBeenCalled();
    // The settled read still lists both; the fresh one, read only to send, has `gone` gone.
    await inboxPushTick(w, at(WINDOW_MS));
    expect(fresh).toHaveBeenCalledOnce();
    expect(notify).toHaveBeenCalledOnce();
    expect(notify.mock.calls[0][0].keys).toEqual([staying.key]);
    // The next tick's read records it gone, never pushed.
    state.items = [staying];
    await inboxPushTick(w, at(WINDOW_MS + 1_000));
    expect(notify).toHaveBeenCalledOnce();
  });

  it("pushes three items arriving within a minute as one", async () => {
    const [a, b, c] = [question(), question(), question()];
    const { state, notify, w } = world([a]);
    await inboxPushTick(w, at(0));
    state.items = [a, b];
    await inboxPushTick(w, at(20_000));
    state.items = [a, b, c];
    expect(await inboxPushTick(w, at(40_000))).toBe(20_000);
    await inboxPushTick(w, at(60_000));
    expect(notify).toHaveBeenCalledOnce();
    const push = notify.mock.calls[0][0];
    expect(push.title).toBe("3 new in your Inbox");
    expect(push.keys).toEqual([a.key, b.key, c.key]);
    expect(push.url).toBe("/inbox");
    await inboxPushTick(w, at(200_000));
    expect(notify).toHaveBeenCalledOnce();
  });

  it("pushes each addressee only their own items, and never one they have seen or have on screen (AFK-1040)", async () => {
    vi.stubEnv("AFK_HUB", "1");
    const to = (people: string[]) => ({ kind: "steer" as const, owner: null, group: null, scope: "afk", unowned: true, people });
    const samOnly = question({ to: { ...to(["sam"]), kind: "owner", owner: { id: "sam", name: "Sam" }, unowned: false } });
    const both = question({ to: to(["sam", "jo"]) });
    const joWatching = question({ to: to(["sam", "jo"]) });
    const { state, notify, w } = world([samOnly, both, joWatching]);
    const seenBy = new Map<string, Set<string>>();
    w.readsOf = async (id) => new Map([...(seenBy.get(id) ?? [])].map((key) => [key, { seenAt: at(0).toISOString(), openedAt: null }]));
    w.watchers = (session) => (session === joWatching.question!.sessionId ? ["jo"] : []);
    state.watched.add(joWatching.question!.sessionId);
    // Jo has `both` listed on screen: seen by Jo alone, so Sam is still pushed it.
    seenBy.set("jo", new Set([both.key]));
    await markSeen([both.key], at(0), "jo");
    await inboxPushTick(w, at(1_000));
    await inboxPushTick(w, at(WINDOW_MS * 2));
    // Jo has seen one and is looking at the other, so only Sam is pushed, all three.
    const pushes = notify.mock.calls.map(([push, people]) => ({ keys: [...push.keys].sort(), people }));
    expect(pushes).toEqual([{ keys: [samOnly.key, both.key, joWatching.key].sort(), people: ["sam"] }]);
    vi.unstubAllEnvs();
  });

  // AFK-2031: the pushes read `itemReaches`, as the list does, so nobody is
  // pushed an item their Inbox won't list, nor marked seen by having it on screen.
  it("pushes, and marks seen, only an addressee who reads the item's scope", async () => {
    vi.stubEnv("AFK_HUB", "1");
    const to = { kind: "steer" as const, owner: null, group: null, scope: "afk", unowned: true, people: ["sam", "jo"] };
    const item = question({ to });
    const watched = question({ to });
    const { state, notify, w } = world([item, watched]);
    state.sights.set("jo", { all: null, clients: {}, products: { "elsewhere": "member" } });
    state.sights.set("sam", { all: null, clients: {}, products: { p1: "member" } });
    w.watchers = (session) => (session === watched.question!.sessionId ? ["jo"] : []);
    state.watched.add(watched.question!.sessionId);
    await inboxPushTick(w, at(1_000));
    await inboxPushTick(w, at(WINDOW_MS * 2));
    const pushes = notify.mock.calls.map(([push, people]) => ({ keys: [...push.keys].sort(), people }));
    // Jo reads no scope of p1's, so Jo having it on screen doesn't mark it seen, and Sam is pushed both.
    expect(pushes).toEqual([{ keys: [item.key, watched.key].sort(), people: ["sam"] }]);
    vi.unstubAllEnvs();
  });

  it("never pushes an item seen on an Inbox page, or whose session is on screen", async () => {
    const [onPage, watched] = [question(), question()];
    const { state, notify, w } = world([onPage, watched]);
    await markSeen([onPage.key], at(0));
    state.watched.add(watched.question!.sessionId);
    await inboxPushTick(w, at(1_000));
    await inboxPushTick(w, at(WINDOW_MS * 2));
    expect(notify).not.toHaveBeenCalled();
  });

  it("closes a notification once every item it carried has left, and only then", async () => {
    const [a, b] = [question(), question()];
    const { state, close, w } = world([a, b]);
    await inboxPushTick(w, at(0));
    await inboxPushTick(w, at(WINDOW_MS));
    const tag = (await getInboxPush(a.key))!.tag!;
    // Earlier tests' items have left this world's Inbox too, so count this tag's closes alone.
    const closes = () => close.mock.calls.filter(([t]) => t === tag).length;
    state.items = [b];
    await inboxPushTick(w, at(WINDOW_MS + 1_000));
    expect(closes()).toBe(0);
    state.items = [];
    await inboxPushTick(w, at(WINDOW_MS + 2_000));
    expect(closes()).toBe(1);
    await inboxPushTick(w, at(WINDOW_MS + 3_000));
    expect(closes()).toBe(1);
  });

  it("takes an item back within the allowance as the same one, and one back later as new", async () => {
    const item = question();
    const { state, notify, w } = world([item]);
    await inboxPushTick(w, at(0));
    await inboxPushTick(w, at(WINDOW_MS));
    state.items = [];
    await inboxPushTick(w, at(WINDOW_MS + 1_000));
    state.items = [item];
    await inboxPushTick(w, at(WINDOW_MS + 2_000));
    await inboxPushTick(w, at(WINDOW_MS * 3));
    expect(notify).toHaveBeenCalledOnce();
    state.items = [];
    await inboxPushTick(w, at(WINDOW_MS * 4));
    state.items = [item];
    const back = WINDOW_MS * 4 + RETURN_MS + 1;
    await inboxPushTick(w, at(back));
    await inboxPushTick(w, at(back + WINDOW_MS));
    expect(notify).toHaveBeenCalledTimes(2);
  });

  it("pushes a branch still once, and never again when it is taken again under its key (AFK-7229)", async () => {
    const still = question({ key: `still:t-${Math.random()}:afk`, kind: "still", question: undefined, still: { id: "s1", todoRef: "AFK-1", line: null }, snippet: "Taken at aaaaaaa, before AFK-1 lands" });
    const { state, notify, w } = world([still]);
    await inboxPushTick(w, at(0));
    await inboxPushTick(w, at(WINDOW_MS));
    expect(notify).toHaveBeenCalledOnce();
    state.items = [{ ...still, at: at(WINDOW_MS * 2).toISOString(), snippet: "Taken at bbbbbbb, before AFK-1 lands", still: { id: "s2", todoRef: "AFK-1", line: null } }];
    await inboxPushTick(w, at(WINDOW_MS * 2));
    await inboxPushTick(w, at(WINDOW_MS * 4));
    expect(notify).toHaveBeenCalledOnce();
  });

  it("holds a demo prepared ahead of its hour until the hour", async () => {
    const hour = at(10 * WINDOW_MS).toISOString();
    const demo: InboxItem = {
      ...question(),
      key: `demo:p-${Math.random()}`,
      kind: "demo",
      from: { lead: "afk product manager", trail: null },
      subject: "Demo ready",
      snippet: "6 slides",
      question: undefined,
      demo: { state: "ready", slides: 6, preparedAt: at(0).toISOString(), dueAt: hour },
    };
    const { notify, w } = world([demo]);
    expect(await inboxPushTick(w, at(0))).toBe(10 * WINDOW_MS);
    await inboxPushTick(w, at(5 * WINDOW_MS));
    await inboxPushTick(w, at(10 * WINDOW_MS));
    expect(notify).not.toHaveBeenCalled();
    await inboxPushTick(w, at(11 * WINDOW_MS));
    expect(notify).toHaveBeenCalledOnce();
    expect(notify.mock.calls[0][0]).toMatchObject({ title: "afk product manager", body: "Demo ready: 6 slides" });
  });

  it("pushes an asker's new batch again, and never its older batch left open", async () => {
    const first = question({ at: at(-60_000).toISOString() });
    const { state, notify, w } = world([first]);
    await inboxPushTick(w, at(0));
    await inboxPushTick(w, at(WINDOW_MS));
    expect(notify).toHaveBeenCalledOnce();
    // A new batch: the same asker's item, its newest question later.
    const second = { ...first, at: at(WINDOW_MS + 5_000).toISOString(), subject: "Second batch", count: 2 };
    state.items = [second];
    await inboxPushTick(w, at(WINDOW_MS + 10_000));
    await inboxPushTick(w, at(2 * WINDOW_MS + 10_000));
    expect(notify).toHaveBeenCalledTimes(2);
    expect(notify.mock.calls[1][0].body).toMatch(/^Second batch: /);
    // The new batch answered, the first is its newest open again: not news.
    state.items = [first];
    await inboxPushTick(w, at(3 * WINDOW_MS));
    await inboxPushTick(w, at(5 * WINDOW_MS));
    expect(notify).toHaveBeenCalledTimes(2);
  });

  it("carries a record over from the per-question keys without pushing it again", async () => {
    const item = question();
    // As migration 112 leaves it: seen, with no appearance yet.
    await recordInboxArrival(item.key, null, at(-WINDOW_MS).toISOString(), at(-WINDOW_MS).toISOString());
    const { notify, w } = world([item]);
    await inboxPushTick(w, at(0));
    await inboxPushTick(w, at(WINDOW_MS * 2));
    expect(notify).not.toHaveBeenCalled();
    expect((await getInboxPush(item.key))!.appearance).toBe(item.at);
  });

  it("never pushes a settled row", async () => {
    const settled = question({ settled: { how: "Answered by you", at: null, then: "" }, unread: false });
    const { notify, w } = world([settled]);
    await inboxPushTick(w, at(0));
    await inboxPushTick(w, at(WINDOW_MS * 2));
    expect(notify).not.toHaveBeenCalled();
    expect(await getInboxPush(settled.key)).toBeNull();
  });

  it("stamps an item opened before the tick records it opened, and seen, once recorded, so it does not push (AFK-2806)", async () => {
    const item = question();
    const { notify, w } = world([item]);
    await markOpened(item.key, at(0));
    expect(await getInboxPush(item.key)).toBeNull();
    await inboxPushTick(w, at(500));
    const row = (await getInboxPush(item.key))!;
    expect(row.openedAt).toBe(at(0).toISOString());
    expect(row.seenAt).toBe(at(0).toISOString());
    await inboxPushTick(w, at(1_000));
    await inboxPushTick(w, at(WINDOW_MS * 2));
    expect(notify).not.toHaveBeenCalled();
  });
});

describe("a stuck item (AFK-791)", () => {
  it("is recorded as arriving when it got stuck, and pushes once, a cool-down later", async () => {
    const stuckAt = at(-INBOX_STUCK_COOL_MS - 10_000).toISOString();
    const item = question({
      kind: "stuck",
      key: `stuck:s-${Math.random()}`,
      at: stuckAt,
      question: undefined,
      stuck: { why: "asking", sessionId: "s", todoId: null, live: true, href: null, lastSaid: null, line: null },
    });
    const { notify, w } = world([item]);
    expect(await inboxPushTick(w, at(0))).toBe(WINDOW_MS - 10_000);
    expect((await getInboxPush(item.key))?.arrivedAt).toBe(stuckAt);
    await inboxPushTick(w, at(WINDOW_MS));
    expect(notify).toHaveBeenCalledOnce();
    await inboxPushTick(w, at(WINDOW_MS * 3));
    expect(notify).toHaveBeenCalledOnce();
  });
});

describe("a stuck item back for the same cause (AFK-3127)", () => {
  const holding = (key: string, text: string, stuckAt: string) =>
    question({
      kind: "stuck",
      key,
      at: stuckAt,
      question: undefined,
      stuck: { why: "holding", sessionId: "s", todoId: null, live: false, href: null, lastSaid: null, line: null, finding: { todo: null, text } },
    });

  it("is the stay it left, pushing once, however long it was gone; another cause arrives anew", async () => {
    const key = `stuck:held-${Math.random()}`;
    const first = holding(key, "File the flaky test?", at(-INBOX_STUCK_COOL_MS - 10_000).toISOString());
    const { state, notify, w } = world([first]);
    await inboxPushTick(w, at(0));
    await inboxPushTick(w, at(WINDOW_MS));
    expect(notify).toHaveBeenCalledOnce();
    const arrived = (await getInboxPush(key))!.arrivedAt;
    // Woken, it leaves; it ends again hours later holding the same loose end.
    state.items = [];
    await inboxPushTick(w, at(2 * WINDOW_MS));
    state.items = [holding(key, "File the flaky test?", at(3 * 3_600_000).toISOString())];
    await inboxPushTick(w, at(3 * 3_600_000 + INBOX_STUCK_COOL_MS));
    await inboxPushTick(w, at(3 * 3_600_000 + INBOX_STUCK_COOL_MS + 2 * WINDOW_MS));
    expect(notify).toHaveBeenCalledOnce();
    expect((await getInboxPush(key))?.arrivedAt).toBe(arrived);
    expect((await getInboxPush(key))?.goneAt).toBeNull();
    // Gone again, and back holding another: a new arrival, and a push.
    state.items = [];
    await inboxPushTick(w, at(4 * 3_600_000));
    const other = at(5 * 3_600_000).toISOString();
    state.items = [holding(key, "File the slow route?", other)];
    await inboxPushTick(w, at(5 * 3_600_000 + INBOX_STUCK_COOL_MS));
    await inboxPushTick(w, at(5 * 3_600_000 + INBOX_STUCK_COOL_MS + 2 * WINDOW_MS));
    expect((await getInboxPush(key))?.arrivedAt).toBe(other);
    expect(notify).toHaveBeenCalledTimes(2);
  });
});

describe("the push's words", () => {
  it("reads From, then Subject: snippet, as the row does", () => {
    expect(itemPush(question({ unblocks: [need("AFK-1"), need("AFK-2")] }))).toEqual({
      title: "AFK-1 afk Do",
      body: "Vault subscription: Which subscription should the vaults live in?",
    });
    const stuck = question({
      kind: "stuck",
      ref: "SHOP-280",
      from: { lead: "SHOP-280", trail: "acme-shop Do" },
      subject: "Stalled",
      snippet: "stopped mid-migration",
      question: undefined,
      stuck: { why: "stalled", sessionId: "s", todoId: "t", live: true, href: null, lastSaid: null, line: "stopped mid-migration" },
    });
    expect(itemPush(stuck)).toEqual({ title: "SHOP-280 acme-shop Do", body: "Stalled: stopped mid-migration" });
    const role = question({ from: { lead: "afk ops manager", trail: null }, subject: "Token on argv", snippet: "" });
    expect(itemPush(role)).toEqual({ title: "afk ops manager", body: "Token on argv" });
  });

  it("opens a person's batch on Unclaimed or Others' where every item sits in that tab for them, and an item at itself (AFK-13836, AFK-13843)", () => {
    const to = (people: string[]) => ({ kind: "steer" as const, owner: null, group: null, scope: "afk", unowned: false, people });
    const shared = question({ to: to(["kim", "lee"]) });
    const alsoShared = question({ to: to(["kim", "lee"]) });
    const kims = question({ to: to(["kim"]) });
    expect(pushFor([shared, alsoShared], "kim").url).toBe("/inbox?tab=unclaimed");
    // Both assigned to Lee: still Kim's to act on, in their Others'.
    const lees = { to: { ...to(["kim", "lee"]), assigned: { person: { id: "lee", name: "Lee" }, by: null, at: "2026-12-11T09:00:00.000Z" } } };
    expect(pushFor([question(lees), question(lees)], "kim").url).toBe("/inbox?tab=others");
    expect(pushFor([question(lees), question(lees)], "lee").url).toBe("/inbox");
    expect(pushFor([shared, kims], "kim").url).toBe("/inbox");
    expect(pushFor([shared], "kim").url).toBe(`/inbox?item=${encodeURIComponent(shared.key)}`);
    expect(windowPush([shared, alsoShared]).url).toBe("/inbox");
  });

  it("lists a coalesced push's items", () => {
    const ask = question({ kind: "ask", ref: "SHOP-9", title: "Make a Stripe key", question: undefined });
    const amendment = question({ kind: "amendment", ref: "SHOP-10", subject: "Ops policy amendment", product: { id: "p", name: "shop" }, question: undefined });
    const stuck = question({
      kind: "stuck",
      ref: "SHOP-280",
      from: { lead: "SHOP-280", trail: "shop Do" },
      question: undefined,
      stuck: { why: "stalled", sessionId: "s", todoId: "t", live: true, href: null, lastSaid: null, line: null },
    });
    const asker = question({ from: { lead: "afk ops manager", trail: null }, count: 4 });
    expect(windowPush([ask, amendment, stuck, asker]).body).toBe(
      "Make a Stripe key (SHOP-9), an Ops policy amendment on shop, SHOP-280 shop Do has stalled, and 4 questions from afk ops manager.",
    );
  });

  /* AFK-7220: a command the ops manager placed is from it, for the Do, and a
     coalesced push calls it a command. */
  it("names a placed command as a command from the ops manager for its Do", () => {
    const placed = question({
      from: { lead: "afk ops manager", trail: "for AFK-1" },
      count: 1,
      question: { ...question().question!, command: { title: "Read the log", why: "w", command: "kubectl logs x", productId: "p", ref: "AFK-1" } },
    });
    expect(itemPush(placed).title).toBe("afk ops manager for AFK-1");
    const ask = question({ kind: "ask", ref: "SHOP-9", title: "Make a Stripe key", question: undefined });
    expect(windowPush([ask, placed]).body).toBe("Make a Stripe key (SHOP-9) and a command from afk ops manager for AFK-1.");
  });

  it("names a click op as one, alone and gathered (AFK-10219)", () => {
    const clickOp = question({
      kind: "ask",
      ref: "SHOP-10",
      title: "Make afk's fixture writer App",
      subject: "Make afk's fixture writer App",
      snippet: "The App exists on GitHub.",
      question: undefined,
      ask: { todo: { clickOp: { platform: "GitHub" } } } as never,
    });
    expect(itemPush(clickOp).body).toBe("Click op · Make afk's fixture writer App: The App exists on GitHub.");
    const ask = question({ kind: "ask", ref: "SHOP-9", title: "Make a Stripe key", question: undefined });
    expect(windowPush([ask, clickOp]).body).toBe("Make a Stripe key (SHOP-9) and a click op: Make afk's fixture writer App (SHOP-10).");
  });

  it("names a kick-off as one, never as a demo (AFK-3733)", () => {
    const ask = question({ kind: "ask", ref: "SHOP-9", title: "Make a Stripe key", question: undefined });
    const kickOff = question({ kind: "demo", product: { id: "p", name: "shop" }, question: undefined });
    expect(windowPush([ask, kickOff]).body).toBe("Make a Stripe key (SHOP-9) and shop's kick-off.");
  });

  it("names a journey as one to accept, never as changed (AFK-3732)", () => {
    const ask = question({ kind: "ask", ref: "SHOP-9", title: "Make a Stripe key", question: undefined });
    const journey = question({ kind: "journey", title: "Pay by card", product: { id: "p", name: "shop" }, question: undefined });
    expect(windowPush([ask, journey]).body).toBe("Make a Stripe key (SHOP-9) and a journey to accept on shop: Pay by card.");
  });

  it("names a first draft's document, and an amendment's, never calling either an Ops policy amendment (AFK-3547)", () => {
    const first = question({
      kind: "amendment",
      ref: "SHOP-11",
      title: "shop as it stands",
      subject: "Architecture, first draft",
      snippet: "shop as it stands",
      from: { lead: "shop architect", trail: null },
      product: { id: "p", name: "shop" },
      question: undefined,
      amendment: { id: "a", document: "architect", creates: true } as never,
    });
    expect(itemPush(first)).toEqual({ title: "shop architect", body: "Architecture, first draft: shop as it stands" });
    const balance = question({ kind: "amendment", ref: "SHOP-12", subject: "Balance standard amendment", product: { id: "p", name: "shop" }, question: undefined });
    const ask = question({ kind: "ask", ref: "SHOP-9", title: "Make a Stripe key", question: undefined });
    expect(windowPush([ask, first, balance]).body).toBe("Make a Stripe key (SHOP-9), shop's Architecture, first draft, and a Balance standard amendment on shop.");
  });
});

describe("a device check the UX manager sets up (AFK-11897)", () => {
  const check = (setUp?: NonNullable<InboxItem["byEye"]>["setUp"], itemAt = "2026-10-10T08:00:00.000Z"): InboxItem =>
    question({
      key: "by_eye:c-11897",
      kind: "by_eye",
      ref: null,
      from: { lead: "afk UX manager", trail: null },
      subject: "Plan's long press",
      snippet: "Does a long press open the row's menu?",
      at: itemAt,
      question: undefined,
      byEye: { id: "c-11897", environment: "stg-hub", ...(setUp ? { setUp } : {}) },
    });
  const historyOf = async (key: string) => (await listInboxHistory(null, 1000)).filter((s) => s.key === key);

  it("never pushes or leaves while it is being set up, and pushes once more, read anew, when the stamp or a failed set-up brings it back within the allowance", async () => {
    const { state, notify, w } = world([check()]);
    w.settle = async (gone) => gone.map((row) => ({ ...check(), key: row.key, settled: { how: "Checked on a device", at: row.goneAt, then: "" } }));
    await inboxPushTick(w, at(0));
    await inboxPushTick(w, at(WINDOW_MS));
    expect(notify).toHaveBeenCalledOnce();

    // Set it up: listed, but no stay closes and nothing pushes.
    state.items = [check({ state: "being_set_up", at: at(2 * WINDOW_MS).toISOString() })];
    await inboxPushTick(w, at(2 * WINDOW_MS));
    await inboxPushTick(w, at(4 * WINDOW_MS));
    expect(notify).toHaveBeenCalledOnce();
    expect(await historyOf("by_eye:c-11897")).toEqual([]);
    expect((await getInboxPush("by_eye:c-11897"))?.goneAt).toBeNull();

    // Stamped two minutes later, well inside the allowance: a new appearance, pushed once, saying it is ready.
    const ready = at(4 * WINDOW_MS).toISOString();
    state.items = [check({ state: "ready", at: ready }, ready)];
    await inboxPushTick(w, at(4 * WINDOW_MS));
    await inboxPushTick(w, at(5 * WINDOW_MS));
    await inboxPushTick(w, at(7 * WINDOW_MS));
    expect(notify).toHaveBeenCalledTimes(2);
    expect(notify.mock.calls[1][0]).toMatchObject({ title: "afk UX manager", body: "Ready to check: Plan's long press", keys: ["by_eye:c-11897"] });
    expect((await getInboxPush("by_eye:c-11897"))?.appearance).toBe(ready);

    // Set it up again, and the UX manager's turn ends without a stamp: back once more, saying so.
    state.items = [check({ state: "being_set_up", at: at(8 * WINDOW_MS).toISOString() })];
    await inboxPushTick(w, at(8 * WINDOW_MS));
    const ended = at(9 * WINDOW_MS).toISOString();
    state.items = [check({ state: "not_set_up", at: ended }, ended)];
    await inboxPushTick(w, at(9 * WINDOW_MS));
    await inboxPushTick(w, at(10 * WINDOW_MS));
    expect(notify).toHaveBeenCalledTimes(3);
    expect(notify.mock.calls[2][0].body).toBe("Not set up: the UX manager didn't finish setting it up. Set it up again, or follow the steps yourself.");
    expect(await historyOf("by_eye:c-11897")).toEqual([]);
  });

  it("pushes a set-up its turn ended once, and not again when the bound passes", async () => {
    const own = (item: InboxItem): InboxItem => ({ ...item, key: "by_eye:c-bound", byEye: { ...item.byEye!, id: "c-bound" } });
    const { state, notify, w } = world([own(check())]);
    await inboxPushTick(w, at(0));
    await inboxPushTick(w, at(WINDOW_MS));
    const asked = at(2 * WINDOW_MS).toISOString();
    const press = { setUp: "ux_manager" as const, setUpAskedAt: asked, setUpAt: null };
    const turnEnd = at(4 * WINDOW_MS).toISOString();
    // What the Inbox's read gives the item at each tick, from the press and its turn's end.
    const readAt = (now: Date) => {
      const setUp = setUpStateOf(press, turnEnd, now)!;
      return own(check(setUp, setUp.state === "being_set_up" ? "2026-10-10T08:00:00.000Z" : setUp.at));
    };
    for (const t of [2, 3, 4, 5, 6]) {
      state.items = [readAt(at(t * WINDOW_MS))];
      await inboxPushTick(w, at(t * WINDOW_MS));
    }
    const past = new Date(Date.parse(asked) + BY_EYE_SET_UP_BOUND_MS + WINDOW_MS);
    state.items = [readAt(past)];
    expect(state.items[0].byEye?.setUp).toEqual({ state: "not_set_up", at: turnEnd });
    await inboxPushTick(w, past);
    await inboxPushTick(w, new Date(past.getTime() + 2 * WINDOW_MS));
    expect(notify).toHaveBeenCalledTimes(2);
    expect((await getInboxPush("by_eye:c-bound"))?.appearance).toBe(turnEnd);
  });

  it("is no news where it was stamped before its record began, adopting no appearance", async () => {
    const stamped = { ...check({ state: "ready", at: at(-60 * 60_000).toISOString() }), key: "by_eye:c-old" };
    const { notify, w } = world([stamped]);
    await recordInboxArrival(stamped.key, null, at(0).toISOString(), at(0).toISOString());
    await inboxPushTick(w, at(WINDOW_MS));
    await inboxPushTick(w, at(3 * WINDOW_MS));
    expect(notify).not.toHaveBeenCalled();
  });

  it("names a ready check, and one not set up, gathered", () => {
    const ready = check({ state: "ready", at: at(0).toISOString() });
    const not = { ...check({ state: "not_set_up", at: at(0).toISOString() }), key: "by_eye:c2", subject: "Due today" };
    expect(windowPush([ready, not, check()]).body).toBe(
      "a device check ready on afk: Plan's long press, a device check not set up on afk: Due today, and a device check on afk: Plan's long press.",
    );
  });
});

describe("History's stays (AFK-790)", () => {
  const historyOf = async (key: string) => (await listInboxHistory(null, 1000)).filter((s) => s.key === key);

  it("keeps one entry per stay, with the row History shows written as it leaves, and a blink is no new entry", async () => {
    const item = question();
    const { state, w } = world([item]);
    w.settle = async (gone) =>
      gone.map((row) => ({ ...item, key: row.key, settled: { how: "Answered by you", at: row.goneAt, then: " (Yes)" } }));
    await inboxPushTick(w, at(0));
    expect(await historyOf(item.key)).toEqual([]);

    // It leaves: its stay closes with how it settled.
    state.items = [];
    await inboxPushTick(w, at(60_000));
    const [first] = await historyOf(item.key);
    expect(first).toMatchObject({ goneAt: at(60_000).toISOString(), row: { subject: item.subject, settled: { how: "Answered by you", then: " (Yes)" } } });
    expect(first.row).not.toHaveProperty("question");

    // Back within the allowance, the same stay: it leaves History again.
    state.items = [item];
    await inboxPushTick(w, at(2 * 60_000));
    expect(await historyOf(item.key)).toEqual([]);
    state.items = [];
    await inboxPushTick(w, at(3 * 60_000));
    expect(await historyOf(item.key)).toHaveLength(1);

    // A new batch later is a new need: a new entry, and the earlier stays.
    const again = { ...item, at: at(30 * 60_000).toISOString() };
    state.items = [again];
    await inboxPushTick(w, at(30 * 60_000));
    expect(await historyOf(item.key)).toHaveLength(1);
    state.items = [];
    await inboxPushTick(w, at(31 * 60_000));
    const both = await historyOf(item.key);
    expect(both.map((s) => s.goneAt)).toEqual([at(31 * 60_000).toISOString(), at(3 * 60_000).toISOString()]);
  });

  it("keeps the row an item arrived with where nothing can say how it settled", async () => {
    const item = question();
    const { state, w } = world([item]);
    w.settle = async () => {
      throw new Error("its source is gone");
    };
    await inboxPushTick(w, at(0));
    state.items = [];
    await inboxPushTick(w, at(60_000));
    const [stay] = await historyOf(item.key);
    expect(stay.row).toMatchObject({ subject: item.subject, settled: null });
  });

  it("gives an item that arrived before stays were kept a stay from its push record as it leaves", async () => {
    const key = `ask:before-${Math.random()}`;
    // As migration 115 finds one: a record and no stay (`row` is null, so
    // the arrival's stay is written rowless and History skips it until it leaves).
    await recordInboxArrival(key, null, at(-60_000).toISOString(), at(-60_000).toISOString());
    const { w } = world([]);
    w.settle = async (gone) => gone.map((row) => ({ ...question(), key: row.key, kind: "ask" as const, settled: { how: "Done by you", at: null, then: "" } }));
    await inboxPushTick(w, at(0));
    const [stay] = await historyOf(key);
    expect(stay).toMatchObject({ arrivedAt: at(-60_000).toISOString(), row: { settled: { how: "Done by you" } } });
  });

  it("closes a Guest's item with the Guests its stored stay kept, though this server kept none (AFK-14304)", async () => {
    const key = `ask:guest-${Math.random()}`;
    // As a server before a restart left it: the stay's row kept her, and nothing in this one's memory.
    await recordInboxArrival(key, null, at(-60_000).toISOString(), at(-60_000).toISOString());
    await keepInboxStayRow(key, JSON.stringify({ ...question(), key, kind: "ask", guests: ["p-maria"], guestClient: "c-acme" }));
    const { w } = world([]);
    w.settle = async (gone) => gone.map((row) => ({ ...question(), key: row.key, kind: "ask" as const, settled: { how: "Done by Maria Costa", at: null, then: "" } }));
    await inboxPushTick(w, at(0));
    const [stay] = await historyOf(key);
    expect(stay.row).toMatchObject({ guests: ["p-maria"], guestClient: "c-acme", settled: { how: "Done by Maria Costa" } });
  });

  it("keeps on a stuck item's stay what it last showed, a stay put back included, but not talking with you (AFK-861)", async () => {
    const stuck = (why: "asking" | "stalled" | "talking") =>
      question({
        kind: "stuck",
        key: "stuck:kept",
        subject: { asking: "Asking you", stalled: "Stalled", talking: "Talking with you" }[why],
        at: at(0).toISOString(),
        question: undefined,
        stuck: { why, sessionId: "s-kept", todoId: null, live: true, href: null, lastSaid: null, line: null },
      });
    const subject = async () => JSON.parse((await openInboxStayRow("stuck:kept"))!).subject;
    const { state, w } = world([stuck("stalled")]);
    await inboxPushTick(w, at(0));
    state.items = [stuck("asking")];
    await inboxPushTick(w, at(60_000));
    expect(await subject()).toBe("Asking you");
    state.items = [stuck("talking")];
    await inboxPushTick(w, at(120_000));
    expect(await subject()).toBe("Asking you");
    // It leaves, and is back within the allowance: the stay is put back, and keeps what it shows from that tick.
    state.items = [];
    await inboxPushTick(w, at(180_000));
    state.items = [stuck("stalled")];
    await inboxPushTick(w, at(240_000));
    expect(await subject()).toBe("Stalled");
  });

  it("pages History newest first by when it left", async () => {
    const page = await listInboxHistory(null, 2);
    expect(page).toHaveLength(2);
    const next = await listInboxHistory({ goneAt: page[1].goneAt!, id: page[1].id }, 1000);
    expect(next.map((s) => s.id)).not.toContain(page[0].id);
    expect(next.map((s) => s.id)).not.toContain(page[1].id);
    const all = [...page, ...next].map((s) => s.goneAt!);
    expect(all).toEqual([...all].sort().reverse());
  });
});

type WithheldRow = { key: string; reason: string | null; person: string | null };
/** Rows in one order: rows written in the same millisecond come back in no order of their own. */
const sorted = (rows: WithheldRow[]) => [...rows].sort((a, b) => `${a.key} ${a.person}`.localeCompare(`${b.key} ${b.person}`));
/** The withheld rows `push_log` keeps for these items since `since`: each item, why and whom, `sorted`. */
async function withheldRows(since: string, items: InboxItem[]): Promise<WithheldRow[]> {
  const keys = new Set(items.map((i) => i.key));
  return sorted((await listPushLog(since))
    .filter((e) => e.kind === "inbox" && !e.sent && e.keys?.some((k) => keys.has(k)))
    .map((e) => ({ key: e.keys![0], reason: e.reason, person: e.personId })));
}

describe("the push record of an item never pushed (AFK-456)", () => {
  it("keeps an item that left never pushed, seen first or gone before its minute", async () => {
    const since = new Date().toISOString();
    const [seen, quick, pushed] = [question(), question(), question()];
    const { state, w } = world([seen, quick, pushed]);
    w.withheld = inboxWithheld;
    await inboxPushTick(w, at(0));
    await markSeen([seen.key], at(1_000));
    state.items = [seen, pushed];
    await inboxPushTick(w, at(2_000));
    expect(await withheldRows(since, [seen, quick, pushed])).toEqual([{ key: quick.key, reason: "gone", person: null }]);
    await inboxPushTick(w, at(WINDOW_MS));
    state.items = [];
    await inboxPushTick(w, at(WINDOW_MS * 2));
    // The pushed one is in the record as a push already.
    expect(await withheldRows(since, [seen, quick, pushed])).toEqual(sorted([
      { key: quick.key, reason: "gone", person: null },
      { key: seen.key, reason: "seen", person: null },
    ]));
  });
});

// AFK-13420: a hub's window is claimed pushed before its addressees are
// read, so each addressee it leaves out is kept withheld there, by name.
describe("the push record of each addressee a window leaves out (AFK-13420)", () => {
  const to = (people: string[]) => ({ kind: "steer" as const, owner: null, group: null, scope: "afk", unowned: true, people });
  /** A window's world, every addressee's reads the store's own, and `watching` the session's viewers. */
  function addressed(items: InboxItem[], watching: string[]) {
    const made = world(items);
    made.w.readsOf = inboxReadsOf;
    made.w.watchers = (session) => (items.some((i) => i.question?.sessionId === session) ? watching : []);
    made.w.withheld = inboxWithheld;
    return made;
  }
  const pushedTo = (notify: ReturnType<typeof world>["notify"]) => notify.mock.calls.map(([push, people]) => ({ keys: push.keys, people }));
  afterEach(() => vi.unstubAllEnvs());

  it("keeps a withheld row, on a hub, for each addressee who had seen the item or had its session on screen, and pushes the one left", async () => {
    vi.stubEnv("AFK_HUB", "1");
    const since = new Date().toISOString();
    const item = question({ to: to(["sam", "jo", "kim"]) });
    const { state, notify, w } = addressed([item], ["kim"]);
    await markSeen([item.key], at(0), "jo");
    await inboxPushTick(w, at(1_000));
    await inboxPushTick(w, at(WINDOW_MS * 2));
    expect(pushedTo(notify)).toEqual([{ keys: [item.key], people: ["sam"] }]);
    expect(await withheldRows(since, [item])).toEqual(sorted([
      { key: item.key, reason: "seen", person: "jo" },
      { key: item.key, reason: "viewer", person: "kim" },
    ]));
    // Leaving, it was pushed, so nothing more is kept.
    state.items = [];
    await inboxPushTick(w, at(WINDOW_MS * 3));
    expect(await withheldRows(since, [item])).toHaveLength(2);
  });

  it("keeps a withheld row, on a hub, for every addressee of a window that pushes nobody", async () => {
    vi.stubEnv("AFK_HUB", "1");
    const since = new Date().toISOString();
    const [seen, watched] = [question({ to: to(["jo", "kim"]) }), question({ to: to(["jo"]) })];
    const { state, notify, w } = addressed([seen, watched], ["jo"]);
    await markSeen([seen.key], at(0), "jo");
    await markSeen([seen.key], at(0), "kim");
    await inboxPushTick(w, at(1_000));
    await inboxPushTick(w, at(WINDOW_MS * 2));
    expect(notify).not.toHaveBeenCalled();
    expect(await withheldRows(since, [seen, watched])).toEqual(sorted([
      { key: seen.key, reason: "seen", person: "jo" },
      { key: watched.key, reason: "viewer", person: "jo" },
      { key: seen.key, reason: "seen", person: "kim" },
    ]));
    state.items = [];
    await inboxPushTick(w, at(WINDOW_MS * 3));
    expect(await withheldRows(since, [seen, watched])).toHaveLength(3);
  });

  it("keeps no row, on a Mac's board, for its one person left out of a window, as before", async () => {
    const since = new Date().toISOString();
    const [seen, watched] = [question({ to: to(["sam"]) }), question({ to: to(["sam"]) })];
    const { state, w } = addressed([seen, watched], ["sam"]);
    // The person's own sight, as a hub's would read, so the window still claims both and leaves Sam out of each.
    w.readsOf = async () => new Map([[seen.key, { seenAt: at(0).toISOString(), openedAt: null }]]);
    await inboxPushTick(w, at(1_000));
    await inboxPushTick(w, at(WINDOW_MS * 2));
    state.items = [];
    await inboxPushTick(w, at(WINDOW_MS * 3));
    expect(await withheldRows(since, [seen, watched])).toEqual([]);
  });
});

describe("a sight, recorded as sight alone (AFK-2806)", () => {
  const to = (people: string[]) => ({ kind: "steer" as const, owner: null, group: null, scope: "afk", unowned: true, people });
  /** A hub's world: each person's reads are the store's own. */
  function hub(items: InboxItem[]) {
    vi.stubEnv("AFK_HUB", "1");
    const made = world(items);
    made.w.readsOf = inboxReadsOf;
    made.w.watchers = () => [];
    return made;
  }
  /** Who each push went to, by key. */
  const pushedTo = (notify: ReturnType<typeof world>["notify"], key: string) =>
    notify.mock.calls.filter(([push]) => push.keys.includes(key)).flatMap(([, people]) => people ?? ["everyone"]);
  afterEach(() => vi.unstubAllEnvs());

  it("reads no Inbox, and costs as many statements for 50 keys as for 1, the tick not having recorded them", async () => {
    const keys = (count: number) => Array.from({ length: count }, (_, i) => `questions:unrecorded-${count}-${i}-${Math.random()}`);
    const inboxTables = (statements: string[]) => statements.every((sql) => /inbox_(reads|pushes)/.test(sql));
    for (const hubbed of [false, true]) {
      if (hubbed) vi.stubEnv("AFK_HUB", "1");
      const one = await countStatements(() => markSeen(keys(1), at(0), "jo"));
      const fifty = await countStatements(() => markSeen(keys(50), at(0), "jo"));
      expect(fifty.count).toBe(one.count);
      expect(inboxTables(fifty.statements)).toBe(true);
      const opened = await countStatements(() => markOpened(keys(1)[0], at(0), "jo"));
      expect(opened.count).toBeLessThanOrEqual(3);
      expect(inboxTables(opened.statements)).toBe(true);
      vi.unstubAllEnvs();
    }
  });

  it("never pushes an item seen before the tick records it to the person who saw it, on a hub, and still pushes the one who hasn't", async () => {
    const item = question({ to: to(["sam", "jo"]) });
    const { notify, w } = hub([item]);
    await markSeen([item.key], at(0), "jo");
    expect(await getInboxPush(item.key)).toBeNull();
    await inboxPushTick(w, at(1_000));
    await inboxPushTick(w, at(WINDOW_MS * 2));
    expect(pushedTo(notify, item.key)).toEqual(["sam"]);
  });

  it("pushes a new batch, on a Mac's board, though its asker's earlier batch was seen", async () => {
    const first = question({ at: at(-WINDOW_MS).toISOString() });
    const { state, notify, w } = world([first]);
    await inboxPushTick(w, at(0));
    await markSeen([first.key], at(1_000));
    await inboxPushTick(w, at(WINDOW_MS * 2));
    expect(notify).not.toHaveBeenCalled();
    state.items = [{ ...first, at: at(WINDOW_MS * 3).toISOString(), subject: "Second batch" }];
    await inboxPushTick(w, at(WINDOW_MS * 3 + 1_000));
    await inboxPushTick(w, at(WINDOW_MS * 5));
    expect(pushedTo(notify, first.key)).toEqual(["everyone"]);
  });

  it("pushes a new batch, on a hub, to the person who saw the batch before, and not to one who sees it on a page already open", async () => {
    const first = question({ at: at(-WINDOW_MS).toISOString(), to: to(["sam", "jo"]) });
    const { state, notify, w } = hub([first]);
    await inboxPushTick(w, at(0));
    await markSeen([first.key], at(1_000), "jo");
    await markSeen([first.key], at(1_000), "sam");
    await inboxPushTick(w, at(WINDOW_MS * 2));
    expect(notify).not.toHaveBeenCalled();
    // The batch lands; Sam's open page shows it, and tells it again, before the tick records it.
    const second = { ...first, at: at(WINDOW_MS * 3).toISOString(), subject: "Second batch" };
    state.items = [second];
    await markSeen([first.key], at(WINDOW_MS * 3 + 500), "sam");
    await inboxPushTick(w, at(WINDOW_MS * 3 + 1_000));
    await inboxPushTick(w, at(WINDOW_MS * 5));
    expect(pushedTo(notify, first.key)).toEqual(["jo"]);
  });

  it("pushes an item back after the allowance to the person who saw its stay before, on a hub as on a Mac", async () => {
    for (const hubbed of [false, true]) {
      const item = question({ kind: "alert", key: `alert:back-${Math.random()}`, question: undefined, to: hubbed ? to(["jo"]) : undefined });
      const { state, notify, w } = hubbed ? hub([item]) : world([item]);
      await inboxPushTick(w, at(0));
      await markSeen([item.key], at(1_000), hubbed ? "jo" : null);
      await inboxPushTick(w, at(WINDOW_MS * 2));
      state.items = [];
      await inboxPushTick(w, at(WINDOW_MS * 3));
      state.items = [item];
      const back = WINDOW_MS * 3 + RETURN_MS + 1;
      await inboxPushTick(w, at(back));
      await inboxPushTick(w, at(back + WINDOW_MS));
      expect(pushedTo(notify, item.key)).toEqual([hubbed ? "jo" : "everyone"]);
      vi.unstubAllEnvs();
    }
  });

  it("leaves an item on screen seen, by the person who had it there, whichever of the tick's record and the sight lands first", async () => {
    for (const order of ["sight first", "record first"] as const) {
      // Jo saw the asker's batch before; the new one is on Jo's screen at 2 s.
      const first = question({ at: at(-WINDOW_MS).toISOString(), to: to(["jo"]) });
      await recordInboxArrival(first.key, first.at, at(-WINDOW_MS).toISOString());
      await markSeen([first.key], at(-30_000), "jo");
      const second = { ...first, at: at(1_000).toISOString() };
      const { notify, w } = hub([second]);
      const sight = () => markSeen([first.key], at(2_000), "jo");
      if (order === "sight first") {
        await sight();
        await inboxPushTick(w, at(3_000));
      } else {
        // The tick's own two writes, with the sight landing between them.
        await recordInboxArrival(first.key, second.at, at(3_000).toISOString());
        await sight();
        await keepInboxSights(first.key, second.at, INBOX_BOARD_READER);
      }
      expect((await inboxReadsOf("jo")).get(first.key)?.seenAt).toBe(at(2_000).toISOString());
      await inboxPushTick(w, at(WINDOW_MS * 3));
      expect(pushedTo(notify, first.key)).toEqual([]);
      vi.unstubAllEnvs();
    }
  });

  it("forgets a sight from before the stay at the record, though the tick of the release before recorded nothing of it", async () => {
    // A read the claim alone can tell is old: written before the batch, landing after the record's forgetting.
    const first = question({ at: at(1_000).toISOString(), to: to(["jo"]) });
    const { notify, w } = hub([first]);
    await inboxPushTick(w, at(2_000));
    await markSeen([first.key], at(500), "jo");
    await inboxPushTick(w, at(WINDOW_MS * 2));
    expect(pushedTo(notify, first.key)).toEqual(["jo"]);
  });

  it("keeps an item opened on a hub before the tick records it opened for that person, and on the record", async () => {
    const item = question({ to: to(["jo"]) });
    const { notify, w } = hub([item]);
    await markOpened(item.key, at(0), "jo");
    await inboxPushTick(w, at(500));
    expect((await inboxReadsOf("jo")).get(item.key)).toEqual({ seenAt: at(0).toISOString(), openedAt: at(0).toISOString() });
    expect((await getInboxPush(item.key))?.openedAt).toBe(at(0).toISOString());
    await inboxPushTick(w, at(WINDOW_MS * 2));
    expect(pushedTo(notify, item.key)).toEqual([]);
  });
});

// AFK-14300: an Ask afk put back to On it, telling whoever set its state, is a new appearance of it, read from its row.
describe("an Ask afk put back to On it", () => {
  const ask = (told?: string): InboxItem => {
    const person = { state: "on_it" as const, at: told ?? "2026-10-10T08:00:00.000Z", by: { id: "jo", name: "Jo Bell" }, block: null, told: told ? { at: told, why: { by: "part" as const, person: { id: "ana", name: "Ana Ruiz" } } } : null, writing: null };
    return question({ key: "ask:a-14300", kind: "ask", question: undefined, at: told ?? "2026-10-10T08:00:00.000Z", ask: { todo: { askRaisedAt: null }, person } as never });
  };

  it("arrives anew at the time afk told them, and the same telling never again", async () => {
    const { state, w } = world([ask()]);
    await inboxPushTick(w, at(0));
    expect((await getInboxPush("ask:a-14300"))?.appearance).toBeNull();
    const told = at(2 * WINDOW_MS).toISOString();
    state.items = [ask(told)];
    await inboxPushTick(w, at(2 * WINDOW_MS));
    await inboxPushTick(w, at(3 * WINDOW_MS));
    expect([(await getInboxPush("ask:a-14300"))?.appearance, itemPush(ask(told)).body]).toEqual([told, "Vault subscription: On it · Ana Ruiz did their part"]);
  });

  it("names the answered request only to an addressee who sees its product", async () => {
    const told = at(WINDOW_MS).toISOString();
    const person = { state: "on_it" as const, at: told, by: { id: "jo", name: "Jo Bell" }, block: null, told: { at: told, why: { by: "answer" as const, team: "Payments platform", request: "B-12", productId: "p-ledger" } }, writing: null };
    const to = { kind: "steer" as const, owner: null, group: null, scope: "afk", unowned: true, people: ["jo", "sam"] };
    const item = question({ key: "ask:a-14300-answered", kind: "ask", question: undefined, at: told, to, ask: { todo: { askRaisedAt: null }, person } as never });
    const { state, w } = world([item]);
    // Each push as it went, by whom it went to.
    const sent = new Map<string, string>();
    w.notify = async (push, people) => (people?.forEach((p) => sent.set(p, push.body)), 1);
    state.sights.set("jo", { all: null, clients: {}, products: { p1: "member" } });
    await inboxPushTick(w, at(0));
    await inboxPushTick(w, at(WINDOW_MS * 3));
    expect(Object.fromEntries(sent)).toEqual({ jo: "Vault subscription: On it · Payments platform answered a request", sam: "Vault subscription: On it · Payments platform answered B-12" });
  });
});
