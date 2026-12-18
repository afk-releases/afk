import { changeCount, nudgeForWrite } from "./live";
import { Generations, currentRecorder, noteTables, outsideReads } from "./store/reads";
import { outsideCount } from "./store/connection";
import { noteFollowingPress, outsideRequest, personPressCount } from "./request-note";
import { countedInboxItems } from "./domain/activity";
import type { InboxItem, InboxPayload } from "./domain/activity";
import { log } from "./log";

/**
 * The Inbox's summary as the chrome keeps it (AFK-1806), below the Inbox
 * itself (`inbox.ts`), so a reader of the summary, as the cells' schedule
 * is (`readNow`, AFK-1814), loads none of the Inbox's readers. What the
 * summary is kept from, a read of the shared Inbox (`sharedInbox`), is
 * handed in from above: `inbox-wire.ts` sets it, and `instrumentation.ts`
 * loads that first, so every bundle shares it (AFK-6495).
 */

/** The read of the whole Inbox a summary is kept from, set once by the wire. */
type InboxRead = () => Promise<InboxPayload>;

const wired = globalThis as unknown as { __afkInboxRead?: InboxRead; __afkInboxSummaryLoaded?: boolean };

// The suite's setup wires the read in a file that loaded this module (`test-setup.ts`), as the boot does a server's.
wired.__afkInboxSummaryLoaded = true;

/** Set the read the summary is kept from. The first wiring holds, so the copy `instrumentation.ts` loads owns it. */
export function wireInboxRead(read: InboxRead): void {
  wired.__afkInboxRead ??= read;
}

function inboxRead(): InboxRead {
  const read = wired.__afkInboxRead;
  if (!read) throw new Error("the Inbox's summary has no read of the Inbox: inbox-wire.ts sets it, and instrumentation.ts loads that at boot");
  return read;
}

/**
 * How long a shared read of the Inbox may stand, at most, with nothing
 * changed: a ready demo turns late and a stuck session's last words grow
 * without a write that says so. Its time bucket in the read memo.
 */
export const INBOX_KEEP_MS = 10_000;

/**
 * How long the shared Inbox, and the Inbox's and status's routes, stand
 * while only the line has moved, with no person's press since they began
 * (AFK-9105): `settleMs` in `read-memo.ts`.
 */
export const INBOX_SETTLE_MS = 5_000;

/**
 * What the chrome needs of the Inbox (AFK-1806): each open item's key, its
 * product and who it is for, for the count, the rail badge and the phone's
 * tab, and the sessions it lists as stuck, which Explorations' count leaves
 * out (AFK-790). Overview's Needs you reads it too (AFK-2107), so each open
 * item's kind, its `at` and the sessions it is from ride beside them: only
 * what holds still while an item stands, since every move nudges every tab.
 */
export interface InboxSummary {
  keys: string[];
  products: (string | null)[];
  /** Each item's client where a client owns it and no product does (AFK-2031): with `products`, the scope `itemReaches` reads. */
  clients: (string | null)[];
  people: string[][];
  /** Where each also lists, a team's item at the products its requests are about (AFK-14296); empty for every other. */
  places: string[][];
  /** A team's item's client's products, a role at any of which reads it (AFK-14296); empty for every other. */
  under: string[][];
  /** Whom each is assigned to, by id, or null (AFK-13843): an item assigned to someone else counts for nobody else. */
  assigned: (string | null)[];
  /** Who each reaches as a Guest at its client (AFK-14304), whom no role there lets read it. */
  guests?: string[][];
  stuck: string[];
  /** The todos with a question card or a stuck row: what the cells' schedule reads of the Inbox (AFK-1814). */
  todos: string[];
  kinds: InboxItem["kind"][];
  at: string[];
  sessions: string[][];
  /** Whether each is addressed (`to`), apart from who that reaches: one addressed to nobody reaches no hub person. */
  addressed: boolean[];
  /** Whether each is an ask carrying a click op (AFK-10219), which Needs you counts apart. */
  clickOps: boolean[];
}

interface KeptSummary {
  summary: InboxSummary;
  json: string;
  /** `changeCount()` when the read behind it began. */
  changes: number;
  /** A person's presses when the read behind it began (AFK-9105). */
  presses: number;
  at: number;
}

interface SummaryState {
  kept?: KeptSummary;
  /** The one refresh on its way, which every request that finds the summary stale shares. */
  flight?: Promise<void>;
  /** Bumped when the summary changes: the only "table" `/api/status`'s memo reads of the Inbox. */
  generations: Generations;
}

/** On `globalThis`, as the read memo is: the route and the push clock are bundled apart. */
const summaryState = globalThis as unknown as { __afkInboxSummaryV1?: SummaryState };

function summary(): SummaryState {
  return (summaryState.__afkInboxSummaryV1 ??= { generations: new Generations() });
}

/** What `/api/status`'s memo is said to have read of the Inbox's summary. */
const SUMMARY_TABLE = "inbox summary";

export function summaryOf(inbox: InboxPayload): InboxSummary {
  // What waits on someone: a device check being set up waits on the UX manager, so no count takes it (AFK-11897).
  const open = countedInboxItems(inbox);
  return {
    keys: open.map((i) => i.key),
    products: open.map((i) => i.product?.id ?? null),
    // An item that reaches a Guest counts at the client they reach it at (AFK-14304), whose products none of theirs are.
    clients: open.map((i) => (i.product ? (i.to?.guestClient ?? null) : (i.client?.id ?? null))),
    people: open.map((i) => i.to?.people ?? []),
    places: open.map((i) => i.team?.places ?? []),
    under: open.map((i) => i.team?.under ?? []),
    assigned: open.map((i) => i.to?.assigned?.person.id ?? null),
    guests: open.map((i) => i.to?.guests ?? []),
    stuck: inbox.items.flatMap((i) => (i.stuck?.sessionId ? [i.stuck.sessionId] : [])),
    todos: [
      ...new Set(
        inbox.items.flatMap((i) => {
          if (i.kind !== "question" && i.kind !== "stuck") return [];
          const todoId = i.question?.todoId ?? i.stuck?.todoId ?? null;
          return todoId ? [todoId] : [];
        }),
      ),
    ],
    kinds: open.map((i) => i.kind),
    at: open.map((i) => i.at),
    sessions: open.map(itemSessions),
    addressed: open.map((i) => i.to !== undefined && i.to !== null),
    clickOps: open.map((i) => i.kind === "ask" && !!i.ask?.todo.clickOp),
  };
}

/** The sessions an Inbox item is from: the one asking you, stuck, or its pane's. */
export function itemSessions(i: InboxItem): string[] {
  return [...new Set([i.session?.id, i.stuck?.sessionId, i.question?.sessionId].filter((id): id is string => !!id))];
}

/**
 * Keep what a read of the Inbox began at `changes` found. A read that began
 * before the kept one's is older, and changes nothing. A summary that moved
 * stops `/api/status`'s memoised answer and nudges, so every tab's badge
 * refetches; a nudge for a write, which leaves every other memoised read
 * standing.
 *
 * A move read by a read begun after a person's press since the kept one's
 * counts as that press (AFK-9105): status reads the summary as a table,
 * and settles on a table's move, so whoever pressed would otherwise see
 * their count a settle late.
 */
export function keepSummary(inbox: InboxPayload, changes: number, at: number, presses: number = personPressCount()): void {
  const s = summary();
  const before = s.kept;
  if (before && changes < before.changes) return;
  const next = summaryOf(inbox);
  const json = JSON.stringify(next);
  s.kept = { summary: next, json, changes, presses, at };
  if (before?.json === json) return;
  if (before && presses > before.presses) noteFollowingPress();
  s.generations.bump([SUMMARY_TABLE]);
  if (!before) return;
  // Its own nudge is no change the summary has missed.
  const quiet = changes === changeCount();
  nudgeForWrite();
  if (quiet) s.kept.changes = changeCount();
}

/**
 * Read the Inbox once for every request that finds the summary stale, and
 * keep it. It is nobody's request: what it reads is not `/api/status`'s
 * memo's, nor counted on its route timings or in a statement budget.
 */
function refreshSummary(): Promise<void> {
  const s = summary();
  if (s.flight) return s.flight;
  const flight = outsideReads(() =>
    outsideRequest(() =>
      outsideCount(async () => {
        const changes = changeCount();
        const presses = personPressCount();
        const at = Date.now();
        keepSummary(await inboxRead()(), changes, at, presses);
      }),
    ),
  ).finally(() => {
    if (s.flight === flight) s.flight = undefined;
  });
  s.flight = flight;
  return flight;
}

/**
 * Start a refresh of the summary where something may have changed since it
 * was read (a write this process heard of, or `INBOX_KEEP_MS` gone by), and
 * never wait for it: `/api/status` calls this on every request, its memo
 * answering or not, so the summary follows the board on a server whose
 * clocks run elsewhere, as a hub's second replica's do. A test awaits
 * what it returns, to read the summary once it has caught up.
 */
export function freshenInboxSummary(now: number = Date.now()): Promise<void> {
  const kept = summary().kept;
  if (kept && kept.changes === changeCount() && now - kept.at < INBOX_KEEP_MS) return Promise.resolve();
  return refreshSummary().catch((e) => log.error("inbox", "the Inbox's summary for the chrome failed", e));
}

/**
 * The Inbox as the chrome reads it (AFK-1806): the summary as it stands,
 * never a read of the Inbox in the request. Only the first request a
 * process serves, before any read of the Inbox has finished, waits for one.
 */
export async function chromeInbox(): Promise<InboxSummary> {
  const s = summary();
  if (!s.kept) await refreshSummary();
  noteTables(currentRecorder(), s.generations, [SUMMARY_TABLE]);
  return s.kept!.summary;
}

/** Forget the kept summary: for tests. */
export function forgetInboxSummary(): void {
  summary().kept = undefined;
}
