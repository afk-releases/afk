import { asksSuperseded } from "./store/bound/teams";
import { resetReader } from "./inbox/resets";
import { settledDeferredQuestionsSince } from "./store/bound/deferred-questions";
import { listUnreadNotices } from "./store/bound/amendments";
import { listInboxPushes } from "./store/bound/inbox-pushes";
import { needsForTodos, dependentsClosure } from "./store/bound/needs";
import { listProducts, todoClosers, todosByIds } from "./store/bound/products";
import { listLimitedSessions, sessionsByIds } from "./store/bound/sessions";
import { droppedUnseen, storedCards } from "./deferred-questions";
import { askerKey } from "./store/inbox-cutover";
import { isIced } from "./icebox";
import { remember } from "./read-memo";
import { changeCount } from "./live";
import { liveSessions } from "./live-sessions";
import { livePresence } from "./live-presence";
import { addressed, addressOf, assignOfAddressed, withAssignment, withGuests } from "./inbox-address";
import { withBlock } from "./inbox-block";
import { listInboxAssignments } from "./store/bound/inbox-assignments";
import { isUnread } from "./inbox-unread";
import { gateStates } from "./approvals";
import { heldItems } from "./held-settings";
import { guardrailItems } from "./guardrails/hold";
import { deliveryVerdictItems } from "./delivery/verdict-holds";
import { keptRoleWorld, type RoleWorld } from "./roles";
import { keptUntilWritten } from "./gate-kept";
import { listPeople } from "./store/bound/people";
import { hrefsForSessions } from "./session-where";
import { needNamer } from "./todo-maps";
import { INBOX_RETURN_MS, INBOX_STUCK_COOL_MS, stuckCause, countedInboxItems } from "./domain/activity";
import { INBOX_KINDS } from "./domain/delivery-chains";
import type { InboxItem, InboxPayload, InboxPush } from "./domain/activity";
import type { DeferredQuestion } from "./domain/cards";
import type { InboxKind, ApproverGroup } from "./domain/delivery-chains";
import type { RoleScope } from "./domain/jobs";
import type { HarnessSession } from "./domain/sessions";
import type { ListedTodo, TodoNeed } from "./domain/todos";
import { INBOX_KEEP_MS, INBOX_SETTLE_MS, keepSummary } from "./inbox-summary";
import { personPressCount } from "./request-note";
export { chromeInbox, forgetInboxSummary, freshenInboxSummary, INBOX_KEEP_MS, INBOX_SETTLE_MS, itemSessions, summaryOf, type InboxSummary } from "./inbox-summary";
import { fresh, placesOf, newestDo, unblocksOf, type OpenContext, type SettledContext, type InboxReader } from "./inbox/shared";
import { askReader, askFroms, closerNamesOf } from "./inbox/asks";
import { questionReader, SETTLE_SLACK_MS } from "./inbox/questions";
import { amendmentReader } from "./inbox/amendments";
import { stuckReader, stuckRunsOf } from "./inbox/stuck";
import { stuckClearings } from "./inbox/stuck-history";
import { demoReader } from "./inbox/demos";
import { byEyeReader, journeyReader, letThroughReader, stillReader } from "./inbox/looks";
import { proposalReader, placeNextReader } from "./inbox/proposals";
import { alertReader, limitReader } from "./inbox/alerts";
import { teamReader } from "./inbox/teams";
import { newTeamReader } from "./inbox/new-teams";

/**
 * The Inbox (AFK-685, part I3 of AFK-683's plan): everything that needs the
 * user, across every live product, read fresh on every poll. Each kind is
 * read from where it already lives:
 *
 * - **asks**, the open `hold = 'ask'` todos, iced and scheduled ones aside;
 * - **stored questions** (AFK-588), `storedCards()`: open and carded, one
 *   item per asker (AFK-760) — a Do's are its todo's, whichever of its
 *   sessions stored them;
 * - **Ops policy amendments**, pending on an open trust todo;
 * - **stuck sessions**: a Do on Activity parked with nothing to wake it
 *   (`columnFor`'s fourth rule), or live and stalled, asking you in words,
 *   or holding a permission card in a turn you did not start; and any other
 *   live session waiting on you in a turn you did not start (a role or an
 *   exploration woken by the platform);
 * - **a ready demo** (`demoCue`), in its place in time like any other;
 * - **platform alerts** (AFK-792): OpenBao sealed or unreachable for over
 *   a minute (AFK-768), from the reading `openbao-watch.ts`'s sweep keeps,
 *   so no read shells out; and a
 *   CRITICAL vulnerability the security lead left untriaged for four hours
 *   (AFK-992, `vuln-alerts.ts`).
 *
 * A Needs you card on Activity that waits on an ask, a stored card or a
 * trust hold is not stuck: its item is that ask, card or amendment.
 *
 * Every item is dated by when it arrived (AFK-791): a stored kind by its
 * source, and a stuck one by when it got stuck. A stuck item is listed only
 * once it has stayed stuck for `INBOX_STUCK_COOL_MS` (`stuckArrival`),
 * since most that look stuck are not: a turn's end reads as asking you
 * until its rest verdict lands.
 *
 * Since AFK-760 (M1 of AFK-759's plan) it is one list, newest first, and it
 * reads the record of each item's push (`inbox_pushes`) beside it: a row is
 * unread until its item is opened. Install is not an item: Settings and the
 * version pill show a release waiting.
 *
 * Since AFK-790 (M6) this is *Needs you*, and only what needs you now: an
 * item leaves when it stops needing you, whoever settled it, and *History*
 * keeps each stay it made (`settledRows`, written once as it leaves, read
 * a page at a time off `inbox_stays`). A session you opened from the Inbox
 * is a conversation you are having there (`heldKeys`): it stays listed while
 * it waits on you, whoever started the turn, and while you have it on
 * screen, until that stay ends.
 */
export async function readInbox(now: Date = new Date()): Promise<InboxPayload> {
  // What every kind reads first, together (AFK-3914): none needs another's
  // answer, and on a busy hub each await in series meets the pool's queue
  // again. The stored cards are read once for the whole read (AFK-721): the
  // question items are drawn from them, and every session summary counts
  // them. The sessions waiting on a usage window (AFK-1230) are never stuck
  // while it holds, and counted on their account's line instead.
  const [products, cards, pushes, limitedNow, unreadNotices] = await Promise.all([
    listProducts("active"),
    storedCards(),
    listInboxPushes(),
    listLimitedSessions(),
    listUnreadNotices(),
  ]);
  const names = new Map(products.map((p) => [p.id, p.name]));
  const named = (id: string) => ({ id, name: names.get(id) ?? "" });
  const live = new Map(liveSessions.listLive().map((s) => [s.id, s]));
  const asks = new Map<string, number>();
  for (const q of cards) asks.set(q.sessionId, (asks.get(q.sessionId) ?? 0) + 1);
  const held = heldKeys(pushes);
  const watched = (id: string) => livePresence.isWatched(id);
  const limited = limitedNow.filter((s) => Date.parse(s.limitedUntil) > now.getTime());
  const waitsOnWindow = (id: string) => limited.some((s) => s.id === id);
  const ctx: OpenContext = { now, products, names, named, live, cards, asks, held, watched, limited, waitsOnWindow };
  // Every kind at once, through the one record (AFK-3756).
  const kinds = await Promise.all(INBOX_KINDS.map((kind) => INBOX_READERS[kind].open(ctx)));
  const record = new Map(pushes.map((r) => [r.key, r]));
  const read = kinds.flat();
  const seen = sightParked(read, now);
  const open: InboxItem[] = read
    .filter((item) => item.product === null || names.has(item.product.id))
    .flatMap((item) => {
      if (item.kind !== "stuck") return [item];
      const at = stuckArrival(item.at, record.get(item.key), now, { seenAt: seen.get(item.key), cause: stuckCause(item) });
      return at ? [{ ...item, at }] : [];
    });
  // Each fills fields of its own on the items, so the two run together.
  await Promise.all([fillUnblocks(open), addressItems(open)]);
  for (const item of open) item.unread = isUnread(item, record.get(item.key));
  // Notices nobody has opened (AFK-7227): History's "N new", never an item, so nothing counts or pushes them.
  const notices = unreadNotices.filter((n) => names.has(n.productId)).map((n) => ({ key: `notice:${n.id}`, productId: n.productId }));
  return { items: open.sort(newestFirst), ...(notices.length > 0 ? { notices } : {}) };
}

/**
 * Every Inbox kind's readers (AFK-3756), one entry a kind, so the compiler
 * asks a new kind for both (rule 2.9): what needs you now, and its row in
 * History as it leaves, or null where its stay keeps the row it arrived
 * with. Each kind's module holds its own; a held setting's and a guardrail
 * hold's live beside what they hold.
 */
export const INBOX_READERS: Record<InboxKind, InboxReader> = {
  ask: askReader,
  question: questionReader,
  amendment: amendmentReader,
  stuck: stuckReader,
  demo: demoReader,
  by_eye: byEyeReader,
  alert: alertReader,
  held: { open: () => heldItems(), settled: null },
  // A delivery verdict no role has given (AFK-9443) is alerted as a held guarded file is.
  guardrail: { open: async (ctx) => [...(await guardrailItems(ctx.now.getTime())), ...(await deliveryVerdictItems(ctx.now.getTime()))], settled: null },
  limit: limitReader,
  reset: resetReader,
  proposal: proposalReader,
  place_next: placeNextReader,
  journey: journeyReader,
  still: stillReader,
  let_through: letThroughReader,
  team: teamReader,
  new_team: newTeamReader,
};

/** Each kind's History reader, by the prefix its items' keys start with. */
const SETTLED_BY_KEY = new Map(Object.values(INBOX_READERS).flatMap((r) => (r.settled ? [[r.settled.key, r.settled] as const] : [])));

/** The todo whose owner an item waits on: a question's or a stuck session's, an ask itself (AFK-13838), or a proposed team's asking Do (AFK-14771); null for the rest. */
function workTodoId(item: InboxItem): string | null {
  return item.question?.todoId ?? item.stuck?.todoId ?? item.ask?.todo.id ?? item.newTeam?.todoId ?? null;
}

/** The session whose owner an item waits on where no todo says: a question's, a stuck session's or a proposed team's (AFK-14771). */
function workSessionId(item: InboxItem): string | null {
  return item.question?.sessionId ?? item.stuck?.sessionId ?? item.newTeam?.sessionId ?? null;
}

/**
 * Name on each item who it waits on (AFK-1040): its work's owner where it
 * is a question, a stuck session or an ask (AFK-13838), read once per todo
 * or session, and the people each address reaches, from one read of who
 * holds what.
 */
async function addressItems(items: InboxItem[]): Promise<void> {
  const world = await keptRoleWorld();
  const todoIds = items.flatMap((i) => workTodoId(i) ?? []);
  const sessionIds = items.flatMap((i) => (workTodoId(i) ? [] : (workSessionId(i) ?? [])));
  const [todos, sessions, names] = await Promise.all([todosByIds(todoIds), sessionsByIds(sessionIds), peopleNames()]);
  const gated: { item: InboxItem; key: string; group: ApproverGroup; scope: RoleScope }[] = [];
  for (const item of items) {
    const todoId = workTodoId(item);
    const sessionId = workSessionId(item);
    const owner = todoId ? (todos.get(todoId)?.owner ?? null) : sessionId ? (sessions.get(sessionId)?.owner ?? null) : null;
    const address = addressOf(item, { owner, world, to: item.question?.toPerson });
    // And who it reaches as a Guest at its client (AFK-14304).
    const to = withGuests(item, addressed(item, address, world), world);
    // Each by name, for the row's "Waiting on …" (AFK-13843); then the person an Ask is blocked on, whom it doesn't wait on (AFK-14300).
    item.to = withBlock(item, { ...to, who: to.people.map((id) => ({ id, name: names.get(id) ?? "someone" })) }, world);
    // An approval's count so far and who may give it, for its card (AFK-1041).
    if (address.kind === "group" && item.question) gated.push({ item, key: `card:${item.question.id}`, group: address.group, scope: address.scope });
    if (address.kind === "group" && item.amendment) gated.push({ item, key: `amendment:${item.amendment.id}`, group: address.group, scope: address.scope });
  }
  // Every gate's votes in one read, not one an item (AFK-2127), beside the assignments, which need nothing of them.
  const [states] = await Promise.all([gateStates(gated, world), assignItems(items, world)]);
  for (const g of gated) g.item.gate = states.get(g.key);
}

/** Everyone's name by id (AFK-13843), kept until a write moves it, as the role world is. */
async function peopleNames(): Promise<Map<string, string>> {
  const rows = await keptUntilWritten("people names", async () => (await listPeople()).map((p) => [p.id, p.name] as [string, string]));
  return new Map(rows);
}

/**
 * Name on each approval, ask and item an assign only marks whom it is
 * assigned to (AFK-13841, AFK-13843), in one read where there is any. An ask
 * addressed to its owner has none (AFK-13838): its Assign… changes the owner.
 */
async function assignItems(items: InboxItem[], world: RoleWorld): Promise<void> {
  const assignable = items.flatMap((item) => {
    const assign = assignOfAddressed(item);
    return assign ? [{ item, assign }] : [];
  });
  if (assignable.length === 0) return;
  const assigned = await listInboxAssignments();
  for (const { item, assign } of assignable) item.to = withAssignment(item.to!, assigned.get(assign.key), assign.on, world);
}

/**
 * The stuck items the user is talking to (AFK-790, Decided 21): opened from
 * the Inbox in the stay that is still going. Such a session stays listed
 * while it waits on you whoever started the turn, and while you have it on
 * screen; once that stay ends, the session is back under the usual rule.
 */
export function heldKeys(pushes: Pick<InboxPush, "key" | "arrivedAt" | "openedAt" | "goneAt">[]): Set<string> {
  return new Set(
    pushes
      .filter((r) => r.key.startsWith("stuck:") && !r.goneAt && r.openedAt !== null && r.openedAt >= r.arrivedAt)
      .map((r) => r.key),
  );
}

/**
 * When a stuck item is listed as having arrived, or null while it cools.
 * `since` is when its source says it got stuck, and `seenAt`, where given,
 * when this server first saw it so (AFK-3127): it cools from the later of
 * the two. An item already listed stays where it arrived, whatever its
 * source has said since (a server restart re-reads a live session's
 * status); one back within `INBOX_RETURN_MS` of leaving, or back for the
 * same `cause` it left with while its push record stands (AFK-3127), and
 * stuck past the cool-down again, takes its old place, as its push record
 * does.
 */
export function stuckArrival(
  since: string,
  record: (Pick<InboxPush, "arrivedAt" | "goneAt"> & Partial<Pick<InboxPush, "appearance">>) | undefined,
  now: Date,
  opts: { seenAt?: number; cause?: string } = {},
): string | null {
  if (record && !record.goneAt) return record.arrivedAt;
  if (now.getTime() - Math.max(Date.parse(since), opts.seenAt ?? -Infinity) < INBOX_STUCK_COOL_MS) return null;
  if (record?.goneAt && now.getTime() - Date.parse(record.goneAt) < INBOX_RETURN_MS) return record.arrivedAt;
  if (record?.goneAt && opts.cause !== undefined && record.appearance === opts.cause) return record.arrivedAt;
  return since;
}

/**
 * When this server first saw each Do parked with nothing to wake it
 * (AFK-3127), by its item's key: a parked Do cools from here, not from its
 * last words. Nothing live and no wait is a reading two things make, and
 * both flicker: a revive clears a Do's wait a moment before its session is
 * live (a Verify's verdict, a landing's end, a usage window's reset, a
 * peer's message), and a restarting server holds no session until it has
 * adopted its runners. A read in either gap saw a park its last words dated
 * long past the cool-down, listed it at once, pushed it, and dropped it
 * seconds later. Kept in memory, so a restart cools a park afresh; one
 * already listed keeps its record, and stays. On `globalThis`, since the
 * Inbox route's bundle and the push clock's both recompute the shared read,
 * and must cool and forget a park as one.
 */
const parkedState = globalThis as unknown as { __afkParkedSeenV1?: Map<string, number> };

/** Note when each of these parked Dos was first seen so, and forget the rest: what `stuckArrival` cools them from. */
function sightParked(items: InboxItem[], now: Date): Map<string, number> {
  const parkedSeen = (parkedState.__afkParkedSeenV1 ??= new Map<string, number>());
  const parked = new Set(items.flatMap((i) => (i.stuck?.why === "parked" ? [i.key] : [])));
  for (const key of parkedSeen.keys()) if (!parked.has(key)) parkedSeen.delete(key);
  for (const key of parked) if (!parkedSeen.has(key)) parkedSeen.set(key, now.getTime());
  return parkedSeen;
}

/**
 * The Inbox, read once for everyone who asks while nothing has changed
 * (AFK-723): `/api/inbox`, the chrome's keys on `/api/status` and the push
 * tick all come here. A nudge makes every open tab ask at once, and the push
 * tick a few seconds later; each of them ran the whole read. Now it is the
 * read memo's (AFK-729, ADR 0062): the first runs it, the rest share it, and
 * a later caller gets it again while no table it read has been written, the
 * live map and the hand-nudged state (the todos being classified, the
 * release) have not moved, and the same `INBOX_KEEP_MS` bucket holds. A call
 * the suite is counting reads afresh, so a budget measures the read and not
 * the memo.
 *
 * With `lastRead`, as `/api/inbox` asks (AFK-3914), a read whose bucket alone
 * has run out is answered as it was while one read runs behind it, so in a
 * quiet hour a look does not wait for a whole fresh read. A write still
 * reads afresh, so an answered card leaves the Inbox at once. The chrome's
 * summary and the push tick never take a last read.
 *
 * It settles for `INBOX_SETTLE_MS` (AFK-9105): while sessions work, the live
 * map and their tables move every second, and the Inbox was worked out
 * again at nearly every move, mostly to what the tabs already held. A
 * person's press since it began breaks that, so whoever pressed sees it on
 * their next look. With `fresh`, as the push tick asks before it sends a
 * window's push, it reads past the settle: a push never names an item that
 * left inside it (Verification standard 2.16).
 */
export async function sharedInbox(opts: { lastRead?: boolean; fresh?: boolean } = {}): Promise<InboxPayload> {
  return await remember(
    "inbox",
    async () => {
      const changes = changeCount();
      const presses = personPressCount();
      const at = Date.now();
      const inbox = await readInbox();
      keepSummary(inbox, changes, at, presses);
      return inbox;
    },
    { bucketMs: INBOX_KEEP_MS, lastRead: opts.lastRead, settleMs: INBOX_SETTLE_MS, fresh: opts.fresh },
  );
}

/** One list, newest first (AFK-760, Decided 2); ties by key, so a poll never reshuffles. */
export function newestFirst(a: InboxItem, b: InboxItem): number {
  return b.at.localeCompare(a.at) || a.key.localeCompare(b.key);
}

/** How many items the rail and the phone's tab count: what needs you (AFK-790), and no device check being set up (AFK-11897). */
export function inboxCount(inbox: InboxPayload): number {
  return countedInboxItems(inbox).length;
}

/**
 * What each item unblocks: the open todos waiting on the todo it stands for,
 * read for every item at once (AFK-721). An item names that todo by
 * `unblocksOf`, and a question's own Do leads its list. What waits further
 * down, beyond those (AFK-1021), is its *Behind it*: one walk for every item,
 * the iced left out though the walk goes through them. An item carries only
 * how many (AFK-1774): on a chain of needs each item's list is the whole chain
 * below it, so the lists grew as the square of the items. `behindOf` reads
 * the list for the one pane open.
 */
async function fillUnblocks(items: InboxItem[]): Promise<void> {
  const ids = [...new Set(items.flatMap((i) => (unblocksOf.has(i) ? [unblocksOf.get(i)!] : [])))];
  if (ids.length === 0) return;
  const [edges, below, asNeed] = await Promise.all([needsForTodos(ids), dependentsClosure(ids), needNamer()]);
  for (const item of items) {
    const id = unblocksOf.get(item);
    if (!id) continue;
    const waiting = (edges.get(id)?.neededBy ?? []).filter((t) => t.state === "open").map(asNeed);
    item.unblocks = [...item.unblocks, ...waiting];
    item.behind = behindFrom(id, edges.get(id)?.neededBy ?? [], below.get(id) ?? []).length;
  }
}

/**
 * One item's *Behind it* (AFK-1021), read as its pane opens (AFK-1774): the
 * open todos waiting further down than those waiting on `todoId` itself,
 * nearest first, the iced left out. Its length is the item's `behind`.
 */
export async function behindOf(todoId: string): Promise<TodoNeed[]> {
  const [edges, below, asNeed] = await Promise.all([needsForTodos([todoId]), dependentsClosure([todoId]), needNamer()]);
  return behindFrom(todoId, edges.get(todoId)?.neededBy ?? [], below.get(todoId) ?? []).map(asNeed);
}

/** What waits below a todo beyond what waits on it directly, the iced left out. */
function behindFrom(id: string, neededBy: ListedTodo[], below: ListedTodo[]): ListedTodo[] {
  const listed = new Set([id, ...neededBy.filter((t) => t.state === "open").map((t) => t.id)]);
  return below.filter((t) => !listed.has(t.id) && !isIced(t));
}

/**
 * The items leaving Needs you, each read again from where it lives and
 * saying how and by whom it was settled: the row History keeps on its stay,
 * written once as it leaves (AFK-790). `gone` is each item's push record,
 * its `goneAt` the moment it left. The record is what makes a derived
 * item's settling showable — a stuck session has nothing else to say it was
 * ever in the Inbox. One whose source is gone, or says nothing, has no row
 * here, and its stay keeps the row it arrived with.
 */
export async function settledRows(gone: InboxPush[]): Promise<InboxItem[]> {
  if (gone.length === 0) return [];
  const products = await listProducts("active");
  const live = new Map(liveSessions.listLive().map((s) => [s.id, s]));
  const productOf = new Map(products.map((p) => [p.id, { id: p.id, name: p.name, managed: p.managed }]));
  const idsOf = (kind: string) => gone.flatMap((r) => (r.key.startsWith(`${kind}:`) ? [r.key.slice(kind.length + 1)] : []));
  const asked = idsOf("questions");
  const earliest = gone.filter((r) => r.key.startsWith("questions:")).reduce((a, r) => Math.min(a, Date.parse(r.arrivedAt)), Infinity);
  const settledQs = asked.length > 0 ? await settledDeferredQuestionsSince(new Date(earliest - SETTLE_SLACK_MS).toISOString()) : [];
  const [todos, sessions] = await Promise.all([
    todosByIds([...idsOf("ask"), ...idsOf("stuck"), ...settledQs.flatMap((q) => (q.todoId ? [q.todoId] : []))]),
    sessionsByIds([...idsOf("stuck"), ...settledQs.map((q) => q.sessionId)]),
  ]);
  const stuckTodoIds = idsOf("stuck").filter((id) => todos.has(id));
  const closedAsks = idsOf("ask").filter((id) => todos.get(id)?.state === "closed");
  const [places, filers, stuckRuns, closers, superseded] = await Promise.all([
    placesOf([...sessions.values()]),
    askFroms(
      idsOf("ask").flatMap((id) => (todos.has(id) ? [todos.get(id)!] : [])),
      products,
    ),
    stuckRunsOf(stuckTodoIds),
    todoClosers(closedAsks),
    asksSuperseded(closedAsks),
  ]);
  const closerNames = await closerNamesOf([...new Set(closers.values())].filter((by) => by !== "user" && by !== "check"), productOf);
  // A settled stuck Do's pane is its newest Do session, as Revive would have resumed.
  const doOf = new Map(stuckTodoIds.map((id) => [id, newestDo(stuckRuns.filter((r) => r.attachId === id))]));
  const hrefs = await hrefsForSessions([
    ...sessions.values(),
    ...[...doOf.values()].filter((r): r is HarnessSession => r !== null),
  ]);
  const byAsker = new Map<string, DeferredQuestion[]>();
  for (const q of settledQs) if (!droppedUnseen(q)) byAsker.set(askerKey(q), [...(byAsker.get(askerKey(q)) ?? []), q]);
  const clearing = await stuckClearings(gone.filter((r) => r.key.startsWith("stuck:")), todos, doOf, live);

  const ctx: SettledContext = { productOf, todos, sessions, places, hrefs, filers, closers, closerNames, superseded, byAsker, doOf, clearing };

  const items: InboxItem[] = [];
  for (const row of gone) {
    const [prefix, id] = [row.key.slice(0, row.key.indexOf(":")), row.key.slice(row.key.indexOf(":") + 1)];
    const reader = SETTLED_BY_KEY.get(prefix);
    if (!reader) continue;
    const item = await reader.row(row, id, { ...fresh(), key: row.key, unread: false, at: row.arrivedAt }, ctx);
    if (item) items.push(item);
  }
  return items;
}
