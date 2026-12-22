import { nudgeClock, type ClockSpec } from "./clock";
import { claimInboxPush, listInboxPushes, markInboxCleared, markInboxOpened, markInboxSeen, markInboxSeenBy, markInboxOpenedBy, inboxReadsOf, keepInboxSights, pruneInboxPushes, recordInboxArrival, recordInboxGone, keepInboxStayRow, openInboxStayRow, recordInboxReturn, replaceInboxItem, setInboxAppearance } from "./store/bound/inbox-pushes";
import { getSetting, setSetting } from "./store/bound/settings";
import { INBOX_BOARD_READER, INBOX_REPLACE_MS, INBOX_RETURN_MS, INBOX_SETTLED_MS, INBOX_STUCK_COOL_MS, beingSetUp, openInboxItems, stuckCause, type InboxItem, type InboxPayload, type InboxPush, type InboxRead, type InboxStayRow } from "./domain/activity";
import { fromLine } from "./inbox-format";
import { CLICK_OP_LABEL } from "./click-op";
import { toldWords } from "./domain/person-state";
import { personFor } from "./ref-sight";
import { NOT_SET_UP } from "./by-eye-words";
import { NEW_DECISION } from "./domain/amendments";
import { onNudge } from "./live";
import { closeInboxNotification, inboxWithheld, notifyInbox, type InboxWithheld } from "./push";
import { hereNow } from "./here-now";
import { onHub } from "./hub";
import { log } from "./log";
import { assignOfAddressed, itemReaches, placeOf, reachFactsOf } from "./inbox-address";
import { pruneInboxAssignments } from "./store/bound/inbox-assignments";
import { INBOX_KEEP_MS } from "./inbox-summary";
import { EVERYTHING, type Sight } from "./sight";

/**
 * New Inbox items push (AFK-686, part I4 of AFK-683's plan): the user's
 * words, 10 Oct, "I think new inbox items can interrupt".
 *
 * The Inbox (`inbox.ts`) is read fresh and stores nothing, so pushing is a
 * diff: each tick reads it and compares it with `inbox_pushes`, the store's
 * record of every item it has seen arrive. Four rules come out of that:
 *
 * - **A new item pushes once,** From as its title and "Subject: snippet" as
 *   its body (AFK-760), tagged by item, opening `/inbox` at it. A stored
 *   question's item is its asker's, and a new batch from that asker is a
 *   new appearance of it: it pushes again, and reads unread.
 * - **Items arriving within a minute of each other push as one.** The
 *   first new item opens a one-minute window, and the push goes when it
 *   closes, carrying everything that arrived in it: "3 new in your Inbox:
 *   …". So every push lands up to a minute after its item (AFK-675, 10 Oct:
 *   "a minute late beats a second buzz").
 * - **A seen item never pushes.** Seen means opened, listed on an Inbox
 *   that is on screen (`POST /api/inbox/seen`), or, for a session's own
 *   item, that session open on screen. Every item standing when the record
 *   first starts counts as seen, so an install pushes nothing old. Install
 *   itself is no item since AFK-760, so it never pushes. A sight counts
 *   for the stay and appearance it was of, never for a later one, on a
 *   hub for each person as on a Mac (AFK-2806).
 * - **The tick alone records an arrival** (AFK-2806). A sight is written
 *   as it happens, whether or not the tick has recorded its item yet, and
 *   the tick reads the sights once it records the arrival, so an item on
 *   screen first never pushes, in whichever order the two land.
 * - **Acting on an item closes its notification,** once every item the
 *   notification carried has left the Inbox: a close push to every device
 *   but Apple's (`closeInboxNotification`), and each open app closes its
 *   own (`InboxProvider`).
 *
 * - **A device check being set up waits on nobody** (AFK-11897): it stays
 *   listed and its stay stays open, but it never pushes. The UX manager's
 *   stamp, or a set-up that ends without one, is a new appearance of it, so
 *   it pushes once more and reads unread.
 *
 * A ready demo prepared ahead of its hour waits for the hour, as its push
 * always did. An item that leaves and is back within `RETURN_MS` is the
 * same item (a live session's status blinking), and one back after that is
 * new, as is a demo prepared again under the same key.
 */

/** How long a window gathers new items before its push goes. */
export const WINDOW_MS = 60_000;
/** An item back within this long of leaving is the one that left. */
export const RETURN_MS = INBOX_RETURN_MS;
/** How long a gone item's record is kept, after which it is forgotten; its stays are kept for good (AFK-790). */
const KEEP_GONE_MS = INBOX_SETTLED_MS;
/** Set once the record has started, so the first tick takes what stands as seen. */
const STARTED = "inbox_push.started";

/** What a tick needs beyond the store: the suite scripts it. */
export interface InboxPushWorld {
  /** The Inbox as it stands, which may be a few seconds settled (AFK-9105). */
  read: () => Promise<InboxPayload>;
  /** The Inbox read past any settle, before a push is sent (AFK-9105); absent, `read` is fresh. */
  readFresh?: () => Promise<InboxPayload>;
  /** Whether a browser has this session on screen. */
  watched: (sessionId: string) => boolean;
  /**
   * Who has this session on screen, by person (AFK-1040): on a hub, an item
   * of its is seen by them alone, and they aren't pushed it. Absent, the
   * browser on screen is the one person's.
   */
  watchers?: (sessionId: string) => string[];
  /**
   * Send a push to these people's devices (AFK-1040): its items'
   * addressees, each sent only the items that are theirs. Null people is
   * every device, as a world with nobody addressed has it.
   */
  notify: (push: { title: string; body: string; url: string; tag: string; keys: string[] }, people?: readonly string[] | null) => Promise<number>;
  /**
   * What one person can reach (AFK-2031): an item is pushed only to an
   * addressee it `itemReaches`, so nobody is pushed what their Inbox won't list.
   * Also what marks an item seen by an addressee with it on screen. Read
   * from one role world a tick; a Mac's one person sees everything.
   */
  sightOf: (personId: string) => Promise<Sight>;
  /** What one person has seen of the Inbox (AFK-1040); absent, nobody's own is kept. */
  readsOf?: (personId: string) => Promise<Map<string, InboxRead>>;
  close: (tag: string) => Promise<void>;
  /**
   * Keep an item that left never pushed (AFK-456), with why: seen first, or
   * gone before its window closed. On a hub, also each addressee a pushed
   * window left out (AFK-13420), named: `seen`, or `viewer` with its session on screen.
   */
  withheld?: (key: string, reason: InboxWithheld, personId?: string) => Promise<void>;
  /** History's rows for the items leaving Needs you (`settledRows`), written onto their stays (AFK-790). */
  settle?: (gone: InboxPush[]) => Promise<InboxItem[]>;
  /** The items a newly arrived one may stand in for, most likely first (`replacedKeys`, AFK-13479); absent, none. */
  replaced?: (item: InboxItem) => Promise<string[]>;
}

/** What a stay keeps of an item for History (AFK-790): its words, its session and how it settled, and none of its pane's payload. */
export function stayRow(item: InboxItem): string {
  const row: InboxStayRow = {
    kind: item.kind,
    ref: item.ref,
    title: item.title,
    product: item.product,
    // A client's own item, such as a client session's question (AFK-8606) or stuck row (AFK-2031): History cuts its row by the client, as the live Inbox does.
    ...(item.client ? { client: item.client } : {}),
    from: item.from,
    subject: item.subject,
    snippet: item.snippet,
    count: item.count,
    settled: item.settled,
    ...(item.session ? { session: item.session } : {}),
    // A held setting reaches its Guardrail approvers alone, wherever they hold a role, so History's cut reads them (AFK-2032, AFK-2031).
    ...(item.kind === "held" && item.to ? { toPeople: item.to.people } : {}),
    // A team's item lists at its places and reaches its client's products' readers (AFK-14296), so History keeps both.
    ...(item.team ? { places: item.team.places, under: item.team.under } : {}),
    // Who it reaches as a Guest (AFK-14304), whom no role lets read it, so History's cut reads them.
    ...(item.to?.guests?.length ? { guests: item.to.guests, ...(item.to.guestClient ? { guestClient: item.to.guestClient } : {}) } : {}),
  };
  return JSON.stringify(row);
}

/** Where an item opens: the Inbox, with it selected (as `InboxProvider`'s `inboxHref`). */
function inboxHref(key: string): string {
  return `/inbox?item=${encodeURIComponent(key)}`;
}

/**
 * What makes a later item under the same key a new one: a demo's
 * preparation, a proposal's newest version or reply, an asker's newest open question (AFK-760, Decided 15), and
 * an ask's raising again after it was sent back (AFK-864).
 */
function appearanceOf(item: InboxItem): string | null {
  if (item.demo) return item.demo.preparedAt;
  return APPEARANCE[item.kind]?.(item) ?? null;
}

/** Each kind's appearance, where a later item under the same key can be a new one (`appearanceOf`). */
const APPEARANCE: Partial<Record<InboxItem["kind"], (item: InboxItem) => string | null>> = {
  // A proposal redrawn, or answered in its pane, arrives anew (AFK-1951).
  proposal: (item) => item.at,
  // A team's item with a new request or a new stall line (AFK-14296): nothing else moves its time.
  team: (item) => item.at,
  // So does What to place next, prepared again after a Redirect (AFK-1952).
  place_next: (item) => item.at,
  // An ask raised again after it was sent back is a new arrival (AFK-864), and so is one afk put back to On it, telling whoever set it (AFK-14300).
  ask: (item) => latest(item.ask?.todo.askRaisedAt ?? null, item.ask?.person?.told?.at ?? null),
  // A stuck item's cause (AFK-3127): it leaves and comes back, and is new only for another.
  stuck: (item) => stuckCause(item) ?? null,
  question: (item) => item.at,
  // A device check set up, or not, after a press (AFK-11897): when it came back.
  by_eye: (item) => (item.byEye?.setUp && !beingSetUp(item) ? item.byEye.setUp.at : null),
};

/** The later of two times, either of which may be missing. */
function latest(a: string | null, b: string | null): string | null {
  return a && b ? (a > b ? a : b) : (a ?? b);
}

/**
 * When an item's current appearance began, where its appearance is a time
 * (AFK-2806): a sight from then or before is of an earlier appearance.
 */
function appearanceInstant(item: InboxItem): string | null {
  if (item.kind === "stuck") return null;
  const appearance = appearanceOf(item);
  return appearance !== null && !Number.isNaN(Date.parse(appearance)) ? appearance : null;
}

/** Whether a sight is of the item's current appearance, as far as its appearance tells (AFK-2806). */
function seenSince(item: InboxItem, seenAt: string | null | undefined): boolean {
  if (!seenAt) return false;
  const since = appearanceInstant(item);
  return since === null || Date.parse(seenAt) > Date.parse(since);
}

/**
 * Record an arrival, then the sights of it (AFK-2806): every sight from
 * `since` or before is of a stay or appearance before this one, and the
 * board's sight after it and the newest open count for this one.
 */
async function arrive(item: InboxItem, iso: string, since: string | null): Promise<void> {
  await recordInboxArrival(item.key, appearanceOf(item), arrivalOf(item, iso), null, stayRow(item));
  await keepInboxSights(item.key, since, INBOX_BOARD_READER);
}

/**
 * Whether an item standing under a recorded key is a new appearance of it.
 * An asker's only moves forward: answering its newest batch leaves its
 * older one the newest open, which is not new, and a record carried over
 * from the per-question keys (migration 112) has none yet and adopts it.
 */
function isNewAppearance(item: InboxItem, row: InboxPush): boolean {
  const appearance = appearanceOf(item);
  if (row.appearance === appearance) return false;
  // Its cause is read on its return (AFK-3127): a stuck item still listed is the same item, whatever it says now.
  if (item.kind === "stuck") return false;
  if (item.kind === "by_eye") return checkBack(appearance, row);
  if (item.kind !== "question") return true;
  return row.appearance !== null && appearance !== null && appearance > row.appearance;
}

/** A device check back from its set-up (AFK-11897); one stamped before its record began, which adopted no appearance, is no news. */
function checkBack(appearance: string | null, row: InboxPush): boolean {
  if (appearance === null) return false;
  return row.appearance !== null || appearance > row.arrivedAt;
}

/**
 * When an item is recorded as arriving: now, but for a stuck item, which
 * arrived when it got stuck (AFK-791), and is listed only a cool-down later.
 */
function arrivalOf(item: InboxItem, iso: string): string {
  return item.kind === "stuck" && item.at < iso ? item.at : iso;
}

/**
 * The earliest moment an arrived item may push: a demo prepared ahead of its
 * hour waits for it, and a stuck item for its cool-down, when it was listed.
 */
function pushableAt(item: InboxItem, row: InboxPush): number {
  const arrived = Date.parse(row.arrivedAt) + (item.kind === "stuck" ? INBOX_STUCK_COOL_MS : 0);
  const hour = item.demo?.dueAt ? Date.parse(item.demo.dueAt) : NaN;
  return Number.isNaN(hour) ? arrived : Math.max(arrived, hour);
}

/** The session whose being on screen means the user has this item. */
function sessionOf(item: InboxItem): string | null {
  return item.question?.sessionId ?? item.stuck?.sessionId ?? null;
}

const STUCK_VERB: Record<NonNullable<InboxItem["stuck"]>["why"], string> = {
  parked: "is parked with nothing to wake it",
  stalled: "has stalled",
  asking: "asks you",
  permission: "needs your permission",
  talking: "is talking with you",
  holding: "ended holding a loose end",
};

const MAX_BODY = 240;

function clip(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > MAX_BODY ? `${flat.slice(0, MAX_BODY - 1).trimEnd()}…` : flat;
}

function sentence(text: string): string {
  return /[.?!…]$/.test(text) ? text : `${text}.`;
}

/** One item's push, as its row reads (AFK-760): From as the title, then "Subject: snippet". */
export function itemPush(item: InboxItem): { title: string; body: string } {
  // A team's says what arrived (AFK-14296): "Payments platform: a new request".
  if (item.team) return { title: fromLine(item), body: clip(`${item.title}: ${item.team.news}`) };
  // A device check back from its set-up says how it came back (AFK-11897).
  const setUp = item.byEye?.setUp?.state;
  if (setUp === "ready") return { title: fromLine(item), body: clip(`Ready to check: ${item.subject}`) };
  if (setUp === "not_set_up") return { title: fromLine(item), body: NOT_SET_UP };
  // An Ask afk put back to On it says why (AFK-14300): "Submit the change form: On it · Ana Ruiz did their part".
  const told = item.ask?.person?.told;
  if (told && told.at === item.at) return { title: fromLine(item), body: clip(`${item.subject}: On it · ${toldWords(told.why)}`) };
  const snippet = item.snippet.replace(/\s+/g, " ").trim();
  const subject = pushSubject(item);
  return { title: fromLine(item), body: clip(snippet && snippet !== item.subject ? `${subject}: ${snippet}` : subject) };
}

/** A lone push's subject: a click op says so, as its row does (AFK-10219), and so does an amendment that names no earlier decision (AFK-13045). */
function pushSubject(item: InboxItem): string {
  if (item.kind === "ask" && item.ask?.todo.clickOp) return `${CLICK_OP_LABEL} · ${item.subject}`;
  if (item.kind === "amendment" && item.amendment?.newDecision) return `${NEW_DECISION} · ${item.subject}`;
  return item.subject;
}

/**
 * An amendment as a coalesced push names it: its subject names its document,
 * and a first draft or a rewrite says so (AFK-3547, AFK-6983): "Architecture,
 * first draft". A set reads its subject on the product (AFK-13045), led by
 * its count where its members share one document.
 */
function amendmentPhrase(item: InboxItem): string {
  const product = item.product?.name ?? "afk";
  const set = item.amendment?.set;
  if (set && set.length > 1) return `${new Set(set.map((m) => m.document)).size === 1 ? `${set.length} ` : ""}${item.subject} on ${product}`;
  return item.amendment?.creates || item.amendment?.rewrite ? `${product}'s ${item.subject}` : `${aOrAn(item.subject)} on ${product}`;
}

/** One item as a phrase in a coalesced push's list. */
export function itemPhrase(item: InboxItem): string {
  switch (item.kind) {
    case "question":
      if (item.count > 1) return `${item.count} questions from ${fromLine(item)}`;
      return `${item.question?.command ? "a command" : "a question"} from ${fromLine(item)}`;
    case "ask":
      return item.ask?.todo.clickOp ? `a click op: ${item.title} (${item.ref})` : `${item.title} (${item.ref})`;
    case "amendment":
      return `${amendmentPhrase(item)}${item.amendment?.newDecision ? " (a new decision)" : ""}`;
    case "stuck":
      return `${fromLine(item)} ${STUCK_VERB[item.stuck!.why]}`;
    case "demo":
      return `${item.product?.name ?? "afk"}'s kick-off`;
    case "by_eye":
      return checkPhrase(item);
    case "proposal":
      return `a proposal on ${item.product?.name ?? "afk"}: ${item.title}`;
    case "place_next":
      return `what to place next in ${item.product?.name ?? "afk"}'s Plan`;
    case "journey":
      return `a journey to accept on ${item.product?.name ?? "afk"}: ${item.title}`;
    case "still":
      return `a still on ${item.product?.name ?? "afk"}: ${item.title}`;
    case "let_through":
      return `a failure to let through on ${item.product?.name ?? "afk"}: ${item.title}`;
    case "alert":
      return item.title;
    case "limit":
    case "reset":
      return `${item.subject} (${item.snippet})`;
    case "guardrail":
      return `${item.ref ?? "a change"}'s held change on ${item.product?.name ?? "afk"}, which nothing can judge while its Security lead is off`;
    case "held":
      return `${item.held?.askedByName ?? "someone"} asking for ${item.title.charAt(0).toLowerCase()}${item.title.slice(1)}`;
    case "team":
      return `${item.title}: ${item.team?.news ?? item.subject}`;
    case "new_team":
      return `a new team to add at ${item.client?.name ?? "afk"}: ${item.title}`;
  }
}

/** How a gathered push says a device check came back from its set-up (AFK-11897): new, it says nothing. */
const CHECK_BACK: Record<NonNullable<NonNullable<InboxItem["byEye"]>["setUp"]>["state"], string> = { being_set_up: "", ready: " ready", not_set_up: " not set up" };

/** A device check in a gathered push (AFK-11897): "a device check ready on afk: Plan's long press". */
function checkPhrase(item: InboxItem): string {
  const back = CHECK_BACK[item.byEye?.setUp?.state ?? "being_set_up"];
  return `a device check${back} on ${item.product?.name ?? "afk"}: ${item.subject}`;
}

/** "an Ops policy amendment", "a Security standard amendment", "an Architecture change". */
function aOrAn(noun: string): string {
  return `${/^[AEIOU]/.test(noun) ? "an" : "a"} ${noun}`;
}

function list(phrases: string[]): string {
  if (phrases.length <= 1) return phrases.join("");
  return `${phrases.slice(0, -1).join(", ")}${phrases.length > 2 ? "," : ""} and ${phrases.at(-1)}`;
}

/** The push for one window's items: the item's own, or "N new in your Inbox: …". */
export function windowPush(items: InboxItem[]): { title: string; body: string; url: string; tag: string; keys: string[] } {
  const keys = items.map((i) => i.key);
  if (items.length === 1) return { ...itemPush(items[0]), url: inboxHref(items[0].key), tag: `inbox:${items[0].key}`, keys };
  return {
    title: `${items.length} new in your Inbox`,
    body: clip(sentence(list(items.map(itemPhrase)))),
    url: "/inbox",
    tag: `inbox:batch:${items[0].key}`,
    keys,
  };
}

/**
 * One addressee's push for their share of a window (AFK-13836): a batch
 * whose items all sit in one tab other than Yours, as `placeOf` places them
 * (AFK-13843), opens that tab; one item opens at itself, whichever tab holds it.
 */
export function pushFor(items: InboxItem[], personId: string): { title: string; body: string; url: string; tag: string; keys: string[] } {
  const push = windowPush(items);
  if (items.length < 2) return push;
  const places = new Set(items.map((i) => placeOf(i, personId)?.place ?? "yours"));
  const [place] = places;
  return places.size === 1 && place !== "yours" ? { ...push, url: `/inbox?tab=${place}` } : push;
}

/**
 * A settled item's row with the Guests its stay last kept (AFK-14304): what
 * settles it reads no address, so History still lists it to the Guest it
 * reached.
 */
export function withKeptGuests(row: string, kept: string | undefined): string {
  const was = kept ? (JSON.parse(kept) as { guests?: string[]; guestClient?: string }) : {};
  if (!was.guests?.length) return row;
  const settled = JSON.parse(row) as { guests?: string[] };
  return settled.guests?.length ? row : JSON.stringify({ ...settled, guests: was.guests, ...(was.guestClient ? { guestClient: was.guestClient } : {}) });
}

/**
 * The row a settled item's stay closes with, keeping the Guests its stay
 * last kept (AFK-14304): as this server kept it, or as the store holds it
 * where this server kept none, as after a restart.
 */
async function goneRow(item: InboxItem): Promise<string> {
  return withKeptGuests(stayRow(item), keptRows.get(item.key) ?? (await openInboxStayRow(item.key)) ?? undefined);
}

/** The stay row each stuck item, and each that reaches a Guest, last wrote, so an unchanged one costs no write. */
const keptRows = new Map<string, string>();

async function keepStayRow(item: InboxItem): Promise<void> {
  const row = stayRow(item);
  if (keptRows.get(item.key) === row) return;
  await keepInboxStayRow(item.key, row);
  keptRows.set(item.key, row);
}

/** The open items a tick pushes and marks seen, and every open one, by key, a device check being set up among them (AFK-11897). */
function itemsOf(inbox: InboxPayload): { items: InboxItem[]; present: Map<string, InboxItem> } {
  const open = openInboxItems(inbox);
  return { items: open.filter((i) => !beingSetUp(i)), present: new Map(open.map((i) => [i.key, i])) };
}

/**
 * One tick. Records arrivals, returns and departures; marks seen what a
 * browser has on screen; sends the window's push once it has closed; closes
 * the notifications whose items have all left. Answers when the next tick is
 * owed (a window closing, a demo's hour), or null when nothing is pending.
 */
export async function inboxPushTick(world: InboxPushWorld, now: Date = new Date()): Promise<number | null> {
  const iso = now.toISOString();
  const inbox = await settleAssignments(await world.read(), now);
  // Settled rows are listed for a day, and are not in the Inbox (AFK-760).
  // A device check being set up is still there, its stay open, but nothing pushes it or marks it seen (AFK-11897).
  const { items, present } = itemsOf(inbox);

  // The first tick a board ever has takes what already stands as seen.
  if (!(await getSetting(STARTED))) {
    for (const item of items) await recordInboxArrival(item.key, appearanceOf(item), arrivalOf(item, iso), iso, stayRow(item));
    await setSetting(STARTED, iso);
    return null;
  }

  let rows = new Map((await listInboxPushes()).map((r) => [r.key, r]));
  for (const item of items) {
    const row = rows.get(item.key);
    const appearance = appearanceOf(item);
    if (!row || isNewAppearance(item, row)) {
      // A new appearance without a time of its own counts only sights from now on.
      await arriveAnew(world, item, { rows, present, now }, appearanceInstant(item) ?? (row ? iso : null));
      continue;
    }
    // A carried-over record adopts its appearance; an older one is not news.
    if (item.kind === "question" && row.appearance === null) await setInboxAppearance(item.key, appearance);
    // A stuck item's record keeps the cause it shows now, which its return is read against (AFK-3127).
    if (item.kind === "stuck" && row.appearance !== appearance) await setInboxAppearance(item.key, appearance);
    if (row.goneAt) {
      // Back for the cause it left with, it is the stay it left (AFK-3127): no new arrival, and no second push.
      const sameCause = item.kind === "stuck" && appearance !== null && row.appearance === appearance;
      if (now.getTime() - Date.parse(row.goneAt) >= RETURN_MS && !sameCause) {
        await arrive(item, iso, appearanceInstant(item) ?? row.goneAt);
        continue;
      }
      await recordInboxReturn(item.key);
      // The stay it left: a sight while it was away counts for it.
      await keepInboxSights(item.key, null, INBOX_BOARD_READER);
    }
    // A stuck item's stay keeps the words it shows now, so History can say
    // them once it has cleared (AFK-861), a stay put back included. Talking
    // with you is the Inbox's own conversation, not why it was stuck.
    if (item.kind === "stuck" && item.stuck?.why !== "talking") await keepStayRow(item);
    // One that reaches a Guest keeps who, as it is assigned or a team's people change, for History's cut (AFK-14304).
    else if (item.to?.guests?.length) await keepStayRow(item);
  }
  // What left Needs you: each stay closes with the row History keeps (AFK-790).
  const leaving = [...rows.values()].filter((row) => !row.goneAt && !present.has(row.key));
  if (leaving.length > 0) {
    const settled = new Map((await settleSafely(world, leaving.map((row) => ({ ...row, goneAt: iso })))).map((i) => [i.key, i]));
    for (const row of leaving) {
      const item = settled.get(row.key);
      await recordInboxGone(row.key, iso, item ? await goneRow(item) : null);
      keptRows.delete(row.key);
      if (!row.pushedAt) await world.withheld?.(row.key, row.seenAt ? "seen" : "gone");
    }
  }
  const watched = items.filter((i) => {
    const session = sessionOf(i);
    return session !== null && world.watched(session);
  });
  if (world.watchers && onHub()) {
    // Seen by the addressees who have it on screen, and nobody else
    // (AFK-1040), as `itemReaches` reads them (AFK-2031): one person
    // reading it doesn't silence it for the others.
    for (const item of watched) {
      const by: string[] = [];
      for (const id of world.watchers(sessionOf(item)!)) if (itemReaches(reachFactsOf(item), id, await world.sightOf(id))) by.push(id);
      if (by.length > 0) await markInboxSeenBy(by, [item.key], iso);
    }
  } else {
    const unseen = watched.filter((i) => !rows.get(i.key)?.seenAt);
    if (unseen.length > 0) await markInboxSeen(unseen.map((i) => i.key), iso);
  }
  rows = new Map((await listInboxPushes()).map((r) => [r.key, r]));

  // Close each notification whose items have all left.
  const byTag = new Map<string, InboxPush[]>();
  for (const row of rows.values()) {
    if (!row.tag || row.clearedAt) continue;
    byTag.set(row.tag, [...(byTag.get(row.tag) ?? []), row]);
  }
  for (const [tag, carried] of byTag) {
    if (carried.every((r) => r.goneAt) && await markInboxCleared(tag, iso)) await world.close(tag);
  }

  // The window: what has arrived unpushed and unseen, and may push now.
  let next: number | null = null;
  const pending: { item: InboxItem; at: number }[] = [];
  for (const item of items) {
    const row = rows.get(item.key);
    if (!row || row.pushedAt || row.seenAt || row.goneAt) continue;
    const at = pushableAt(item, row);
    if (at > now.getTime()) next = Math.min(next ?? at, at);
    else pending.push({ item, at });
  }
  if (pending.length > 0) {
    pending.sort((a, b) => a.at - b.at);
    const closes = pending[0].at + WINDOW_MS;
    if (closes <= now.getTime()) {
      // A push is a decision on the read (AFK-9105): read past the settle, so it never names an item that left inside it.
      const sending = await stillOpen(world, pending.map((p) => p.item));
      const push = windowPush(sending);
      const claimed = sending.length > 0 ? await claimInboxPush(push.keys, push.tag, iso) : [];
      if (claimed.length > 0) await notifyAddressees(world, sending.filter((i) => claimed.includes(i.key)));
    } else {
      next = Math.min(next ?? closes, closes);
    }
  }

  const forget = now.getTime() - KEEP_GONE_MS;
  if ([...rows.values()].some((r) => r.goneAt && Date.parse(r.goneAt) < forget)) {
    await pruneInboxPushes(new Date(forget).toISOString());
  }
  return next === null ? null : Math.max(0, next - now.getTime());
}

/** What a tick has read so far: the records by key, which an item standing in another takes from, and what the Inbox lists. */
interface TickRead {
  rows: Map<string, InboxPush>;
  present: Map<string, InboxItem>;
  now: Date;
}

/** Record an item's arrival, unless it is a redraft or a question asked again, which stands in the item it replaces (AFK-13479). */
async function arriveAnew(world: InboxPushWorld, item: InboxItem, read: TickRead, since: string | null): Promise<void> {
  if (await standsIn(world, item, read)) return;
  await arrive(item, read.now.toISOString(), since);
}

/**
 * Stand a new item in the one it replaces (AFK-13479), where the world names
 * one `replaceable` takes: that item's push, sight, open and stay become this
 * one's, so it neither pushes again nor adds a stay, and its record leaves
 * the tick's read. Whether it stood in one.
 */
async function standsIn(world: InboxPushWorld, item: InboxItem, read: TickRead): Promise<boolean> {
  if (!world.replaced) return false;
  const since = Math.min(Date.parse(item.at), read.now.getTime()) - INBOX_REPLACE_MS;
  for (const key of await world.replaced(item)) {
    if (!replaceable(key, item, read, since)) continue;
    if (!(await replaceInboxItem(key, item.key, appearanceOf(item), stayRow(item)))) continue;
    await keepInboxSights(item.key, null, INBOX_BOARD_READER);
    read.rows.delete(key);
    return true;
  }
  return false;
}

/** An item a new one may take over: recorded, no longer listed under a key of its own, and standing or gone since `since`. */
function replaceable(key: string, item: InboxItem, read: TickRead, since: number): boolean {
  const earlier = read.rows.get(key);
  if (!earlier) return false;
  if (key !== item.key && read.present.has(key)) return false;
  return !earlier.goneAt || Date.parse(earlier.goneAt) >= since;
}

/**
 * The window's items still open in a read past the settle (AFK-9105), each
 * as that read has it; all of them as they are where the world's read is
 * fresh already. One that left waits for the next tick to record it gone.
 */
async function stillOpen(world: InboxPushWorld, items: InboxItem[]): Promise<InboxItem[]> {
  if (!world.readFresh) return items;
  const open = new Map(openInboxItems(await world.readFresh()).filter((i) => !beingSetUp(i)).map((i) => [i.key, i]));
  return items.flatMap((i) => (open.has(i.key) ? [open.get(i.key)!] : []));
}

/**
 * Send a window's claimed items to their addressees (AFK-1040): each person
 * one push carrying only the items that reach them (`itemReaches`, AFK-2031),
 * and none of what they have seen or have on screen. A sight from before an
 * item's current appearance is not one of it (AFK-2806). Items addressed to nobody go to every device, as
 * before there were people. On a hub, each addressee an item reaches and
 * leaves out is kept withheld, naming them (AFK-13420): the window's claim
 * already set its pushed, so its leaving keeps nothing.
 */
async function notifyAddressees(world: InboxPushWorld, items: InboxItem[]): Promise<void> {
  const people = [...new Set(items.flatMap((i) => i.to?.people ?? []))];
  const unaddressed = items.filter((i) => !i.to);
  if (unaddressed.length > 0) await world.notify(windowPush(unaddressed), null);
  const hub = onHub();
  for (const id of people) {
    const { mine, left } = await sortFor(world, items, id);
    if (hub) for (const [key, reason] of left) await world.withheld?.(key, reason, id);
    if (mine.length > 0) await world.notify(pushFor(mine, id), [id]);
  }
}

/** One addressee's share of a window: the items pushed to them, and those that reach them but leave them out, with why. */
async function sortFor(world: InboxPushWorld, items: InboxItem[], id: string): Promise<{ mine: InboxItem[]; left: [string, "seen" | "viewer"][] }> {
  const reads = (await world.readsOf?.(id)) ?? new Map<string, InboxRead>();
  const sight = await world.sightOf(id);
  const mine: InboxItem[] = [];
  const left: [string, "seen" | "viewer"][] = [];
  for (const i of items) {
    if (!itemReaches(reachFactsOf(i), id, sight)) continue;
    const why = leftOut(world, i, id, reads);
    if (why) left.push([i.key, why]);
    else mine.push(askSeen(i, sight));
  }
  return { mine, left };
}

/** An item with its Ask's person's word as the addressee may see it (`personFor`), so a push names no request they can't open (AFK-14300). */
function askSeen(item: InboxItem, sight: Sight): InboxItem {
  const person = item.ask?.person;
  const seen = person && personFor(person, sight);
  return seen === person ? item : { ...item, ask: { ...item.ask!, person: seen } };
}

/** Why an addressee is left out of an item's push: they have seen it, or have its session on screen; null where they are pushed it. */
function leftOut(world: InboxPushWorld, item: InboxItem, id: string, reads: Map<string, InboxRead>): "seen" | "viewer" | null {
  if (seenSince(item, reads.get(item.key)?.seenAt)) return "seen";
  const session = sessionOf(item);
  return session && world.watchers?.(session).includes(id) ? "viewer" : null;
}

/** History's rows for what is leaving; none where they cannot be read, so the stays keep the rows they arrived with. */
async function settleSafely(world: InboxPushWorld, gone: InboxPush[]): Promise<InboxItem[]> {
  try {
    return (await world.settle?.(gone)) ?? [];
  } catch (e) {
    log.error("inbox-push", "the Inbox could not say how its items settled", e);
    return [];
  }
}

/** Whose sight a request records: the person's, and the board's where one person's sight isn't theirs alone. */
function readersOf(personId: string | null): string[] {
  const board = !personId || !onHub();
  return [...(personId ? [personId] : []), ...(board ? [INBOX_BOARD_READER] : [])];
}

/**
 * The user has these on screen (`POST /api/inbox/seen`): none of them
 * pushes from now on. Only the sight is recorded, never an arrival
 * (AFK-2806): an item the page shows before the push tick has recorded it
 * arrives seen, since the tick reads the sights as it records it. So this
 * reads no Inbox, and costs the same few statements for any number of keys.
 */
export async function markSeen(
  keys: string[],
  now: Date = new Date(),
  /** Who has them on screen (AFK-1040): on a hub, seen by them alone. */
  personId: string | null = null,
): Promise<void> {
  const iso = now.toISOString();
  const readers = readersOf(personId);
  await markInboxSeenBy(readers, keys, iso);
  // On a hub, one person's sight is theirs alone, so it never stops another's push.
  if (readers.includes(INBOX_BOARD_READER)) await markInboxSeen(keys, iso);
}

/**
 * The user opened this item (AFK-760): its row reads until a new appearance
 * of it arrives, and it is seen, so it does not push. An item the push tick
 * has not yet recorded takes the open once it records it, as `markSeen`'s
 * sight does (AFK-2806).
 */
export async function markOpened(key: string, now: Date = new Date(), personId: string | null = null): Promise<void> {
  const iso = now.toISOString();
  const readers = readersOf(personId);
  for (const reader of readers) await markInboxOpenedBy(reader, key, iso);
  await markInboxOpened(key, iso, readers.includes(INBOX_BOARD_READER));
}

/* ---------------------------------------------------------------------------
 * The clock: a tick a few seconds after the store says something changed,
 * one when a window closes, and one every half-minute for what changes
 * outside the store (a release becoming available, a session's status).
 * ------------------------------------------------------------------------- */

/**
 * An approval's or an ask's assignment settles with its item (AFK-13841):
 * once the item has left, its row goes. One younger than the Inbox's settle
 * stays, since a settled read may not hold the item it names yet. The
 * Inbox it read, handed on.
 */
async function settleAssignments(inbox: InboxPayload, now: Date): Promise<InboxPayload> {
  const open = inbox.items.flatMap((i) => (i.settled ? [] : (assignOfAddressed(i)?.key ?? [])));
  await pruneInboxAssignments(open, new Date(now.getTime() - ASSIGN_SETTLE_MS).toISOString());
  return inbox;
}

/** Ticks on a nudge wait this long, so a burst of writes costs one read of the Inbox. */
const NUDGE_DELAY_MS = 3_000;
export const INBOX_PUSH_SWEEP_MS = 30_000;

/**
 * How old an assignment must be before a tick that doesn't list its item
 * drops it: older than the oldest read a tick can be handed, since a shared
 * read of the Inbox stands at most INBOX_KEEP_MS, with one sweep's interval
 * more for a read still under way when the assignment was written. 40 s.
 */
const ASSIGN_SETTLE_MS = INBOX_KEEP_MS + INBOX_PUSH_SWEEP_MS;

async function managerWorld(): Promise<InboxPushWorld> {
  const [{ sharedInbox, settledRows }, { livePresence }, { keptRoleWorld, sightIn }, { replacedKeys }] = await Promise.all([
    import("./inbox"),
    import("./live-presence"),
    import("./roles"),
    import("./inbox-replaces"),
  ]);
  // One role world a tick (AFK-2031), read only where somebody is to be pushed or marked seen.
  let roles: ReturnType<typeof keptRoleWorld> | undefined;
  return {
    // The read every tab's refetch of the same change shares (AFK-723).
    read: sharedInbox,
    readFresh: () => sharedInbox({ fresh: true }),
    watched: (id) => livePresence.isWatched(id),
    watchers: (id) => hereNow(id).map((p) => p.id),
    notify: notifyInbox,
    readsOf: inboxReadsOf,
    sightOf: async (id) => (onHub() ? sightIn(await (roles ??= keptRoleWorld()), id) : EVERYTHING),
    close: closeInboxNotification,
    withheld: inboxWithheld,
    settle: settledRows,
    replaced: replacedKeys,
  };
}

const listening = globalThis as unknown as { __afkInboxPushListening?: boolean };

/**
 * The Inbox's pushes: a tick on every nudge, a few seconds after it so a
 * burst of writes costs one read; one when a window closes, which the tick
 * itself asks for; and one every half-minute. A nudge mid-tick runs once more
 * after it.
 */
export const inboxPushClock: ClockSpec = {
  name: "Inbox push",
  everyMs: INBOX_PUSH_SWEEP_MS,
  first: NUDGE_DELAY_MS,
  coalesce: NUDGE_DELAY_MS,
  onStart: () => {
    if (listening.__afkInboxPushListening) return;
    listening.__afkInboxPushListening = true;
    onNudge(() => nudgeClock("Inbox push", NUDGE_DELAY_MS));
  },
  tick: async () => {
    const next = await inboxPushTick(await managerWorld());
    return next === null ? undefined : { againInMs: next + 250 };
  },
};
