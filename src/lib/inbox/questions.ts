import { todosByIds } from "../store/bound/products";
import { sessionsByIds } from "../store/bound/sessions";
import { listClients } from "../store/bound/clients";
import { draftAsk, draftOf, isDraftCard } from "../loose-end-drafts";
import { pickText } from "../deferred-questions";
import { askerKey } from "../store/inbox-cutover";
import { placedCommand } from "../domain/cards";
import { hrefsForSessions } from "../session-where";
import type { InboxFrom, InboxItem, InboxPush, InboxSettled } from "../domain/activity";
import type { DeferredQuestion, StoredProposal } from "../domain/cards";
import type { Actor } from "../domain/jobs";
import { isRoleJob, type HarnessSession } from "../domain/sessions";
import type { Todo, ListedTodo } from "../domain/todos";
import { fresh, standingFor, asNeed, doFrom, sessionFrom, plainSnippet, paneSession, placesOf, type InboxReader } from "./shared";

/**
 * Open stored questions (AFK-588), one item per asker (AFK-760, Decided 6):
 * a Do's are its todo's, keyed `questions:<todoId>`, and anyone else's its
 * session's. The subject and snippet are its newest question's, and so is
 * its time, so a new batch moves the row to the top. The pane answers its
 * first, in the order they were asked (`POST /api/questions/:id/answer`).
 */
async function questionItems(
  cards: DeferredQuestion[],
  named: (id: string) => { id: string; name: string },
): Promise<InboxItem[]> {
  const [sessions, todos] = await Promise.all([
    sessionsByIds(cards.map((q) => q.sessionId)),
    todosByIds(cards.flatMap((q) => (q.todoId ? [q.todoId] : []))),
  ]);
  const [hrefs, places, clients] = await Promise.all([hrefsForSessions([...sessions.values()]), placesOf([...sessions.values()]), clientsOf(cards)]);
  const askers = new Map<string, DeferredQuestion[]>();
  for (const q of cards) askers.set(askerKey(q), [...(askers.get(askerKey(q)) ?? []), q]);
  const items: InboxItem[] = [];
  for (const [key, asked] of askers) {
    const first = asked[0];
    const newest = asked.reduce((a, b) => (b.createdAt >= a.createdAt ? b : a));
    const product = first.productId ? named(first.productId) : null;
    const client = clientOf(first, clients);
    const at = product?.name ?? client?.name ?? "";
    const session = sessions.get(first.sessionId) ?? null;
    const todo = first.todoId ? (todos.get(first.todoId) ?? null) : null;
    const item: InboxItem = {
      ...fresh(),
      key,
      kind: "question",
      ref: todo?.ref ?? session?.ref ?? null,
      title: questionAsked(newest),
      product,
      client,
      from: placedCommand(first) ? placedFrom(first.forwardedBy!, todo, session, at, places) : askerFrom(todo, session, at, places),
      subject: questionSubject(newest),
      snippet: plainSnippet(questionAsked(newest)),
      count: asked.length,
      at: newest.createdAt,
      // A drafted loose end's todo has closed (AFK-1162): it unblocks nothing.
      unblocks: todo && product && !isDraftCard(first) ? [asNeed(todo, product.name)] : [],
      question: {
        id: first.id,
        question: questionAsked(first),
        header: first.header,
        multiSelect: first.multiSelect,
        options: first.options,
        forwardedBy: first.forwardedBy,
        why: first.why,
        canvasUrl: first.canvasUrl,
        design: first.design,
        hasImage: first.hasImage,
        hand: first.hand,
        toPerson: first.toPerson,
        command: first.command,
        card: first.card,
        sessionId: first.sessionId,
        sessionHref: session ? (hrefs.get(session.id) ?? null) : null,
        todoId: first.todoId,
      },
      ...paneSession(first.sessionId, todo?.title ?? session?.title ?? null, hrefs),
    };
    items.push(todo && !isDraftCard(first) ? standingFor(item, todo.id) : item);
  }
  return items;
}

/** The client of each client session's question (AFK-8606), by id; nothing is read where none is one. */
async function clientsOf(cards: DeferredQuestion[]): Promise<Map<string, string>> {
  if (!cards.some((q) => q.clientId)) return new Map();
  return new Map((await listClients()).map((c) => [c.id, c.name]));
}

/** The client a client session's question was asked at (AFK-8606), as its item names it; null on a product's. */
function clientOf(q: DeferredQuestion, clients: Map<string, string>): { id: string; name: string } | null {
  if (q.productId || !q.clientId) return null;
  const name = clients.get(q.clientId);
  return name === undefined ? null : { id: q.clientId, name };
}

/** A stored question's asker as From: its Do, or the session that asked it. */
function askerFrom(todo: ListedTodo | null, session: HarnessSession | null, productName: string, places: Map<string, string>): InboxFrom {
  if (todo) return doFrom(todo.ref, productName);
  if (session) return sessionFrom(session, places.get(session.id) || productName);
  return { lead: productName, trail: null };
}

/**
 * A command a role placed for its asker (AFK-7220) as From: the role that
 * placed it, "afk ops manager", with whom it serves as the grey trail, "for
 * AFK-1234": a Do's or an exploration's or a pass's ref alone, whose icon
 * names its kind, or a role by its Inbox name, since it has no ref.
 */
export function placedFrom(by: string, todo: ListedTodo | null, session: HarnessSession | null, productName: string, places: Map<string, string>): InboxFrom {
  const lead = `${productName} ${by.replace(/^the /, "")}`;
  const named = (s: HarnessSession) => sessionFrom(s, places.get(s.id) || productName).lead;
  const asker = todo?.ref ?? (session ? (isRoleJob(session.job) ? named(session) : (session.ref ?? named(session))) : null);
  return { lead, trail: asker ? `for ${asker}` : null };
}

/** A question's subject: its own header, or else its first sentence (Decided 5). */
export function questionSubject(q: Pick<DeferredQuestion, "header" | "question"> & { card?: StoredProposal | null }): string {
  // A drafted loose end's subject is the todo it would file (AFK-1282).
  const draft = draftOf(q.card);
  if (draft) return draft.title;
  if (q.header?.trim()) return q.header.trim();
  const flat = q.question.replace(/\s+/g, " ").trim();
  const end = flat.search(/[.?!](\s|$)/);
  return end >= 0 ? flat.slice(0, end + 1) : flat;
}

/**
 * What a question asks, as its row and pane put it: its own words, except a
 * drafted loose end's, which the platform frames (AFK-1282), since a Do wrote
 * them for whoever it expected to read them first and a card stored before
 * that framing still carries them.
 */
export function questionAsked(q: Pick<DeferredQuestion, "question"> & { card?: StoredProposal | null }): string {
  const draft = draftOf(q.card);
  return draft ? draftAsk(draft) : q.question;
}


/** How far either side of an asker's record its settled questions may fall: a tick's lag, and a batch answered as it arrived. */
export const SETTLE_SLACK_MS = 5 * 60_000;

/** When a question was settled: its answer, or its withdrawal. */
export const settledAt = (q: DeferredQuestion): string => (q.answeredAt ?? q.withdrawnAt)!;

/**
 * An asker's record gone, as a row: the questions it settled while that
 * record stood, and the last of them saying how. Its time is its newest
 * question's, where it stood in the list.
 */
function settledQuestions(
  row: InboxPush,
  asked: DeferredQuestion[],
  todos: Map<string, Todo>,
  sessions: Map<string, HarnessSession>,
  places: Map<string, string>,
  productOf: Map<string, { id: string; name: string }>,
  clients: Map<string, string>,
): (Pick<InboxItem, "kind" | "ref" | "title" | "product" | "client" | "from" | "subject" | "snippet" | "count" | "at" | "settled"> & { sessionId: string; paneTitle: string | null }) | null {
  const from = Date.parse(row.arrivedAt) - SETTLE_SLACK_MS;
  const to = Date.parse(row.goneAt!) + SETTLE_SLACK_MS;
  const inRecord = asked.filter((q) => Date.parse(settledAt(q)) >= from && Date.parse(settledAt(q)) <= to);
  const settled = inRecord.length > 0 ? inRecord : asked.filter((q) => Date.parse(settledAt(q)) <= to).slice(-1);
  if (settled.length === 0) return null;
  const last = settled.reduce((a, b) => (settledAt(b) >= settledAt(a) ? b : a));
  const newest = settled.reduce((a, b) => (b.createdAt >= a.createdAt ? b : a));
  const product = last.productId ? (productOf.get(last.productId) ?? null) : null;
  const client = clientOf(last, clients);
  if (!product && !client) return null;
  const at = product?.name ?? client?.name ?? "";
  const todo = last.todoId ? (todos.get(last.todoId) ?? null) : null;
  const session = sessions.get(last.sessionId) ?? null;
  return {
    kind: "question",
    ref: todo?.ref ?? session?.ref ?? null,
    title: questionAsked(newest),
    product,
    client,
    from: placedCommand(last) ? placedFrom(last.forwardedBy!, todo, session, at, places) : askerFrom(todo, session, at, places),
    subject: questionSubject(newest),
    snippet: plainSnippet(questionAsked(newest)),
    count: settled.length,
    at: newest.createdAt,
    settled: questionSettled(last, todo !== null),
    sessionId: last.sessionId,
    paneTitle: todo?.title ?? session?.title ?? null,
  };
}

/**
 * How a question was settled, as its row says it: answered by you, dropped
 * by an answer against its batch's recommendation (AFK-761), withdrawn by
 * its asker with its reason, or taken back by the platform when nobody was
 * waiting on it any more. A withdrawal from before reasons were kept, which
 * no `withdraw_questions` call accounts for, says only that.
 */
export function questionSettled(
  q: Pick<DeferredQuestion, "answeredAt" | "labels" | "typed" | "withdrawnAt" | "withdrawnReason"> & { answeredBy?: Actor | null },
  byDo: boolean,
): InboxSettled {
  if (q.answeredAt) {
    const then = ` (${pickText(q.labels ?? [], q.typed)})`;
    // Who answered (AFK-1040); a row from before people was the one person's.
    return q.answeredBy ? { how: "Answered", by: q.answeredBy, at: q.answeredAt, then } : { how: "Answered by you", at: q.answeredAt, then };
  }
  const reason = q.withdrawnReason?.trim() ?? "";
  return WITHDRAWN[withdrawal(reason)](q.withdrawnAt, reason, byDo);
}

type Withdrawal = "unsaid" | "dropped" | "todo_closed" | "ended" | "gone" | "asker";

/** How each kind of withdrawal reads as settled. */
const WITHDRAWN: Record<Withdrawal, (at: string | null, reason: string, byDo: boolean) => InboxSettled> = {
  unsaid: (at) => ({ how: "Withdrawn", at, then: "" }),
  dropped: (_at, reason) => ({ how: "Dropped", at: null, then: `: ${reason}` }),
  todo_closed: (at) => ({ how: "The todo closed", at, then: "" }),
  ended: (at) => ({ how: "Withdrawn when the session was ended", at, then: "" }),
  gone: (at) => ({ how: "Withdrawn", at, then: ": the session is gone" }),
  asker: (at, reason, byDo) => ({ how: `Withdrawn by the ${byDo ? "Do" : "asker"}`, at, then: `: ${reason}` }),
};

/** The platform's own reasons for taking a question back, word for word. */
const PLATFORM_REASONS = new Map<string, Withdrawal>([
  ["the user ended the session that asked it", "ended"],
  ["the session that asked it is gone", "gone"],
]);

/** Who took a question back, from its reason: the platform's own reasons are fixed, and any other is its asker's. */
function withdrawal(reason: string): Withdrawal {
  if (!reason) return "unsaid";
  if (reason.startsWith("it assumed ")) return "dropped";
  if (reason.includes("its todo closed")) return "todo_closed";
  return PLATFORM_REASONS.get(reason) ?? "asker";
}

/** Whether its asker withdrew a question with a reason of its own (AFK-13479): a batch it asks next may be that question reworded. */
export function askerWithdrew(q: Pick<DeferredQuestion, "answeredAt" | "withdrawnAt" | "withdrawnReason">): boolean {
  return !q.answeredAt && q.withdrawnAt !== null && withdrawal(q.withdrawnReason?.trim() ?? "") === "asker";
}

/** Stored questions (AFK-588), from the stored cards `readInbox` read once; History's row is an asker's record gone. */
export const questionReader: InboxReader = {
  open: (ctx) => questionItems(ctx.cards, ctx.named),
  settled: {
    key: "questions",
    row: async (row, _id, base, ctx) => {
      const asked = ctx.byAsker.get(row.key) ?? [];
      const item = settledQuestions(row, asked, ctx.todos, ctx.sessions, ctx.places, ctx.productOf, await clientsOf(asked));
      if (!item) return null;
      const { sessionId, paneTitle, ...rest } = item;
      return { ...base, ...rest, ...paneSession(sessionId, paneTitle, ctx.hrefs) };
    },
  },
};
