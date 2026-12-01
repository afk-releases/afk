// AFK-723. The Inbox is read once for everyone who asks while nothing has
// changed: /api/inbox, the chrome's keys on /api/status and the push tick
// share it, and a write this process commits is in the next read at once,
// without waiting for its nudge to come back.

import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { GET as status } from "@/app/api/status/route";
import { GET as inboxRoute } from "@/app/api/inbox/route";
import { deferQuestion } from "./store/bound/deferred-questions";
import { createProduct } from "./store/bound/products";
import { createSession } from "./store/bound/sessions";
import { createTodo } from "./store/bound/todo-writes";
import { openInboxItems, type InboxPayload } from "./domain/activity";
import { type AppStatus } from "./domain/chrome-status";
import { BY_HUMAN } from "./domain/todos";
import { INBOX_KEEP_MS, INBOX_SETTLE_MS, chromeInbox, freshenInboxSummary, itemSessions, readInbox, sharedInbox } from "./inbox";
import { needsYouItems } from "./overview-read";
import { changeCount } from "./live";
import { countStatements } from "./store/connection";
import { macPerson } from "./people";
import { withRequestNote } from "./request-note";

/** Run `fn` as a person's press (AFK-9105): a POST of theirs, which breaks the Inbox's settle. */
const pressing = <T>(fn: () => Promise<T>) => withRequestNote({ source: "person", route: "POST /api/questions/[id]/answer", statements: 0, bytes: null }, fn);

/** A product under a name of its own, so a retry's setup never meets the first attempt's row (AFK-9590). */
const productNamed = (name: string) => createProduct(`${name} ${Math.random()}`);

const keys = (inbox: InboxPayload) => openInboxItems(inbox).map((i) => i.key);

async function askOne(productId: string, n: number) {
  const todo = await createTodo(productId, `Asked ${n}`, BY_HUMAN);
  const session = await createSession("todo", todo.id, "Do", "do");
  return await deferQuestion({
    productId,
    todoId: todo.id,
    sessionId: session.id,
    question: `Question ${n}?`,
    options: [{ label: "Yes" }, { label: "No" }],
  });
}

// A Mac's one person is made at boot, before anything reads who an item is for (AFK-1040).
beforeAll(async () => {
  await macPerson();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("the shared Inbox", () => {
  it("is one read for callers who ask at once, and again for a caller after", async () => {
    // Held inside one bucket, which a slow run's reads could straddle (AFK-2882).
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now - (now % INBOX_KEEP_MS) + INBOX_KEEP_MS);
    const [a, b] = await Promise.all([sharedInbox(), sharedInbox()]);
    expect(b).toBe(a);
    expect(await sharedInbox()).toBe(a);
  });

  it("is read afresh the moment a person's press in this process writes", async () => {
    const product = await productNamed("Shared inbox");
    const before = await sharedInbox();
    const q = await pressing(() => askOne(product.id, 1));
    const after = await sharedInbox();
    expect(after).not.toBe(before);
    expect(keys(after)).toContain(`questions:${q.todoId}`);
  });

  it("is read afresh once it has stood its limit", async () => {
    const first = await sharedInbox();
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now + INBOX_KEEP_MS);
    expect(await sharedInbox()).not.toBe(first);
  });

  // AFK-3914. A look need not wait for a fresh read because ten seconds went
  // by; the chrome's summary and the push tick still read afresh, so the
  // summary never stands on a read older than it says.
  it("answers /api/inbox with the last read once only its bucket has run out, and reads afresh for everyone else", async () => {
    const now = Date.now();
    const start = now - (now % INBOX_KEEP_MS) + INBOX_KEEP_MS;
    const clock = vi.spyOn(Date, "now").mockReturnValue(start);
    const first = await sharedInbox();
    clock.mockReturnValue(start + INBOX_KEEP_MS);
    expect(await sharedInbox({ lastRead: true })).toBe(first);
    const fresh = await sharedInbox();
    expect(fresh).not.toBe(first);
    expect(await sharedInbox({ lastRead: true })).toBe(fresh);
  });

  it("answers /api/inbox afresh after a person's press, whatever the time", async () => {
    const product = await productNamed("Last read");
    const before = await sharedInbox({ lastRead: true });
    const q = await pressing(() => askOne(product.id, 3));
    const after = await sharedInbox({ lastRead: true });
    expect(after).not.toBe(before);
    expect(keys(after)).toContain(`questions:${q.todoId}`);
  });

  it("gives the chrome the keys of what /api/inbox lists, and nothing more", async () => {
    const product = await productNamed("Chrome keys");
    // A press, so neither read stands settled on an earlier one (AFK-9590): a
    // line's write may wait out INBOX_SETTLE_MS, and under load the route's
    // read fell past the settle while the summary's did not. The route reads
    // a settle later here, as a slow run's did.
    await pressing(() => askOne(product.id, 2));
    await freshenInboxSummary();
    const chrome = (await (await status()).json()) as AppStatus;
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now + INBOX_SETTLE_MS);
    const page = (await (await inboxRoute()).json()) as InboxPayload;
    expect(chrome.inbox.keys).toEqual(keys(page));
    expect(chrome.inbox.keys.length).toBeGreaterThan(0);
    expect(chrome).not.toHaveProperty("todo");
    expect(chrome.explorationsWaiting).toBe(0);
    expect(chrome.version).toBe(process.env.NEXT_PUBLIC_AFK_VERSION ?? "unknown");
  });
});

// AFK-1806. /api/status reads the Inbox as the chrome keeps it, and never
// waits for a read of the Inbox: a nudge follows a write, which nearly always
// outdated the Inbox's own read, so every tab's refetch waited for one.
describe("the chrome's Inbox", () => {
  it("answers with the summary as it stands, and catches up without the request waiting", async () => {
    const product = await productNamed("Kept summary");
    await askOne(product.id, 3);
    await freshenInboxSummary();
    const held = ((await (await status()).json()) as AppStatus).inbox.keys;

    const q = await pressing(() => askOne(product.id, 4));
    const before = changeCount();
    let reads = 0;
    const counted = await countStatements(async () => {
      const chrome = (await (await status()).json()) as AppStatus;
      reads = chrome.inbox.keys.length;
      return chrome;
    });
    // Answered from what was kept: the new question is not in it yet.
    expect(counted.value.inbox.keys).toEqual(held);
    expect(reads).toBe(held.length);

    // The refresh that request started reads it, and nudges the tabs.
    await freshenInboxSummary();
    const chrome = (await (await status()).json()) as AppStatus;
    expect(chrome.inbox.keys).toContain(`questions:${q.todoId}`);
    expect(chrome.inbox.keys).toEqual(keys(await sharedInbox()));
    expect(changeCount()).toBeGreaterThan(before);
  });

  it("makes none of the Inbox's own statements", async () => {
    await freshenInboxSummary();
    const inbox = new Set((await countStatements(() => readInbox())).statements);
    const counted = await countStatements(() => status());
    // The Inbox reads tables nothing else on the chrome does: its pushes, say.
    const shared = counted.statements.filter((t) => /inbox_push/i.test(t));
    expect(shared).toEqual([]);
    expect([...inbox].some((t) => /inbox_push/i.test(t))).toBe(true);
  });
});

// AFK-2107. Overview's Needs you reads the chrome's summary rather than the
// Inbox, so what it counts must be what the Inbox itself lists.
describe("Overview's Needs you", () => {
  it("counts off the summary what the Inbox lists, with each reader's cut", async () => {
    const product = await productNamed("Needs you");
    await pressing(() => askOne(product.id, 5));
    await pressing(() => askOne(product.id, 6));
    await freshenInboxSummary();
    const inbox = await sharedInbox();
    const summary = await chromeInbox();
    const me = (await macPerson()).id;
    for (const reader of [null, me, "someone else"]) {
      // The cut the route made of the Inbox's own items before (AFK-1040).
      const shown = openInboxItems(inbox).filter(
        (i) => !i.to || reader === null || (i.to.people.length === 1 && i.to.people[0] === reader),
      );
      const fromInbox = shown.map((i) => ({ kind: i.kind, at: i.at, productId: i.product?.id ?? null, sessions: itemSessions(i) }));
      const fromSummary = needsYouItems(summary, reader);
      expect(fromSummary).toEqual(fromInbox);
      // Count, kinds, oldest and the sessions asking, as Overview reads them.
      const oldest = (xs: { at: string }[]) => xs.reduce<string | null>((a, i) => (a === null || i.at < a ? i.at : a), null);
      expect(fromSummary.length).toBe(shown.length);
      expect(oldest(fromSummary)).toBe(oldest(shown));
      expect(new Set(fromSummary.flatMap((i) => i.sessions))).toEqual(new Set(shown.flatMap(itemSessions)));
    }
    expect(needsYouItems(summary, null).filter((i) => i.productId === product.id)).toHaveLength(2);
  });
});

// AFK-9105. While sessions work, the Inbox and status settle for
// `INBOX_SETTLE_MS` on what the line writes, and a person's press breaks
// that, so whoever pressed sees it on their next look.
describe("the Inbox's and status's settle", () => {
  /** Held at the start of a bucket, so only the settle decides. */
  function heldAtBucketStart(): void {
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now - (now % INBOX_KEEP_MS) + INBOX_KEEP_MS + 1);
  }
  const look = (route: (r: Request) => Promise<Response>, path: string, etag?: string | null) =>
    route(new Request(`http://x${path}`, etag ? { headers: { "If-None-Match": etag } } : undefined));
  const inboxLook = (etag?: string | null) => look(inboxRoute as (r: Request) => Promise<Response>, "/api/inbox", etag);
  const statusLook = async () => ((await (await look(status as (r: Request) => Promise<Response>, "/api/status")).json()) as AppStatus).inbox.keys;

  it("answers /api/inbox as the tab holds it after the line's write, and afresh after a person's press", async () => {
    heldAtBucketStart();
    const product = await productNamed("Settled Inbox");
    await pressing(() => askOne(product.id, 7));
    const etag = (await inboxLook()).headers.get("ETag");
    const line = await askOne(product.id, 8);
    expect((await inboxLook(etag)).status).toBe(304);

    const pressed = await pressing(() => askOne(product.id, 9));
    const res = await inboxLook(etag);
    expect(res.status).toBe(200);
    const listed = keys((await res.json()) as InboxPayload);
    expect(listed).toContain(`questions:${pressed.todoId}`);
    expect(listed).toContain(`questions:${line.todoId}`);
  });

  it("counts on /api/status the line's write a settle late, and a person's press on their next look", async () => {
    heldAtBucketStart();
    const product = await productNamed("Settled count");
    await pressing(() => askOne(product.id, 10));
    await freshenInboxSummary();
    const held = await statusLook();
    const line = await askOne(product.id, 11);
    await freshenInboxSummary();
    expect(await statusLook()).toEqual(held);

    const pressed = await pressing(() => askOne(product.id, 12));
    // The look after the press starts the summary's refresh; once it has read, the next look counts it.
    await statusLook();
    await freshenInboxSummary();
    const counted = await statusLook();
    expect(counted).toContain(`questions:${pressed.todoId}`);
    expect(counted).toContain(`questions:${line.todoId}`);
  });
});
