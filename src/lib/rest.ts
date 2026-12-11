import { format } from "date-fns/format";
import { isSameDay } from "date-fns/isSameDay";
import { PEER_DELIVERED, PEER_PROBABLY_DELIVERED, PEER_SAVED } from "./domain/peer-outcomes";
import type { Todo, TodoWait } from "./domain/todos";
import { andList } from "./pace-words";
import { formatDay } from "./scheduled";
import { boardFormat, boardTimeZone, dayKey, sameBoardDay } from "./board-calendar";
import { WAIT_KINDS, waitKind, waitLabel } from "./wait-kinds";
import { HIDDEN_TODO } from "./wait-loops";

/** A held todo as a refusal names it: one the reader can't see (`needEndsFor`) is said, never named (AFK-3831). */
function heldName(t: Pick<Todo, "ref" | "title">): string {
  return t.ref === HIDDEN_TODO ? t.ref : `${t.ref} ${JSON.stringify(t.title)}`;
}

/**
 * A Do resting on the clock (AFK-407): the rules `rest_until`, the ready
 * sweep and the card share. A Do waiting on an hour hands the wait to the
 * platform instead of holding a process on it — `todos.rest_at` and
 * `rest_why` carry it, the sweep revives the conversation when it is due.
 *
 * Pure and store-free, as `icebox.ts` and `scheduled.ts` are, so the card
 * can read it in the browser.
 */

/**
 * How far ahead a Do may rest (AFK-407, AFK-417). Not a policy: a revive
 * resumes the conversation by its recorded CLI session id, and three days is
 * no harder than three hours. It is a sanity bound against a mistyped year —
 * a wait of days on a todo somebody is on is a rest with its history kept,
 * never a `surfaces_on`, which is for a todo nobody is on — though on a todo
 * other todos need, a rest past a day is refused (`restHoldRefusal`).
 */
export const REST_HORIZON_MS = 31 * 24 * 60 * 60 * 1000;

/**
 * Why `rest_until` refuses `at`, or null when it may rest until then — the
 * time as an ISO string, in the future, and within `REST_HORIZON_MS`.
 */
export function restRefusal(at: string, now: number): string | null {
  const when = Date.parse(at);
  if (!Number.isFinite(when)) return `${JSON.stringify(at)} is not an ISO time`;
  if (when <= now) return "that time has already passed — carry on now";
  if (when - now > REST_HORIZON_MS) {
    return "that is more than a month away — check the year";
  }
  return null;
}

/**
 * The todos a rest on this one holds (AFK-600): what needs it and is work
 * now — open, and not in the icebox. A need is met only when its todo closes
 * as done, so each of these waits out the rest too.
 */
export function heldDependents<T extends Pick<Todo, "state" | "icedAt">>(neededBy: readonly T[]): T[] {
  return neededBy.filter((t) => t.state === "open" && !t.icedAt);
}

/**
 * Why `rest_until` refuses `at` on a todo that `held` todos need, or null
 * (AFK-600). A client's Do landed what another todo needed, then rested a week to
 * wait out a soak before a clean-up, holding six todos behind it — so a rest
 * over `PARK_STALE_MS` on a todo something needs is refused unless the Do
 * says its dependents need what it waits for. Refused rather than warned,
 * because a rest that succeeds ends the session with no turn left to read a
 * warning in.
 */
export function restHoldRefusal(
  at: string,
  now: number,
  held: readonly Pick<Todo, "ref" | "title">[],
  dependentsNeedIt: boolean,
): string | null {
  if (held.length === 0 || dependentsNeedIt) return null;
  if (Date.parse(at) - now <= PARK_STALE_MS) return null;
  const named = held.map(heldName).join(", ");
  const one = held.length === 1;
  const [they, them, need] = one ? ["it", "it", "needs"] : ["they", "them", "need"];
  return `${named} ${need} this todo, and ${they} cannot start until it closes as done, so a rest of more than a day holds ${them} too. If what ${they} ${need} has landed, move what is left — a soak, then the clean-up of what this work replaced — into a todo of its own (add_todo with surfaces_on) and close this one. If ${they} ${need} what you are waiting for, call rest_until again with dependents_need_it: true.`;
}

/**
 * What a `wait_for` would wait on, as `waitHoldRefusal` judges it: the wait
 * it would write, but a todo named with the day it is scheduled for.
 */
export type HeldWaitTarget =
  | { kind: "todo"; ref: string; surfacesOn: string | null }
  | Exclude<TodoWait, { kind: "todo" }>;

/**
 * Why `wait_for` refuses a wait on `target` from a todo that `held` todos
 * need, or null (AFK-939, AFK-1163). AFK-838's Do parked on an ask scheduled
 * for the next evening, for a reading only one of its dependents used,
 * holding three todos at least a day; AFK-1000's parked on a peer's word for
 * a gateway log after it had landed, holding six for 30h. No horizon can be
 * read for a wait on an event, so every such wait, whatever its kind, is
 * refused unless the Do says its dependents need what it waits for —
 * `restHoldRefusal`'s rule without its day. What to do instead follows the
 * kind: a todo, a peer's word or a tier's commit is usually proof after the
 * work landed, which goes into a todo of its own; an answer is either a
 * file-only loose end, which AFK-1162's draft hands off without holding
 * anyone, or a question about the work, which is what the escape is for.
 */
export function waitHoldRefusal(
  target: HeldWaitTarget,
  held: readonly Pick<Todo, "ref" | "title">[],
  dependentsNeedIt: boolean,
  /** The call to make again with the escape: `update_todo` where a need on the Do's own todo parks it (AFK-1921). */
  again = "wait_for",
): string | null {
  if (held.length === 0 || dependentsNeedIt) return null;
  const named = held.map(heldName).join(", ");
  const one = held.length === 1;
  const [they, them, need] = one ? ["it", "it", "needs"] : ["they", "them", "need"];
  const holds = (on: string) => `${named} ${need} this todo, and ${they} cannot start until it closes as done, so a wait on ${on} holds ${them} too.`;
  const escape = `If ${they} ${need} what you are waiting for, call ${again} again with dependents_need_it: true.`;
  // A todo wait arrives as its `HeldWaitTarget`, with the day it is scheduled for.
  const on = target.kind === "todo" ? target.ref : waitKind(target).heldOn(target);
  switch (WAIT_KINDS[target.kind].holds) {
    // Its Verify is part of landing the work itself (AFK-1746): what needs this todo needs it too.
    case "never":
      return null;
    case "todo": {
      const day = target.kind === "todo" && target.surfacesOn ? ` ${on} is scheduled for ${target.surfacesOn}, so the wait is that long at least.` : "";
      return `${holds(on)}${day} If what ${they} ${need} has landed, move what is left into a todo of its own that needs ${on} (add_todo, then update_todo with needs) and close this one. ${escape}`;
    }
    // A verdicts wait is bounded by the reviews' daily wake only until a commit is held on a card (AFK-1588).
    case "proof":
      return `${holds(on)} If what ${they} ${need} has landed and this wait is to prove it, move what is left — the proof, and whatever follows from it — into a todo of its own that ${one ? "it does" : "they do"} not need (add_todo) and close this one. ${escape}`;
    case "answer":
      return `${holds(on)} A loose end that only asks whether to file a todo holds nobody: send it as a \`draft\` on its loose_end card (ask_questions), which returns at once, and close this one once the work has landed (where the product manager is on, a plain loose_end question, whose route holds nobody either). If ${they} ${need} the answer — a question about this work itself, such as grilling before you build — call wait_for again with dependents_need_it: true.`;
  }
}

/**
 * What a revive that could not happen leaves on the card, in place of the
 * why: the hour it was due, or the event it waited on, and the reason
 * (AFK-407, AFK-472). It is stored, and read by whoever opens it later, so a
 * person's act in it names nobody: `missed an answer in the Inbox`
 * (AFK-13961).
 */
export function missedRestLine(
  todo: Pick<Todo, "restAt"> & { waitOn?: TodoWait | null },
  reason: string,
): string {
  const what = todo.restAt ? restAtLabel(todo.restAt, Date.now(), boardTimeZone()) : todo.waitOn ? waitLabel(todo.waitOn, "an") : "the wait";
  return `missed ${what} · ${reason}`;
}

/**
 * How long a Do may sit parked before the platform puts it to whoever filed
 * its todo (AFK-472): a day, on nothing it named, or on a wait that has not
 * come — a clock rest still ahead of it is the one park that is not judged,
 * unless a todo that is work now needs it (AFK-600).
 */
export const PARK_STALE_MS = 24 * 60 * 60 * 1000;

/**
 * What the sender's `SendMessage` is told when the platform saved it for a
 * parked Do (AFK-1649): at once, since nothing is revived outside the cell's
 * ceiling. Only a Do can `wait_for`, so only a Do is told to.
 *
 * Where open needs written since the Do's Start hold its revive (AFK-1921),
 * `holding` names them, and the words say so instead (AFK-2862): it hears
 * the message only once they close as done, so its reply waits on them too,
 * and a sender handing over what it waits for cuts the edge. `update_todo`'s
 * `needs` replaces the whole set, so the sender sends back every need kept.
 *
 * Where the Do waits on its own landing or its Verify (`until`, AFK-5119),
 * nothing wakes it for the message: it hears it once that ends, beside how
 * it ended, so the sender expects no reply before then.
 */
export function peerSavedReason(
  to: string,
  senderIsDo: boolean,
  holding: readonly string[] = [],
  until?: "landing" | "verify",
): string {
  if (until) {
    const end = until === "landing" ? ["its landing", "the landing ends"] : ["its Verify", "the verdict comes"];
    const wait = senderIsDo
      ? " Expect no reply before then: where you need a step of its work done first, that step is a todo of its own, so file it with add_todo where it isn't one and wait_for that todo."
      : "";
    const held = holding.length > 0 ? ` ${andList(holding)} ${holding.length === 1 ? "holds" : "hold"} that wake too, until ${holding.length === 1 ? "it closes" : "they close"} as done.` : "";
    return `${PEER_SAVED}, but not heard yet. ${to} is parked on ${end[0]}, so the platform saved your message rather than waking it: it hears it at its next wake, once ${end[1]}, beside how it ended.${held} Do not resend.${wait}`;
  }
  if (holding.length > 0) {
    const ref = to.replace(/\s*\[[^\]]*\]\s*$/, "").split("/").pop() ?? to;
    const needs = andList(holding);
    const one = holding.length === 1;
    const wait = senderIsDo
      ? ` Its reply waits on ${one ? "that need" : "those needs"} too, so waiting for it won't bring that reply sooner.`
      : "";
    return (
      `${PEER_SAVED}, but not heard yet. ${to} is parked, and ${needs}, which ${ref} needs done, ${one ? "holds" : "hold"} its revive: ` +
      `it hears your message only once ${needs} ${one ? "closes" : "close"} as done. Do not resend.${wait} ` +
      `If your message hands over what it waits for, cut the edge: read_todo ${ref}, then update_todo ${ref} with needs set to every need it keeps, leaving out what you hand over.`
    );
  }
  const wait = senderIsDo
    ? " Don't wait for its reply: where you need a step of its work done first, that step is a todo of its own, so file it with add_todo where it isn't one and wait_for that todo."
    : "";
  return `${PEER_SAVED}. ${to} is parked on its todo, so the platform saved your message for its next wake: it is woken to hear it, ahead of new work, when a slot is free in its cell. Do not resend.${wait}`;
}

/**
 * What the sender hears when its message to a standing role that wasn't
 * mid-turn was saved for the role's next turn (AFK-7385): `role` as a
 * reader names it ("tech lead"), on the product named.
 */
export function peerSavedForRoleReason(role: string, product: string): string {
  return `${PEER_SAVED}. Saved for the ${role} on ${product}: whichever of its sessions next has a turn hears this first. Where you need an answer, ask with ask_questions.`;
}

/**
 * What the sender hears when its message to an exploration that wasn't
 * mid-turn was saved for its next turn (AFK-7385). A standing role sending
 * it is told the route that does reach the exploration (AFK-8175): a
 * question naming as `subject` a todo the exploration filed, which wakes it.
 */
export function peerSavedForExplorationReason(ref: string, fromRole = false): string {
  const ask = fromRole
    ? `To have ${ref} answer about a todo it filed, ask with ask_questions and name that todo as \`subject\`: the question goes to ${ref} first, and wakes it.`
    : "Where you need an answer, ask with ask_questions.";
  return `${PEER_SAVED}. Saved for ${ref}: it hears this at its next turn, before whatever gives it one. ${ask}`;
}

/** What the sender hears when its message to an ended role session was delivered (AFK-1018). */
export function peerRoleDeliveredReason(to: string): string {
  return `${PEER_DELIVERED} ${to} had ended, so the platform handed your message to its role: the session itself where it could be revived, or a live or fresh session of that role. A reply comes from that session's own name. Do not resend.`;
}

/** What the sender hears when no session of the role came up to hear it (AFK-1018). */
export function peerRoleNotDeliveredReason(to: string, why: string): string {
  return `Not delivered. ${to} had ended, and no session of its role could be started to hear your message: ${why.split("\n")[0]}. Send it again later if it still matters.`;
}

/** What the sender hears when its reply revived an exploration the idle hold had ended (AFK-8272). */
export function peerExplorationDeliveredReason(to: string): string {
  return `${PEER_DELIVERED} ${to} had been ended an hour idle, so the platform revived it to hear your reply. Do not resend.`;
}

/** What the sender hears when an exploration the idle hold had ended could not be revived to hear its reply (AFK-8272). */
export function peerExplorationNotDeliveredReason(to: string, why: string): string {
  return `Not delivered. ${to} had been ended an hour idle, and it could not be revived to hear your reply: ${why.split("\n")[0]}. Send it again later if it still matters.`;
}

/** What the sender hears when an exploration revived for its reply is still coming up as the hook gives up waiting (AFK-8272). */
export function peerExplorationStillWakingReason(to: string): string {
  return `${PEER_PROBABLY_DELIVERED} ${to} had been ended an hour idle, so the platform is reviving it with your reply; it has not finished starting. Do not resend now: if it never comes up, the platform tells you so.`;
}

/**
 * What closes a peer's send's answer where an earlier try of the same
 * message was lost (AFK-10898): a restart cut the call, whose runner sent it
 * again, or the sender sent it again on hearing of the loss. Last, so the
 * answer keeps the opening `peerMessageSent` reads. `told` says whether the
 * platform had told the sender of the loss, which this answer then
 * supersedes; the answer before it is about this try.
 */
export function peerEarlierTryLostNote(why: string, told: boolean): string {
  const first = why.split("\n")[0];
  return told
    ? `The platform told you an earlier try of this message was not delivered (${first}): this try carried it again, so don't send it again for that note.`
    : `An earlier try of this message was cut (${first}), and this try carried it again.`;
}

/** What the sender hears when the session of the role is still coming up as the hook gives up waiting (AFK-1018). */
export function peerRoleStillWakingReason(to: string): string {
  return `${PEER_PROBABLY_DELIVERED} ${to} had ended, so the platform is starting a session of its role with your message; it has not finished starting. Do not resend now: if that session never comes up, the platform tells you so.`;
}

/**
 * When a rest is due, as a card says it: the hour, `11:03`, when that is
 * today, and otherwise the day as a scheduled row spells it, `27 Sep 2026`
 * (AFK-417). A browser words it in the reader's clock; a line the server
 * writes, as the missed line and a backoff's next try are, passes the
 * board's zone, since a hub's container runs in UTC (AFK-8754).
 */
export function restAtLabel(restAt: string, now = Date.now(), zone?: string): string {
  const at = new Date(restAt);
  if (zone !== undefined) return sameBoardDay(at, now, zone) ? boardFormat(at, "HH:mm", zone) : formatDay(dayKey(at, zone));
  // The reader's clock throughout, its day too, never the board's zone's.
  if (isSameDay(at, now)) return format(at, "HH:mm");
  return formatDay(format(at, "yyyy-MM-dd"));
}
