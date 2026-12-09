import { openInboxStayRow } from "../store/bound/inbox-pushes";
import { lastSessionEnd, wakesSince } from "../store/bound/sessions";
import { liveSessions } from "../live-sessions";
import type { InboxPush, InboxSettled, InboxStayRow } from "../domain/activity";
import type { Actor } from "../domain/jobs";
import type { HarnessSession, SessionWake } from "../domain/sessions";
import type { ListedTodo } from "../domain/todos";
import { STUCK_SUBJECT } from "./stuck";

/**
 * The events that can say what woke a stuck session (AFK-861): what afk
 * sent into its next turn, the turn beginning (`status`), that turn's rest
 * where a peer's message started it, and its ending.
 */
const WAKE_EVENTS = [
  "status",
  "user_input",
  "rest",
  "session_ended",
  "sitting_answered",
  "held_answered",
  "slide_answered",
  "proposal_answered",
  "proposal_message",
  "place_next_asked",
  "place_next_redirected",
  "amendments_answered",
  "origin_answered",
  "peer_message_revived",
  "peer_message_relayed",
  "rest_revived",
  "start_revived",
  "ask_nudged",
  "close_nudged",
  "no_wake_told",
  "ceiling_told",
  "phantom_cancel",
  "questions_routed",
  "work_review",
  "readiness_asked",
  "readiness_checked",
  "ask_handed_back",
  "runner_lost",
  "finding_discharged",
] as const;

/** A sender as History names it: `afk/do/AFK-801` by its ref, anyone else by its name. */
function senderName(from: string): string {
  const ref = /\/([A-Z][A-Z0-9]*-\d+)$/.exec(from)?.[1];
  return ref ?? from;
}

/** What a History line says, and the person it names after it (AFK-1040). */
export type Said = { how: string; by?: Actor };

/** The person a payload names, where it names one. */
function personIn(v: unknown): Actor | undefined {
  const a = v as { id?: unknown; name?: unknown } | null;
  return a && typeof a.id === "string" && typeof a.name === "string" ? { id: a.id, name: a.name } : undefined;
}

/** How a session's end reads on its stuck row, from `session_ended`'s `by` and who pressed End. */
function endedHow(by: string | null, byPerson?: Actor, idle = false): Said {
  if (by === "you" && byPerson) return { how: "Ended", by: byPerson };
  // A role afk ended idle (AFK-8246).
  if (by === "afk" && idle) return { how: "Ended by afk after an hour idle" };
  return { how: endedWords(by) };
}

function endedWords(by: string | null): string {
  switch (by) {
    case "you":
      return "Ended by you";
    case "replaced":
      return "Replaced by the role's next wake";
    case "finished":
      return "Finished";
    case "closed":
      return "The todo closed";
    case "afk":
      return "Ended by afk";
    default:
      return "Ended";
  }
}

/**
 * What woke a stuck session, from what it wrote since it arrived in the
 * Inbox (AFK-861): what started its last turn, as it left. A turn begins at
 * `status: running`; what afk sent into it is written just before (your
 * words, your answers, a nudge, a route, a revive), and a turn afk sent
 * nothing into is named by its rest, where another session's message
 * started it. A turn that ended before it got stuck has its own rest, and
 * is overtaken by the turn that woke it, since only the last counts. Its
 * end, where it ended, is the last word. Null where the last turn is still
 * running and nothing has named what started it.
 */
export function wokenHow(wakes: SessionWake[]): Said | null {
  let pending: Said | null = null;
  let last: { how: Said | null; rested: boolean } | null = null;
  for (const e of wakes) {
    const p = e.payload;
    switch (e.type) {
      case "status":
        if (p.status === "running") {
          last = { how: pending, rested: false };
          pending = null;
        }
        break;
      case "rest":
        if (last && !last.rested) {
          last.rested = true;
          last.how ??= { how: typeof p.from === "string" && p.startedBy === "peer" ? `Resumed by ${senderName(p.from)}'s message` : "Resumed" };
        }
        break;
      case "session_ended":
        return endedHow(typeof p.by === "string" ? p.by : null, personIn(p.byPerson), p.idle === true);
      // Let go of from the Inbox (AFK-304): its stay ends there, with no
      // turn. One a turn of its own wrote, by filing or carding, says
      // nothing of what woke it.
      case "finding_discharged":
        if (p.tool === "inbox") {
          const person = personIn(p.byPerson);
          return person ? { how: "Let go", by: person } : { how: "Let go by you" };
        }
        break;
      default:
        pending = starterHow(e.type, p);
    }
  }
  return pending ?? last?.how ?? null;
}

/** What afk sent into a turn, as History says it woke the session, naming who typed (AFK-1040). */
function starterHow(type: string, p: Record<string, unknown>): Said {
  const person = personIn(p.person);
  if (type === "user_input") return person ? { how: "Resumed", by: person } : { how: "Resumed by you" };
  // A person's Revive on its todo (AFK-2300, AFK-11146): theirs, never afk's.
  if (type === "start_revived") return person ? { how: "Revived", by: person } : { how: "Revived by you" };
  return { how: starterWords(type, p) };
}

function starterWords(type: string, p: Record<string, unknown>): string {
  switch (type) {
    case "user_input":
      return "Resumed by you";
    case "sitting_answered":
    case "held_answered":
    case "slide_answered":
    case "amendments_answered":
      return "Resumed with the answers";
    case "proposal_answered":
    case "proposal_message":
      return typeof p.title === "string" ? `Resumed by your answer on ${p.title}` : "Resumed by your answer on a proposal";
    case "place_next_asked":
      return "Woken to prepare What to place next";
    case "place_next_redirected":
      return "Resumed by your redirect on What to place next";
    case "origin_answered":
      return "Resumed with the questions answered";
    case "peer_message_revived":
    case "peer_message_relayed":
      return typeof p.from === "string" ? `Resumed by ${senderName(p.from)}'s message` : "Resumed by a message";
    case "rest_revived":
      return "Revived by afk";
    case "ask_nudged":
    case "close_nudged":
    case "no_wake_told":
    case "ceiling_told":
      return "Resumed by afk's nudge";
    case "phantom_cancel":
      return "Resumed by afk: nobody declined the cancelled call";
    case "questions_routed":
    case "work_review":
      return "Resumed by afk, routing it work";
    default:
      return "Resumed by afk";
  }
}

/**
 * What each stuck item leaving Needs you showed there and what cleared it
 * (AFK-861). Its subject and snippet are the row its stay kept while it was
 * listed (`keepInboxStayRow`), not its source now, which no longer says why
 * it was stuck. What cleared it: a Do's todo closed, or taken off Activity
 * (by you where you ended it, or where it was parked with nothing to take
 * itself off); otherwise what woke its session, read from what it wrote
 * since it got stuck in one statement for every row, or asked of a live
 * turn afk sent nothing into; or how it ended. The time is when it left.
 */
export async function stuckClearings(
  gone: InboxPush[],
  todos: Map<string, ListedTodo>,
  doOf: Map<string, HarnessSession | null>,
  live: Map<string, unknown>,
): Promise<Map<string, { held: InboxStayRow | null; settled: InboxSettled | null }>> {
  const out = new Map<string, { held: InboxStayRow | null; settled: InboxSettled | null }>();
  if (gone.length === 0) return out;
  const sessionOf = (row: InboxPush) => {
    const id = row.key.slice("stuck:".length);
    return todos.has(id) ? (doOf.get(id)?.id ?? null) : id;
  };
  const heldRows = new Map<string, InboxStayRow | null>();
  for (const row of gone) {
    const stored = await openInboxStayRow(row.key);
    let held: InboxStayRow | null = null;
    try {
      held = stored ? (JSON.parse(stored) as InboxStayRow) : null;
    } catch {
      held = null;
    }
    // Only a stuck word is what it showed: a stay that began before this kept its row from arrival, which is one.
    heldRows.set(row.key, held?.kind === "stuck" ? held : null);
  }
  const asked = gone.flatMap((row) => {
    const sessionId = sessionOf(row);
    return sessionId ? [{ sessionId, since: row.arrivedAt }] : [];
  });
  const wakes = await wakesSince(asked, [...WAKE_EVENTS], turnReadWhole);
  for (const row of gone) {
    const held = heldRows.get(row.key) ?? null;
    const t = todos.get(row.key.slice("stuck:".length));
    const sessionId = sessionOf(row);
    const at = row.goneAt;
    let how: Said | null = null;
    if (t?.state === "closed") how = { how: "The todo closed" };
    else if (t && t.onActivityAt === null) {
      const end = sessionId ? await lastSessionEnd(sessionId) : null;
      const ender = sessionId && end?.by === "you" ? endedHow("you", personIn(lastEndOf(wakes.get(sessionId) ?? [])?.byPerson)).by : undefined;
      const byYou = end?.by === "you" || held?.subject === STUCK_SUBJECT.parked;
      how = ender ? { how: "Taken off Activity", by: ender } : { how: byYou ? "Taken off Activity by you" : "Taken off Activity" };
    } else {
      how = sessionId ? wokenHow(wakes.get(sessionId) ?? []) : null;
      if (!how && sessionId && live.has(sessionId)) {
        const peer = await liveSessions.get(sessionId)?.wokenBy().catch(() => null);
        how = { how: peer ? `Resumed by ${senderName(peer)}'s message` : "Resumed" };
      }
      if (!how && sessionId) how = endedHow((await lastSessionEnd(sessionId))?.by ?? null, personIn(lastEndOf(wakes.get(sessionId) ?? [])?.byPerson));
    }
    out.set(row.key, { held, settled: how ? { how: how.how, at, then: "", ...(how.by ? { by: how.by } : {}) } : null });
  }
  return out;
}

/**
 * Whether wakes read back from the newest hold the start of the last turn
 * and what came just before it (AFK-8984), which is all `wokenHow` names it
 * from: otherwise `wakesSince` reads further back.
 */
export function turnReadWhole(wakes: SessionWake[]): boolean {
  return wakes.findLastIndex((e) => e.type === "status" && e.payload.status === "running") > 0;
}

/** The payload of the last `session_ended` among a session's wakes, where it has one. */
function lastEndOf(wakes: SessionWake[]): Record<string, unknown> | undefined {
  return wakes.findLast((e) => e.type === "session_ended")?.payload;
}
