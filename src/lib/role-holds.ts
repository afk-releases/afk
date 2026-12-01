import { claimQuestionHolds, fireRoleHold, openRoleHolds, unclaimQuestionHolds } from "./store/bound/role-holds";
import { landedOfRef } from "./store/bound/landings";
import { getProduct, getTodo } from "./store/bound/products";
import { getSession } from "./store/bound/sessions";
import type { RoleHold, RoleHoldEvent } from "./store/role-holds";
import type { RoleWords } from "./store/do-messages";
import type { Todo } from "./domain/todos";
import { readDeliveryWait } from "./delivery-wait";
import { holdLabel, owedWords } from "./stored-hold-words";
import { holdDueTask, holdLapsedTask, withQuestionHolds, type HoldWordsRow, type PlatformText } from "./wakes";
import { formatDay } from "./scheduled";
import type { ClockSpec } from "./clock";
import { log } from "./log";

/**
 * A standing role's stored holds (AFK-11121): each line a role owes at an
 * event afk records, kept by `store_hold` in place of a line every wake of
 * the role reads in its documents. Once a minute the sweep reads each hold
 * not yet told against its event, and where it has come, or can no longer
 * come, marks the hold told and saves its words for the role in one
 * transaction (`fireRoleHold`), then says them through `tellRole`'s door:
 * told to a live session of the role, else woken with them, titled by the
 * hold's own event. From there they are a role's saved words, told again
 * only where their wake never came up (`role-words.ts`, Verification
 * standard rule 2.17). A hold keyed to a Do's question is no clock's: it
 * goes in front of that question's own route to the role
 * (`questionHoldsFor`), and lapses here only once its todo closes.
 */

/** The sweep's grain, as the owed words sweep's. */
export const ROLE_HOLDS_SWEEP_MS = 60 * 1000;

/** What the sweep reads and says through: the platform's own, or a test's. */
export interface HoldWorld {
  todo: (ref: string) => Promise<Todo | null>;
  landed: (productId: string, ref: string) => Promise<boolean>;
  /** Whether the newest delivery to the target carries the commit, as a delivery wait reads it, or why it never can. */
  delivered: (productId: string, event: Extract<RoleHoldEvent, { kind: "delivery" }>) => Promise<"met" | "waiting" | { unread: string }>;
  say: (words: RoleWords) => Promise<unknown>;
}

export const platformHoldWorld: HoldWorld = {
  todo: getTodo,
  landed: async (productId, ref) => (await landedOfRef(productId, ref)).length > 0,
  delivered: async (productId, event) => {
    const product = await getProduct(productId);
    if (!product) return { unread: "its product is gone" };
    const read = await readDeliveryWait(product, event);
    return read.state === "unread" ? { unread: read.why } : read.state;
  },
  say: async (words) => {
    const { sayRoleWords } = await import("./role-words");
    return await sayRoleWords(words);
  },
};

/** Whether a hold is told now: due at its event, lapsed with why, or neither yet. */
export type HoldVerdict = { as: "due" } | { as: "lapsed"; why: string } | null;

/** The UTC day a moment falls on, as a hold's day and cut are written. */
const utcDay = (at: Date) => at.toISOString().slice(0, 10);

/** Where one hold stands at `now`. */
export async function holdVerdict(hold: RoleHold, now: Date, world: HoldWorld): Promise<HoldVerdict> {
  const verdict = await eventVerdict(hold, now, world);
  if (verdict) return verdict;
  if (hold.cut && hold.cut < utcDay(now)) return { as: "lapsed", why: `its cut, ${formatDay(hold.cut)}, has passed without it` };
  return null;
}

/** A date hold: due once its UTC day has begun. */
async function dateVerdict(e: Extract<RoleHoldEvent, { kind: "date" }>, now: Date): Promise<HoldVerdict> {
  return e.day <= utcDay(now) ? { as: "due" } : null;
}

/** A delivery hold: due once the target carries the commit, lapsed where that can no longer be read. */
async function deliveryVerdict(hold: RoleHold, e: Extract<RoleHoldEvent, { kind: "delivery" }>, world: HoldWorld): Promise<HoldVerdict> {
  const read = await world.delivered(hold.productId, e);
  if (read === "met") return { as: "due" };
  return typeof read === "object" ? { as: "lapsed", why: `that can no longer be read: ${read.unread}` } : null;
}

/** Why a closed todo's hold lapsed, for an event its close didn't meet. */
function closedWhy(kind: TodoEventKind, todo: Todo): string {
  if (todo.outcome === "wont_do") return `${todo.ref} closed as won't do`;
  return kind === "lands" ? `${todo.ref} closed with nothing landed` : `${todo.ref} closed before its Do asked you anything`;
}

/** Whether a closed todo's close is the event itself: an ask's close, whatever its outcome, or a todo closing done. */
const closeMeets = (kind: TodoEventKind, todo: Todo) => kind === "ask_closes" || (kind === "closes" && todo.outcome === "done");

type TodoEventKind = Exclude<RoleHoldEvent["kind"], "date" | "delivery">;

/** A hold on a todo: due at its close, its landing or never by the clock (a question), lapsed where its close ends the wait. */
async function todoVerdict(e: Extract<RoleHoldEvent, { todo: string }>, world: HoldWorld): Promise<HoldVerdict> {
  const todo = await world.todo(e.todo);
  if (!todo) return { as: "lapsed", why: `${e.todo} names no todo` };
  if (e.kind === "lands" && (await world.landed(todo.productId, todo.ref))) return { as: "due" };
  if (todo.state !== "closed") return null;
  return closeMeets(e.kind, todo) ? { as: "due" } : { as: "lapsed", why: closedWhy(e.kind, todo) };
}

/** Where a hold's own event stands, by its kind. */
async function eventVerdict(hold: RoleHold, now: Date, world: HoldWorld): Promise<HoldVerdict> {
  const e = hold.event;
  if (e.kind === "date") return await dateVerdict(e, now);
  if (e.kind === "delivery") return await deliveryVerdict(hold, e, world);
  return await todoVerdict(e, world);
}

const wordsRow = (hold: Pick<RoleHold, "line" | "event">): HoldWordsRow => ({ line: hold.line, owed: owedWords(hold.event) });

/** Tell each hold whose event came or can no longer come, once: how many were told. */
export async function sweepRoleHolds(now = new Date(), world: HoldWorld = platformHoldWorld): Promise<number> {
  let told = 0;
  for (const hold of await openRoleHolds()) {
    try {
      const verdict = await holdVerdict(hold, now, world);
      if (!verdict) continue;
      const message = verdict.as === "due" ? holdDueTask(wordsRow(hold)) : holdLapsedTask({ ...wordsRow(hold), why: verdict.why });
      const words = await fireRoleHold(hold.id, verdict.as, {
        key: `stored-hold:${hold.id}`,
        message,
        event: { type: verdict.as === "due" ? "hold_due" : "hold_lapsed", payload: { hold: hold.id, line: hold.line, event: hold.event } },
        wakeLabel: holdLabel(hold, verdict.as),
      });
      if (!words) continue;
      told++;
      log.info("role-holds", `${hold.job}'s hold ${hold.id} on ${hold.productId} is ${verdict.as === "due" ? "due" : `lapsed (${verdict.why})`}`);
      // Saved before it is said: where the say fails, the owed words sweep says them.
      await world.say(words);
    } catch (e) {
      log.error("role-holds", `could not tell ${hold.job}'s hold ${hold.id} on ${hold.productId}`, e);
    }
  }
  return told;
}

/** Whether a session is the Do on the todo `todoRef` names. */
async function isDoOn(sessionId: string, todoRef: string): Promise<boolean> {
  const asker = await getSession(sessionId);
  if (asker?.job !== "do") return false;
  if (asker.altitude !== "todo") return false;
  return (await getTodo(asker.attachId))?.ref === todoRef;
}

/**
 * The holds a role stored for a Do's questions, claimed as told where the
 * asker is the Do on `todoRef` (AFK-11121), for the route to put in front of
 * that batch; with `untell`, which puts them back where the batch never
 * reaches the role. None for any other asker.
 */
export async function questionHoldsFor(
  to: { productId: string; job: string },
  askerId: string,
  todoRef: string,
): Promise<{ holds: HoldWordsRow[]; untell: () => Promise<void> }> {
  const none = { holds: [], untell: async () => {} };
  if (!(await isDoOn(askerId, todoRef))) return none;
  const claimed = await claimQuestionHolds(to, todoRef);
  if (claimed.length === 0) return none;
  log.info("role-holds", `${to.job}'s question holds ${claimed.map((h) => h.id).join(", ")} on ${to.productId} go in front of ${todoRef}'s questions`);
  return { holds: claimed.map(wordsRow), untell: async () => await unclaimQuestionHolds(claimed.map((h) => h.id)) };
}

/**
 * Say a Do's questions to a role with the role's question holds for that
 * todo in front of them (AFK-11121): `say` takes the words, and where it
 * throws or `heard` reads its result as reaching nobody, the claimed holds
 * go back, untold.
 */
export async function sayWithQuestionHolds<R>(
  asked: { to: { productId: string; job: string }; askerId: string; todoRef: string; message: PlatformText; heard: (r: R) => boolean },
  say: (said: PlatformText) => Promise<R>,
): Promise<R> {
  const { to, askerId, todoRef, message, heard } = asked;
  const held = await questionHoldsFor(to, askerId, todoRef);
  try {
    const r = await say(withQuestionHolds(held.holds, message));
    if (!heard(r)) await held.untell();
    return r;
  } catch (e) {
    await held.untell();
    throw e;
  }
}

export const roleHoldsClock: ClockSpec = {
  name: "stored holds sweep",
  // Carries an act a role stored for an event, so it still wakes on the tier (AFK-2459).
  carriesActs: true,
  everyMs: ROLE_HOLDS_SWEEP_MS,
  tick: (now) => sweepRoleHolds(now),
};
