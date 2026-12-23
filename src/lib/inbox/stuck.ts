import { listTodosOnActivity, todosByIds } from "../store/bound/products";
import { lastEventAtBySession, parkedEndsBySession, sessionsEndedBy, listHeldFindings, lastSaidBySession, listSessionsOnTodos, sessionsByIds, explorationStandings } from "../store/bound/sessions";
import { columnFor, owesAnswersFor, restsOver, waitChainsFor } from "../activity";
import { awaitingAdoption } from "../adoption-grace";
import { RUNNER_REVIVE } from "../runner-revive";
import { isRunnerEndLine } from "../runner-protocol";
import { isPodLossLine } from "../cells/moves";
import { retryCandidate, retryComingFrom } from "../start-failure";
import { hrefsForSessions, wheresFor } from "../session-where";
import { todoSessionsFor } from "../todo-maps";
import { sharedOrders } from "../order-read";
import { hasPlace } from "../order";
import { isLiveStatus, needsYou } from "../domain/sessions";
import { QUESTIONS_TOOL } from "../transcript";
import type { InboxItem, ParkedEnd, ParkedError, ParkedWhy, StuckWhy } from "../domain/activity";
import type { HarnessSession, SessionRest, SessionStatus } from "../domain/sessions";
import type { ListedTodo, SessionScope } from "../domain/todos";
import { listClients } from "../store/bound/clients";
import { fresh, standingFor, doFrom, sessionFrom, plainSnippet, paneSession, newestDo, type InboxReader } from "./shared";

/** A stuck item's subject: why it is stuck, in the stuck word's own terms. */
export const STUCK_SUBJECT: Record<StuckWhy, string> = {
  parked: "Parked, nothing will wake it",
  stalled: "Stalled",
  asking: "Asking you",
  permission: "Waiting on a permission",
  talking: "Talking with you",
  holding: "Ended holding a loose end",
};

type LiveRow = {
  id: string;
  status: SessionStatus;
  statusSince: string;
  rest: SessionRest | null;
  userTurn: boolean;
  /** afk is asking it first (AFK-803): not asking you until it has answered. */
  asksFirst?: boolean;
};

/** At most this much of what a stuck session last said: the pane quotes it, it does not replay it. */
const LAST_SAID_CHARS = 600;

/** What each of these sessions last said, clipped for the pane: one read for them all (AFK-723). */
async function lastSaidOf(sessionIds: (string | null)[]): Promise<Map<string, string>> {
  const said = await lastSaidBySession(sessionIds.filter((id): id is string => id !== null));
  return new Map(
    [...said].map(([id, { text }]) => [id, text.length > LAST_SAID_CHARS ? `${text.slice(0, LAST_SAID_CHARS).trimEnd()}…` : text]),
  );
}

/**
 * Why a live session waiting on you is stuck, or null where it is not: a
 * stalled verdict whoever started the turn, and otherwise only a turn the
 * user did not start, since a conversation they are in is Explorations'.
 */
function stuckWhyLive(s: LiveRow, held = false, watched = false, waitsOnWindow = false): StuckWhy | null {
  // Its turn ended on its account's usage window (AFK-1230): it asked you
  // nothing, and its account's line says it, until the reset wakes it.
  if (waitsOnWindow) return held && watched ? "talking" : null;
  if (s.status === "idle" && s.rest?.state === "stalled") return "stalled";
  if (s.userTurn && !held) return null;
  if (s.status === "awaiting_permission") return "permission";
  // A session that reads as asking you in a turn you did not start is asked
  // first whether it needs you (AFK-803): listed only once it has answered
  // that and still ends on asking.
  if (needsYou(s.status, s.rest, 0)) return s.asksFirst && !held ? null : "asking";
  // A conversation you are having from the Inbox stays put while you have
  // it on screen, working or not (AFK-790).
  if (held && watched) return "talking";
  return null;
}

/** Do cards on Activity in Needs you that no ask, stored card or amendment covers. */
async function stuckDoItems(
  named: (id: string) => { id: string; name: string },
  live: Map<string, LiveRow & { wokenByRoute: boolean }>,
  asks: Map<string, number>,
  held: Set<string>,
  watched: (sessionId: string) => boolean,
  waitsOnWindow: (sessionId: string) => boolean = () => false,
): Promise<InboxItem[]> {
  const onBoard = (await listTodosOnActivity()).filter((t) => t.state === "open");
  if (onBoard.length === 0) return [];
  // The board's sessions, chains and owed answers in one read each (AFK-721).
  const { due, held: heldBy } = await restsOver();
  const [rows, chains, owes] = await Promise.all([
    listSessionsOnTodos(onBoard.map((t) => t.id)),
    waitChainsFor(onBoard, new Set(heldBy.keys())),
    owesAnswersFor(onBoard),
  ]);
  const sessionsOf = new Map<string, HarnessSession[]>();
  for (const row of rows) sessionsOf.set(row.attachId, [...(sessionsOf.get(row.attachId) ?? []), row]);
  const summaries = await todoSessionsFor(onBoard, rows, asks);
  // A failed start the ready sweep will try again is not the person's
  // (AFK-3841): who ended each such todo's newest Do, in one read for them all.
  const retryDos = onBoard.flatMap((t) => {
    const newest = retryCandidate(t) ? newestDo(sessionsOf.get(t.id) ?? []) : null;
    return newest && !newest.cliSessionId ? [newest.id] : [];
  });
  const endedBy = await sessionsEndedBy(retryDos);
  const stuck: { todo: ListedTodo; why: StuckWhy; sessionId: string | null; live: boolean; since: string | null }[] = [];
  for (const todo of onBoard) {
    const sessions = sessionsOf.get(todo.id) ?? [];
    const summary = summaries[todo.ref] ?? null;
    const talking = held.has(`stuck:${todo.id}`) && summary !== null && live.has(summary.id);
    if (!talking && columnFor(todo, summary, chains.get(todo.id) ?? null, owes.has(todo.id), due.has(todo.id), heldBy.has(todo.id)) !== "needs_you") continue;
    // The ready sweep starts it again by itself (AFK-3841): a start lost to a
    // restart, or a runner that died before it came up (AFK-4262).
    const newest = newestDo(sessions);
    if (newest && retryComingFrom(todo, newest, endedBy[newest.id])) continue;
    let why: StuckWhy | null;
    let sessionId: string | null;
    let since: string | null = null;
    if (summary) {
      // Its stored card is a question item already.
      if (summary.asks > 0) continue;
      const row = live.get(summary.id);
      why = row ? stuckWhyLive(row, talking, watched(summary.id), waitsOnWindow(summary.id)) : null;
      sessionId = summary.id;
      since = row?.statusSince ?? null;
    } else {
      // Waiting on the sitting, its card or a hold: that item is the Inbox's.
      // Put to its filer past a day changes nothing here (AFK-1177).
      if (todo.restAt || todo.waitOn) continue;
      why = "parked";
      sessionId = newestDo(sessions)?.id ?? null;
      // Coming back after a restart (AFK-3127): its runner is still running,
      // and its session is live again once it is adopted.
      if (sessionId && awaitingAdoption(sessionId)) continue;
    }
    if (!why) continue;
    stuck.push({ todo, why, sessionId, live: summary !== null, since });
  }
  const byId = new Map(rows.map((r) => [r.id, r]));
  const parkedRuns = stuck.flatMap((s) => (!s.live && s.sessionId ? [s.sessionId] : []));
  // Whether each has a place, which End it's hint says (AFK-5675): from the
  // orders' shared reading, beside the other reads, never a read per item.
  const [hrefs, said, lastEvent, orders] = await Promise.all([
    hrefsForSessions(stuck.flatMap((s) => (s.sessionId && byId.has(s.sessionId) ? [byId.get(s.sessionId)!] : []))),
    lastSaidOf(stuck.map((s) => s.sessionId)),
    parkedEndsBySession(parkedRuns),
    stuck.length > 0 ? sharedOrders() : null,
  ]);
  const placed = (todo: ListedTodo) => {
    const order = orders?.byProduct.get(todo.productId);
    return order ? hasPlace(order, todo) : false;
  };
  return stuck.map(({ todo, why, sessionId, live: isLive, since }) => {
    const row = sessionId ? live.get(sessionId) : undefined;
    const lastSaid = sessionId ? (said.get(sessionId) ?? null) : null;
    const product = named(todo.productId);
    // What its park left ahead of main (AFK-7028), read at the park, never here.
    const ahead = why === "parked" && sessionId ? lastEvent[sessionId]?.ahead : null;
    // The error its newest session stopped on, where nothing ended it after (AFK-6041).
    const error = why === "parked" && sessionId ? lastEvent[sessionId]?.error : null;
    return standingFor<InboxItem>({
      ...fresh(),
      key: `stuck:${todo.id}`,
      kind: "stuck",
      ref: todo.ref,
      title: todo.title,
      product,
      client: null,
      from: doFrom(todo.ref, product.name),
      subject: STUCK_SUBJECT[why],
      snippet: plainSnippet(row?.rest?.line ?? lastSaid ?? todo.title),
      at: since ?? parkedSince(todo, sessionId ? lastEvent[sessionId]?.at : undefined),
      stuck: {
        why,
        sessionId,
        todoId: todo.id,
        live: isLive,
        href: sessionId ? (hrefs.get(sessionId) ?? null) : null,
        lastSaid,
        line: row?.rest?.line ?? null,
        placed: placed(todo),
        ...parkedBy(why, sessionId ? lastEvent[sessionId]?.parked : null),
        ...(ahead ? { ahead } : {}),
        ...(error ? { stopped: parkedError(error) } : {}),
      },
      ...paneSession(sessionId, todo.title, hrefs),
    }, todo.id);
  });
}

/**
 * Every other live session waiting on you in a turn you did not start: a
 * role or an exploration the platform woke (an origin answering a routed
 * question, a readiness check) whose turn ended on you. A todo's sessions
 * are Activity's, read above.
 */
async function stuckSessionItems(
  named: (id: string) => { id: string; name: string },
  live: Map<string, LiveRow>,
  held: Set<string>,
  watched: (sessionId: string) => boolean,
  waitsOnWindow: (sessionId: string) => boolean = () => false,
): Promise<InboxItem[]> {
  const waiting = [...live.values()].flatMap((s) => {
    // A conversation you are in is Explorations' to count, stalled or not,
    // unless it is one you are having from the Inbox (AFK-790).
    const talking = held.has(`stuck:${s.id}`);
    if (s.userTurn && !talking) return [];
    const why = stuckWhyLive(s, talking, watched(s.id), waitsOnWindow(s.id));
    return why ? [{ s, why }] : [];
  });
  if (waiting.length === 0) return [];
  const records = await sessionsByIds(waiting.map(({ s }) => s.id));
  const found = waiting.flatMap(({ s, why }) => {
    const record = records.get(s.id);
    return record && record.altitude !== "todo" ? [{ s, why, record }] : [];
  });
  const [wheres, hrefs, said, clients] = await Promise.all([
    wheresFor(found.map(({ record }) => record)),
    hrefsForSessions(found.map(({ record }) => record)),
    lastSaidOf(found.map(({ record }) => record.id)),
    clientsOf(found.map(({ record }) => record)),
  ]);
  return found.map(({ s, why, record }): InboxItem => {
    const productId = record.altitude === "product" ? record.attachId : null;
    const place = wheres.get(record.id)?.title;
    const lastSaid = said.get(record.id) ?? null;
    return {
      ...fresh(),
      key: `stuck:${record.id}`,
      kind: "stuck",
      ref: record.ref ?? null,
      title: place || record.title,
      product: productId ? named(productId) : null,
      ...clientOf(record, clients),
      from: sessionFrom(record, place && place !== "unknown" ? place : ""),
      subject: STUCK_SUBJECT[why],
      snippet: plainSnippet(s.rest?.line ?? lastSaid ?? record.title),
      at: s.statusSince,
      stuck: {
        why,
        sessionId: record.id,
        todoId: null,
        live: true,
        href: hrefs.get(record.id) ?? null,
        lastSaid,
        line: s.rest?.line ?? null,
      },
      ...paneSession(record.id, record.title, hrefs),
    };
  });
}

/**
 * Each exploration, at product or client altitude (AFK-14835), that ended
 * asking a person in a turn no person started (AFK-13839): the idle hold
 * ends one an hour after
 * such a rest, and its item stays here, under the key it had while live,
 * so it never settles as ended. Only one that can still be resumed, with
 * nothing a person wrote or ended after that rest, read from the narrow
 * rows `exploration_standings` keeps. A reply from its pane revives it, and
 * End it takes it out. One asking in a person's own turn is the
 * Explorations rail's, as it was while live.
 */
async function endedAskingItems(
  named: (id: string) => { id: string; name: string },
  live: Map<string, LiveRow>,
): Promise<InboxItem[]> {
  const everywhere: SessionScope = { kind: "explorations", products: [], clients: [] };
  const ended = (await explorationStandings({ scope: everywhere }, { askingUnstarted: true })).filter((s) => {
    const row = live.get(s.id);
    return !row || !isLiveStatus(row.status);
  });
  if (ended.length === 0) return [];
  const records = await sessionsByIds(ended.map((s) => s.id));
  const found = ended.flatMap((standing) => {
    const record = records.get(standing.id);
    return record ? [{ standing, record }] : [];
  });
  const [wheres, hrefs, said, clients] = await Promise.all([
    wheresFor(found.map(({ record }) => record)),
    hrefsForSessions(found.map(({ record }) => record)),
    lastSaidOf(found.map(({ record }) => record.id)),
    clientsOf(found.map(({ record }) => record)),
  ]);
  return found.map(({ standing, record }): InboxItem => {
    const place = wheres.get(record.id)?.title;
    const lastSaid = said.get(record.id) ?? null;
    return {
      ...fresh(),
      key: `stuck:${record.id}`,
      kind: "stuck",
      ref: record.ref ?? null,
      title: place || record.title,
      ...placeOf(record, named, clients),
      from: sessionFrom(record, place && place !== "unknown" ? place : ""),
      subject: STUCK_SUBJECT.asking,
      snippet: plainSnippet(lastSaid ?? record.title),
      at: standing.lastTurnAt,
      stuck: {
        why: "asking",
        sessionId: record.id,
        todoId: null,
        live: false,
        href: hrefs.get(record.id) ?? null,
        lastSaid,
        line: null,
      },
      ...paneSession(record.id, record.title, hrefs),
    };
  });
}

/**
 * Each session that ended holding a finding it took over (AFK-304): its last
 * `finding_taken` has no card and nothing filed after it, by the rule the
 * rest verdict's guard reads, and it is not live here. A live one is the
 * guard's, and shows as asking you if it needs you. Dated by its last event,
 * which is when it ended, and listed after the stuck cool-down like any
 * other. Its pane is the finding, not the transcript: the finding is what
 * it owes, and a session past ~30 days cannot be revived to show it.
 */
async function holdingItems(
  named: (id: string) => { id: string; name: string },
  live: Map<string, LiveRow>,
): Promise<InboxItem[]> {
  const held = (await listHeldFindings(QUESTIONS_TOOL)).filter((f) => {
    const row = live.get(f.sessionId);
    return !row || !isLiveStatus(row.status);
  });
  if (held.length === 0) return [];
  const ids = held.map((f) => f.sessionId);
  const records = await sessionsByIds(ids);
  const found = held.flatMap((f) => {
    const record = records.get(f.sessionId);
    return record ? [{ f, record }] : [];
  });
  const onTodos = found.flatMap(({ record }) => (record.altitude === "todo" ? [record.attachId] : []));
  const [todos, wheres, hrefs, lastEvent, clients] = await Promise.all([
    todosByIds(onTodos),
    wheresFor(found.map(({ record }) => record).filter((r) => r.altitude !== "todo")),
    hrefsForSessions(found.map(({ record }) => record)),
    lastEventAtBySession(ids),
    clientsOf(found.map(({ record }) => record)),
  ]);
  return found.flatMap(({ f, record }): InboxItem[] => {
    const todo = record.altitude === "todo" ? todos.get(record.attachId) : undefined;
    if (record.altitude === "todo" && !todo) return [];
    const productId = todo ? todo.productId : record.altitude === "product" ? record.attachId : null;
    const place = wheres.get(record.id)?.title;
    const text = f.questions.join("\n\n");
    return [
      {
        ...fresh(),
        key: `stuck:${record.id}`,
        kind: "stuck",
        ref: todo ? todo.ref : (record.ref ?? null),
        title: todo ? todo.title : place || record.title,
        product: productId ? named(productId) : null,
        ...clientOf(record, clients),
        from: todo ? doFrom(todo.ref, named(todo.productId).name) : sessionFrom(record, place && place !== "unknown" ? place : ""),
        subject: STUCK_SUBJECT.holding,
        snippet: plainSnippet(text || record.title),
        at: lastEvent[record.id] ? new Date(lastEvent[record.id]).toISOString() : f.takenAt,
        stuck: {
          why: "holding",
          sessionId: record.id,
          todoId: null,
          live: false,
          href: hrefs.get(record.id) ?? null,
          lastSaid: null,
          line: null,
          finding: { todo: f.todo, text },
        },
      },
    ];
  });
}

const NO_CLIENTS: ReadonlyMap<string, string> = new Map();

/** The clients' names where a client-level session is among these (AFK-2031); nothing is read where none is. */
async function clientsOf(records: Pick<HarnessSession, "altitude">[]): Promise<ReadonlyMap<string, string>> {
  if (!records.some((r) => r.altitude === "client")) return NO_CLIENTS;
  return new Map((await listClients()).map((c) => [c.id, c.name]));
}

/**
 * A client-level session's row is its client's (AFK-2031), as a client
 * session's question is (AFK-8606): so it reaches the people at that client,
 * not only those at All clients.
 */
function clientOf(record: Pick<HarnessSession, "altitude" | "attachId">, clients: ReadonlyMap<string, string>): Pick<InboxItem, "client"> {
  const name = record.altitude === "client" ? clients.get(record.attachId) : undefined;
  return { client: name === undefined ? null : { id: record.attachId, name } };
}

/** An ended exploration's product or client (AFK-14835): a product's row names its product, a client's its client. */
function placeOf(
  record: Pick<HarnessSession, "altitude" | "attachId">,
  named: (id: string) => { id: string; name: string },
  clients: ReadonlyMap<string, string>,
): Pick<InboxItem, "product" | "client"> {
  return { product: record.altitude === "product" ? named(record.attachId) : null, ...clientOf(record, clients) };
}

/** Why afk parked a parked Do from its rest, where it did (AFK-2973): what its pane says came before. */
function parkedBy(why: StuckWhy, parked: string | null | undefined): { parkedBy?: ParkedWhy } {
  if (why !== "parked" || !parked || !(parked in PARKED_BY)) return {};
  return { parkedBy: parked as ParkedWhy };
}

const PARKED_BY: Record<ParkedWhy, true> = { stalled: true, asking: true, waiting: true, refused: true };

/**
 * The error a parked Do's newest session stopped on (AFK-6041), as its card
 * words it: whether its runner or pod went, by its `lost` mark or as one of
 * the lines afk writes when it loses one (AFK-8214), never by a word it
 * shares with a start that never came up; and why afk didn't bring it back
 * where the store shows it. It died
 * `again` inside the revive's quiet window after a `runner_lost`; or, marked
 * `lost` and the revive's 12 hours gone by, afk `gaveUp`.
 */
export function parkedError(error: NonNullable<ParkedEnd["error"]>, now = Date.now()): ParkedError {
  const runner = error.lost || isRunnerEndLine(error.message) || isPodLossLine(error.message);
  const out: ParkedError = { message: error.message, runner };
  if (!runner) return out;
  const at = Date.parse(error.at);
  const after = error.revivedAt ? at - Date.parse(error.revivedAt) : null;
  if (after !== null && after >= 0 && after < RUNNER_REVIVE.quietMs) out.again = Math.round(after / 1000);
  else if (error.lost && now - at >= RUNNER_REVIVE.forMs) out.gaveUp = true;
  return out;
}

/**
 * When a Do parked with nothing to wake it got stuck (AFK-791): when its
 * newest Do session last wrote anything, which is when it ended, as the
 * park sweep reads it (`lastSessionEnd`). One with no session on record was
 * stuck from when it went on Activity.
 */
function parkedSince(todo: ListedTodo, lastEventAt: string | undefined): string {
  return lastEventAt ?? todo.onActivityAt ?? todo.createdAt;
}

/** The sessions on settled stuck Dos' todos, from which each pane takes its newest Do. */
export async function stuckRunsOf(todoIds: string[]): Promise<HarnessSession[]> {
  if (todoIds.length === 0) return [];
  return listSessionsOnTodos(todoIds);
}

/**
 * Stuck work: Dos on Activity in Needs you, other live sessions waiting on
 * you, explorations that ended asking you, and sessions that ended holding
 * a finding, read together. History's
 * row says what it showed and what cleared it (`stuckClearings`).
 */
export const stuckReader: InboxReader = {
  open: async (ctx) => {
    const [dos, sessions, asking, holding] = await Promise.all([
      stuckDoItems(ctx.named, ctx.live, ctx.asks, ctx.held, ctx.watched, ctx.waitsOnWindow),
      stuckSessionItems(ctx.named, ctx.live, ctx.held, ctx.watched, ctx.waitsOnWindow),
      endedAskingItems(ctx.named, ctx.live),
      holdingItems(ctx.named, ctx.live),
    ]);
    // One that ended holding a finding is listed so, whatever it last asked.
    const holds = new Set(holding.map((i) => i.key));
    return [...dos, ...sessions, ...asking.filter((i) => !holds.has(i.key)), ...holding];
  },
  settled: {
    key: "stuck",
    row: async (row, id, base, ctx) => {
      const t = ctx.todos.get(id);
      const s = t ? null : ctx.sessions.get(id);
      const product = t ? ctx.productOf.get(t.productId) : s?.altitude === "product" ? ctx.productOf.get(s.attachId) : null;
      if ((!t && !s) || product === undefined) return null;
      const clients = s ? await clientsOf([s]) : NO_CLIENTS;
      // What it said while it was in Needs you, and what cleared it (AFK-861).
      const { held, settled } = ctx.clearing.get(row.key) ?? { held: null, settled: null };
      return {
        ...base,
        kind: "stuck",
        ref: t?.ref ?? s?.ref ?? null,
        title: t?.title ?? s!.title,
        product: product ?? null,
        ...(s ? clientOf(s, clients) : { client: null }),
        from: t ? doFrom(t.ref, product!.name) : sessionFrom(s!, ctx.places.get(s!.id) ?? ""),
        subject: held?.subject ?? "Stuck",
        snippet: held?.snippet ?? t?.title ?? s!.title,
        settled: settled ?? { how: t?.state === "closed" ? "The todo closed" : t ? "Taken off Activity" : "Ended", at: row.goneAt, then: "" },
        ...paneSession(t ? (ctx.doOf.get(t.id)?.id ?? null) : s!.id, t?.title ?? s!.title, ctx.hrefs),
      };
    },
  },
};
