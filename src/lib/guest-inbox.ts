import type { InboxItem, LeanInboxItem } from "./domain/activity";
import { redactValue, type Rules } from "./redaction";
import { ownStatePart, type PersonState } from "./domain/person-state";

/**
 * An Inbox item as a Guest it reaches reads it (AFK-14304, the Security
 * standard's *Scopes*). A question that names them shows only its words and
 * options, afk's current redaction rules run over them, and never the
 * session, transcript, todo or product behind it. An Ask assigned to them
 * shows itself, its product and who assigned it, and nothing of who filed it
 * or what waits on it, which its pane reads from `GET /api/todos/<id>/guest`.
 * A team's item goes as it is, already cut by its brief.
 */

/** How a question's From reads to a Guest, who reads nothing of its asker. */
export const GUEST_QUESTION_FROM = "A question for you";

/** Why it is theirs, to a Guest: it names them, and nothing of whose work asks. */
export const GUEST_QUESTION_WHY = "Waiting on you · it asks you";

/** Whether the item reached this reader as a Guest, rather than through a role. */
export function reachesAsGuest(item: Pick<InboxItem, "to">, personId: string | null): boolean {
  return !!personId && !!item.to?.guests?.includes(personId);
}

/** The Inbox item fields a Guest's Ask keeps as they are: its own words, product, times and place. */
const ASK_KEEPS = ["key", "kind", "ref", "title", "product", "client", "subject", "snippet", "count", "at", "due", "unread", "tab", "place", "onlyReads", "why"] as const;

/** An item's address as a Guest reads it: who it reaches, and nothing of whose work it is. */
function guestTo(to: InboxItem["to"]): InboxItem["to"] {
  return to ? { ...to, owner: null, who: [], seenBy: undefined, blockedOn: undefined } : to;
}

/**
 * An Ask cut for a Guest it reaches (AFK-14304): built from the fields it may
 * read rather than stripped of the rest, so nothing an item gains later
 * reaches them. Its From names its product alone, never the session or todo
 * that filed it; what waits on it, its stuck line and its todo's row stay on
 * the server; a lean row keeps its raised and ticked marks.
 */
function guestAskCut<T extends GuestCuttable>(item: T, personId: string | null): T {
  const kept: Record<string, unknown> = {};
  for (const k of ASK_KEEPS) if (k in item) kept[k] = (item as Record<string, unknown>)[k];
  const ask = leanAsk(item.ask);
  return {
    ...kept,
    from: { lead: item.product?.name ?? "", trail: null },
    unblocks: [],
    behind: 0,
    settled: guestSettled(item.settled),
    ...(item.to ? { to: guestTo(item.to) } : {}),
    ...(ask ? { ask: { ...ask, ...ownStatePart(personOf(item.ask), personId) } } : {}),
  } as unknown as T;
}

/** A lean row's raised and ticked marks, which a Guest's row wears; nothing of a whole item's todo row. Where they stand on it is cut apart (`ownStatePart`). */
function leanAsk(ask: GuestCuttable["ask"]): LeanInboxItem["ask"] | null {
  if (!ask || "todo" in ask) return null;
  const { raisedAt, clickOp, ticked } = ask as NonNullable<LeanInboxItem["ask"]>;
  return { raisedAt, ...(clickOp ? { clickOp } : {}), ...(ticked ? { ticked } : {}) };
}

/** Where its person stands, as a lean row carries it (AFK-14300); none on a whole item's todo row. */
function personOf(ask: GuestCuttable["ask"]): PersonState | undefined {
  return ask && "person" in ask ? ask.person : undefined;
}

/** How it settled, to a Guest: how, when and by whom, and nothing of what it led to next. */
function guestSettled(settled: InboxItem["settled"]): InboxItem["settled"] {
  return settled ? { how: settled.how, at: settled.at, then: "", ...(settled.by ? { by: settled.by } : {}) } : null;
}

/** What guestCut reads of an item, lean or whole. */
type GuestCuttable = Pick<InboxItem, "kind" | "title" | "subject" | "snippet" | "product" | "settled"> & { question?: InboxItem["question"]; to?: InboxItem["to"]; ask?: InboxItem["ask"] | { raisedAt: string | null } };

/** An item cut for a Guest it reaches: a question to its words and options alone, redacted; an Ask to itself; a team's item as it is. */
export function guestCut<T extends GuestCuttable>(item: T, rules: Rules, personId: string | null = null): T {
  if (item.kind === "ask") return guestAskCut(item, personId);
  if (item.kind !== "question") return item;
  const q = item.question;
  const words = redactValue({ title: item.title, subject: item.subject, snippet: item.snippet, question: q?.question ?? "", header: q?.header ?? null, options: q?.options ?? [] }, rules).value;
  return {
    ...item,
    ref: null,
    product: null,
    title: words.title,
    subject: words.subject,
    snippet: words.snippet,
    from: { lead: GUEST_QUESTION_FROM, trail: null },
    // Nor whose work it is: its address keeps only who it reaches.
    ...(item.to ? { to: guestTo(item.to) } : {}),
    // Its place's why names the work's owner and ref, worded before this cut.
    ...("why" in item && item.why ? { why: GUEST_QUESTION_WHY } : {}),
    unblocks: [],
    behind: 0,
    session: undefined,
    ...(q
      ? {
          question: {
            id: q.id,
            question: words.question,
            header: words.header,
            multiSelect: q.multiSelect,
            options: words.options.map((o) => ({ label: o.label, ...(o.description ? { description: o.description } : {}) })),
            forwardedBy: null,
            why: null,
            canvasUrl: null,
            design: null,
            hasImage: false,
            hand: null,
            toPerson: q.toPerson ?? null,
            sessionId: "",
            sessionHref: null,
            todoId: null,
          },
        }
      : {}),
  };
}
