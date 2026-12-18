import type { AskSuperseded } from "../store/ask-teams";
import { JOB_PROFILE } from "../job-profiles";
import { flattenFences } from "../holds";
import { wheresFor } from "../session-where";
import { isRoleJob } from "../domain/sessions";
import type { listLimitedSessions } from "../store/bound/sessions";
import { liveSessions } from "../live-sessions";
import type { InboxFrom, InboxItem, InboxPush, InboxSettled, InboxStayRow } from "../domain/activity";
import type { DeferredQuestion } from "../domain/cards";
import type { RoleJob } from "../domain/jobs";
import type { Product } from "../domain/products";
import type { HarnessSession } from "../domain/sessions";
import type { ListedTodo, Todo, TodoNeed } from "../domain/todos";

/**
 * What every Inbox kind's module shares (AFK-3756): the context `readInbox`
 * and `settledRows` read once and hand each kind, the shape of a kind's
 * readers, and the helpers that build an item. A kind's module imports from
 * here, never from `inbox.ts`, which imports every kind.
 */

/** A live session as the session manager lists it. */
export type LiveSession = ReturnType<typeof liveSessions.listLive>[number];

/** What `readInbox` reads once for every kind (rule 2.18): no kind's reader reads it again. */
export interface OpenContext {
  now: Date;
  products: Product[];
  /** Each live product's name, by id. */
  names: Map<string, string>;
  named: (id: string) => { id: string; name: string };
  live: Map<string, LiveSession>;
  /** The stored cards (AFK-721), and how many each session has. */
  cards: DeferredQuestion[];
  asks: Map<string, number>;
  /** The stuck items you are talking to (`heldKeys`). */
  held: Set<string>;
  watched: (sessionId: string) => boolean;
  /** The sessions waiting on a usage window (AFK-1230). */
  limited: Awaited<ReturnType<typeof listLimitedSessions>>;
  waitsOnWindow: (sessionId: string) => boolean;
}

/**
 * What `settledRows` reads once for every row leaving Needs you: the todos
 * and sessions asks, questions and stuck rows share in one read each, and
 * what is read from them for those kinds' rows.
 */
export interface SettledContext {
  /** Each product by id, with whether afk runs it: an unmanaged one's ops manager signs a Working agreement (AFK-2654). */
  productOf: Map<string, { id: string; name: string; managed?: boolean }>;
  todos: Map<string, Todo>;
  sessions: Map<string, HarnessSession>;
  places: Map<string, string>;
  hrefs: Map<string, string | null>;
  /** Each ask's asker. */
  filers: Map<string, InboxFrom>;
  /** Who closed each closed ask, and those sessions' names. */
  closers: Map<string, string>;
  closerNames: Map<string, string>;
  /** What took the place of each closed ask a request superseded (AFK-14303). */
  superseded: Map<string, AskSuperseded>;
  /** Each settled question, by its asker's key. */
  byAsker: Map<string, DeferredQuestion[]>;
  /** A settled stuck Do's newest Do session, by todo. */
  doOf: Map<string, HarnessSession | null>;
  /** What each stuck row showed and what cleared it (AFK-861). */
  clearing: Map<string, { held: InboxStayRow | null; settled: InboxSettled | null }>;
}

/** What every History row starts as: its key, read, at when it arrived. */
export type SettledBase = ReturnType<typeof fresh> & Pick<InboxItem, "key" | "unread" | "at">;

/**
 * One Inbox kind's readers (AFK-3756): `open` lists what needs you now, and
 * `settled` reads one row leaving Needs you again, by the prefix its key
 * starts with, for History (`settledRows`). Null where the kind keeps the
 * row it arrived with.
 */
export interface InboxReader {
  open: (ctx: OpenContext) => Promise<InboxItem[]>;
  settled: {
    key: string;
    row: (row: InboxPush, id: string, base: SettledBase, ctx: SettledContext) => Promise<InboxItem | null>;
  } | null;
}

/** What every item starts as before its kind fills it in: open, read, one of it, unblocking nothing yet. */
export function fresh(): Pick<InboxItem, "count" | "unblocks" | "behind" | "unread" | "settled" | "due"> {
  return { count: 1, unblocks: [], behind: 0, unread: true, settled: null, due: null };
}

/** The todo whose waiting work an item unblocks, set as each item is drawn. */
export const unblocksOf = new WeakMap<InboxItem, string>();

/** An item standing for this todo, its *Unblocks* read with every other item's. */
export function standingFor<T extends InboxItem>(item: T, todoId: string): T {
  unblocksOf.set(item, todoId);
  return item;
}

/** A todo as an *Unblocks* line: the work a question's Do is itself. */
export function asNeed(t: ListedTodo, productName: string): TodoNeed {
  return {
    ref: t.ref,
    id: t.id,
    title: t.title,
    state: t.state,
    outcome: t.outcome,
    productId: t.productId,
    productName,
  };
}


/** A Do: its todo's ref, then "<product> Do". */
export function doFrom(ref: string, productName: string): InboxFrom {
  return { lead: ref, trail: `${productName} Do` };
}

/** A product's role: "<product> <role>", with no ref, since each of its wakes is a fresh session. */
export function roleFrom(place: string, job: RoleJob): InboxFrom {
  return { lead: `${place} ${JOB_PROFILE[job].noun}`.trim(), trail: null };
}

/**
 * A session with no todo, by its job: a role as `roleFrom`, a pass as
 * "<place> codebase pass", and an exploration as "<place> exploration"
 * with its ref. Before AFK-760 every one of them was "an exploration".
 */
export function sessionFrom(session: Pick<HarnessSession, "job" | "ref" | "title">, place: string): InboxFrom {
  if (isRoleJob(session.job)) return roleFrom(place, session.job);
  return { lead: `${place} ${JOB_PROFILE[session.job].noun}`.trim(), trail: session.ref ?? null };
}

/**
 * A snippet as plain words: it is one grey line after the subject, so a
 * fence reads as its first line of code (AFK-10865), a link as its text,
 * and emphasis and code marks go.
 */
export function plainSnippet(text: string): string {
  return flattenFences(text)
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/[*_`~]+/g, "")
    .replace(/^#+\s*/gm, "")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * The session an item's pane embeds (AFK-763), where there is one: spread
 * into a question's or a stuck item, open or settled.
 */
export function paneSession(id: string | null, title: string | null, hrefs: Map<string, string | null>): Pick<InboxItem, "session"> {
  return id ? { session: { id, title: title ?? "", href: hrefs.get(id) ?? null } } : {};
}

/** Where each of these sessions sits, as From names it: its product's name, or its client's. */
export async function placesOf(sessions: HarnessSession[]): Promise<Map<string, string>> {
  const wheres = await wheresFor(sessions.filter((s) => s.altitude !== "todo"));
  return new Map([...wheres].map(([id, w]) => [id, w.title === "unknown" ? "" : w.title]));
}

/**
 * A parked Do's newest Do session: the one Revive resumes. A Do is a session
 * whose mode is `do`, as `SessionManager.dosOn` reads it for the retry pass,
 * so both judge the same session (AFK-4509).
 */
export function newestDo(sessions: HarnessSession[]): HarnessSession | null {
  const dos = sessions.filter((s) => s.mode === "do");
  return dos[dos.length - 1] ?? null;
}
