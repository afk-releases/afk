import { getTodo } from "./store/bound/products";
import { closeAskByCheck, setTodoState } from "./store/bound/todo-writes";
import { type Actor } from "./domain/jobs";
import { BY_PLATFORM, byPerson, bySession, type Todo, type TodoActor } from "./domain/todos";
import { gatedClose, isFixedCheck } from "./holds";
import { AskTickRefused, answersOf, firstUnanswered, sayAnswers, takesAnswers } from "./domain/ask-ticks";
import { saveDoneAnswers } from "./ask-answers";
import { recordDecision } from "./approvals";
import { nudgeTick } from "./ready-sweep";
import { settingsWriteMade } from "./settings-click-op";
import {
  answeredLine,
  anywayLine,
  liftedLine,
  notYetLine,
  runFixedCheck,
  type AskCheckWorld,
  type CheckResult,
  type FixedCheck,
} from "./ask-check-sweep";

/**
 * Done never bypasses the check (AFK-684, the plan's Decided 6 and 17).
 * Closing an ask done, from any route — the pane's Done, ⋯ Done, a PATCH, a
 * bulk close, `close_todo` — runs its fixed check first, on the server:
 *
 * - **it passes:** the ask closes with the check's dated line, and the ready
 *   sweep is nudged so the work it held starts now, without the close
 *   waiting on it (AFK-3727);
 * - **it does not:** the ask stays open, and the refusal says what the check
 *   found (the pane's *Not there yet*);
 * - **it cannot run** (az signed out, the vault unreachable): the ask stays
 *   open and the refusal says why. Only the user may then close it anyway,
 *   a second, deliberate press, which writes a dated line saying the check
 *   could not run, so afk's own fault never holds them;
 * - **it has no fixed check** (one the ops manager checks, or none): it closes
 *   on Done.
 *
 * A click op on afk's own Settings (AFK-10224) has no check of its own: it
 * closes done only once the store holds what its write writes, whoever
 * presses, *Close anyway* included.
 *
 * An ask whose steps take answers (AFK-10867) has no check: Done first saves
 * the answers the pane still holds for steps not yet ticked, as ticks by
 * the presser, and refuses, naming the step, while any field is unanswered
 * or an answer fails. Otherwise it closes with each answer on its closing
 * line, and Audit records one *Answers* decision. A click op's run, which
 * does the act itself, closes it as before: its result is what the work
 * reads (decision 13).
 *
 * Won't do is never gated: closing an ask that way starts nothing, since
 * the work needs it done.
 *
 * The check is bounded (AFK-4712): an `az` call is allowed a minute and a
 * provider's probe 20 s, past the 15 s the hub's door gives a request, so
 * one that hasn't answered within `CHECK_BOUND.ms` is a check that cannot
 * run, said in words, and the ask stays open. The ask-check sweep runs the
 * same check unbounded every five minutes, so a slow vault still closes it.
 */

/** Why a click op on afk's own Settings stays open: its change isn't on Settings yet. */
export const SETTINGS_NOT_MADE = "afk's Settings doesn't hold this change yet: once it's approved, the approver's browser makes it with Make the change.";

/** Why a close was refused: the check found it not done, or could not say; on an answer refused or missing, the step and field it names (AFK-11610), so the pane says it under that field. */
export type AskCloseRefusal = { outcome: "not_yet" | "cannot_check"; message: string; step?: number; field?: string };

export type AskCloseResult = { closed: true; todo: Todo } | ({ closed: false } & AskCloseRefusal);

/** What closing needs of the world beyond the store — the suite scripts it. */
export interface AskCloseWorld {
  check?: Pick<AskCheckWorld, "run" | "probe">;
  /** The work the ask held may start now. */
  lifted: () => void | Promise<void>;
  /** Done has read an answered ask's steps and ticks and is about to close on them (AFK-10867): the suite moves them here. */
  decided?: () => void | Promise<void>;
}

const platformClose: AskCloseWorld = { lifted: () => nudgeTick() };

/** How long a close waits on an ask's fixed check, well inside the door's 15 s; the suite shortens it. */
export const CHECK_BOUND = { ms: 8_000 };

/** The check, or a check that cannot run once the bound passes first. */
async function boundedCheck(todo: Todo, check: FixedCheck, world: AskCloseWorld["check"]): Promise<CheckResult | { late: string }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<{ late: string }>((resolve) => {
    const seconds = Math.round(CHECK_BOUND.ms / 1000);
    timer = setTimeout(() => resolve({ late: `it didn't answer within ${seconds} second${seconds === 1 ? "" : "s"}` }), CHECK_BOUND.ms);
  });
  try {
    return await Promise.race([runFixedCheck(todo, check, world), late]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Close a todo done through its ask's check. A todo that is not a gated ask
 * closes as any todo does. `anyway` is the user's Close anyway, which closes
 * an ask whose check cannot run, and nothing else: one whose check runs and
 * fails stays open whoever presses.
 */
export async function closeDone(
  idOrRef: string,
  opts: {
    anyway?: boolean;
    world?: AskCloseWorld;
    now?: Date;
    via?: "done" | "paste";
    /** Who is closing it, recorded on it for the Inbox's History (AFK-790): 'user' or a session's id. */
    by?: string | null;
    /** The person closing it (AFK-1036), where a person is. */
    person?: Actor | null;
    /** The answers the pane holds for steps not yet ticked, by step number (AFK-10867). */
    answers?: Record<string, unknown>;
  } = {},
): Promise<AskCloseResult> {
  const world = opts.world ?? platformClose;
  // Who closes it, as its history records it (AFK-3142): the person, a
  // session by its id, afk's own check, or nobody known for a bare 'user'.
  const by = opts.person ? byPerson(opts.person) : opts.by === "check" ? BY_PLATFORM : opts.by && opts.by !== "user" ? bySession(opts.by) : null;
  const todo = await getTodo(idOrRef);
  if (!todo) throw new Error(`no todo ${idOrRef}`);
  // A click op on afk's own Settings closes done only once the store holds what its write writes (AFK-10224).
  const settings = todo.state === "open" ? todo.clickOp?.settings : null;
  if (settings && !(await settingsWriteMade(settings))) return { closed: false, outcome: "not_yet", message: SETTINGS_NOT_MADE };
  if (heldToAnswers(todo, opts)) return await closeAnswered(todo, by, world, opts);
  const check = todo.holdCheck;
  if (!gatedClose(todo) || !isFixedCheck(check)) {
    const closed = (await setTodoState(by, todo.id, "closed", "done", opts.by ?? null, opts.person ?? null))!;
    if (todo.hold === "ask" && todo.state === "open") await world.lifted();
    return { closed: true, todo: closed };
  }
  const result = await boundedCheck(todo, check, world.check);
  const now = opts.now ?? new Date();
  let line: string;
  if ("late" in result) {
    if (!opts.anyway) {
      return {
        closed: false,
        outcome: "cannot_check",
        message: `afk couldn't run this ask's check: ${result.late}. afk tries it again within five minutes.`,
      };
    }
    line = anywayLine(result.late, now);
  } else if ("error" in result) {
    if (!opts.anyway) {
      return { closed: false, outcome: "cannot_check", message: `afk couldn't run this ask's check: ${result.error.replace(/\.$/, "")}.` };
    }
    line = anywayLine(result.error, now);
  } else if (!result.passed) {
    return { closed: false, outcome: "not_yet", message: notYetLine(check, result.refused) };
  } else {
    line = liftedLine(check, now, opts.via ?? "done");
  }
  // Lands only while it is still this open ask with this check (AFK-654):
  // one closed, handed back or re-checked meanwhile is read as it now is.
  if (!(await closeAskByCheck(by, todo.id, line, check, { closedBy: opts.by ?? "check", person: opts.person ?? null }))) {
    const fresh = (await getTodo(todo.id))!;
    if (fresh.state === "closed") return { closed: true, todo: fresh };
    return await closeDone(todo.id, opts);
  }
  await world.lifted();
  return { closed: true, todo: (await getTodo(todo.id))! };
}

/**
 * Whether a close is held to an ask's answers (AFK-10867): an open ask
 * whose steps take any, unless a click op's run is closing it, since afk
 * did the act and its run is what the work reads (decision 13).
 */
function heldToAnswers(todo: Todo, opts: { by?: string | null; person?: Actor | null }): boolean {
  if (!isOpenAsk(todo)) return false;
  return takesAnswers(todo) && !isClickOpRun(todo, opts);
}

function isOpenAsk(todo: Todo): boolean {
  return todo.hold === "ask" && todo.state === "open";
}

/** A click op's run closing its ask: no person, and not a person's route. */
function isClickOpRun(todo: Todo, opts: { by?: string | null; person?: Actor | null }): boolean {
  if (todo.clickOp === null || opts.person) return false;
  return opts.by !== "user";
}

/** The step and field a refusal names (AFK-11610), where it names both, so the pane says it under that field. */
export function refusedAt(r: { step?: number; field?: string | null }): { step?: number; field?: string } {
  return r.step && r.field ? { step: r.step, field: r.field } : {};
}

/** The pane's unticked answers saved as the presser's ticks, or the refusal of the first that fails. */
async function withDrafts(todo: Todo, opts: { person?: Actor | null; answers?: Record<string, unknown> }): Promise<{ todo: Todo } | { refused: AskCloseRefusal }> {
  if (!opts.answers || Object.keys(opts.answers).length === 0) return { todo };
  try {
    return { todo: await saveDoneAnswers(todo, opts.answers, opts.person ?? null) };
  } catch (err) {
    if (err instanceof AskTickRefused && err.status === 400) return { refused: { outcome: "not_yet", message: err.message, ...refusedAt(err) } };
    throw err;
  }
}

/** Done on an ask whose steps take answers (AFK-10867): the pane's answers saved, every field answered, then closed with them. */
async function closeAnswered(
  todo: Todo,
  by: TodoActor | null,
  world: AskCloseWorld,
  opts: { now?: Date; by?: string | null; person?: Actor | null; answers?: Record<string, unknown> },
): Promise<AskCloseResult> {
  const saved = await withDrafts(todo, opts);
  if ("refused" in saved) return { closed: false, ...saved.refused };
  const fresh = saved.todo;
  const missing = firstUnanswered(fresh);
  if (missing) return { closed: false, outcome: "not_yet", message: `Step ${missing.step} has no answer for ${missing.label} yet.`, step: missing.step, field: missing.name };
  const answers = sayAnswers(answersOf(fresh));
  await world.decided?.();
  // Closed only while the steps and ticks are the ones read above, so a rewrite or an untick meanwhile leaves it open.
  const held = { steps: fresh.askSteps, ticks: fresh.askTicks };
  if (!(await closeAskByCheck(by, fresh.id, answeredLine(answers, opts.now ?? new Date()), fresh.holdCheck, { closedBy: opts.by ?? "user", person: opts.person ?? null, held }))) {
    return await raced(fresh.id);
  }
  if (opts.person) {
    await recordDecision({ person: opts.person, kind: "answer", what: `Answered ${fresh.ref}: ${answers}`, scope: { kind: "product", id: fresh.productId }, on: fresh.ref });
  }
  await world.lifted();
  return { closed: true, todo: (await getTodo(fresh.id))! };
}

/** An answered ask whose close lost a race: closed meanwhile, or changed under the press. */
async function raced(id: string): Promise<AskCloseResult> {
  const now = (await getTodo(id))!;
  if (now.state === "closed") return { closed: true, todo: now };
  return { closed: false, outcome: "not_yet", message: `${now.ref} changed while it was closing: look at its steps again.` };
}

/** A refusal as one sentence, for a route or a tool that can only say no. */
export function sayRefusal(ref: string, refusal: AskCloseRefusal): string {
  return refusal.outcome === "not_yet"
    ? `${ref} is still open — not there yet: ${refusal.message}`
    : `${ref} is still open — ${refusal.message} Only the user can close it anyway, from its pane.`;
}
