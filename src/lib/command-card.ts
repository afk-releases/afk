import { COMMAND_FIELDS_REFUSED, COMMAND_MOVES } from "./command-outcome";
import type { StoredCommand } from "./domain/cards";
import type { AskQuestionSpec } from "./question-types";
import type { RequestCommandCall, RequestCommandInput } from "./session-channels";

/**
 * What the line's logic does with a `request_command` call (AFK-890,
 * AFK-7220), below the tool (AFK-8887): the refusal an off-turn call meets
 * without its fields, the question the ops manager is routed, and what the
 * session reads once the command is stored as a card. `tools/command.ts`
 * owns the tool, its shapes and its description.
 */

/**
 * The refusal an off-turn command gets without both fields (AFK-7220),
 * naming each one missing; null where both are there. A session holding the
 * schema from before the fields reads them named here, and nothing is
 * stored, so the call can be made again with them.
 */
export function commandFieldsRefusal(input: Pick<RequestCommandInput, "why_yours" | "tried">): string | null {
  const missing = [!input.why_yours?.trim() ? "why_yours" : null, !input.tried?.trim() ? "tried" : null].filter((f) => f !== null);
  if (missing.length === 0) return null;
  return (
    `${COMMAND_FIELDS_REFUSED} why_yours and tried, and this call has no ${missing.join(" and no ")}. ` +
    "why_yours is the line of the accepted Ops policy that keeps this act for the user's own hand, or the wall that stands; tried is what you found of routes 1 to 3 of the sourcing order. " +
    "Nothing was stored or sent. Where you can name neither, the act is not the user's: drive it yourself, by whichever route reaches it, or ask the ops manager (ask_questions, kind ops) for one."
  );
}

/**
 * An off-turn command as the question the ops manager is routed (AFK-7220):
 * its title as the question, the ops manager's three answers as the options,
 * none recommended since nothing is premised on them, and the call itself,
 * which a forward places for the user as a stored command.
 */
export function commandQuestion(call: RequestCommandCall): AskQuestionSpec {
  return {
    question: call.title,
    kind: "ops",
    options: [
      { label: COMMAND_MOVES.route, description: "You ran or read it yourself with a key or tool a session holds: put what it showed in other." },
      { label: COMMAND_MOVES.sourced, description: "You made what was missing (a declared tool, a machine identity, a Runbook entry): say in other what it is and how the asker uses it." },
      { label: COMMAND_MOVES.own, description: "The asker can do this itself, or should prepare it first (one script, a dry run on a throwaway copy): say in other how." },
    ],
    command: storedCommandOf(call),
  };
}

/** The command as a stored row and the routed question carry it (AFK-890, AFK-7220). */
export function storedCommandOf(call: RequestCommandCall): StoredCommand {
  return {
    title: call.title,
    why: call.why,
    command: call.command,
    ...(call.repo ? { repo: call.repo } : {}),
    ...(call.cursor ? { cursor: call.cursor } : {}),
    productId: call.productId,
    ref: call.ref,
    ...(call.why_yours ? { whyYours: call.why_yours } : {}),
    ...(call.tried ? { tried: call.tried } : {}),
    ...(call.then ? { then: call.then } : {}),
    ...(call.paste_back ? { pasteBack: true } : {}),
  };
}

const STORED_COMMAND =
  "The user is not in this turn, so this command sits in their Inbox as a stored card instead of blocking this session. Nothing has run.";

/** Said for a call through afk-tool (AFK-7504), stored whoever is here. */
const COMMAND_STORED_COMMAND =
  "A call through afk-tool can't hold a live card, so this command waits as a stored card: a person in this conversation answers it in this session's panel, and otherwise it waits in the user's Inbox. Nothing has run.";

/**
 * The same card stored from a turn the user started, once it had sat open
 * with nobody watching (AFK-893): they stepped away, they did not decline.
 */
export const STEPPED_AWAY_COMMAND =
  "The user stepped away: this command's card sat open with nobody watching, so it now sits in their Inbox as a stored card instead of blocking this session. They have not declined it, and nothing has run.";

/**
 * What the session reads where the user is not in its turn (AFK-890): the
 * command is stored as a card, nothing has run, and Done or Didn't reaches it
 * later in `formatCommandOutcome`'s words. `parks` is a Do, which waits by
 * parking; anyone else waits by ending its turn.
 */
export function formatCommandStored(id: string, parks: boolean, away = false, command = false): string {
  const lead = away ? STEPPED_AWAY_COMMAND : command ? COMMAND_STORED_COMMAND : STORED_COMMAND;
  return JSON.stringify({
    stored: true,
    id,
    note: parks
      ? `${lead} Carry on with whatever does not need it; then park with wait_for({ sitting: true }), and their answer — whether they ran it, and any note — revives you. A turn that ends without parking is parked for you.`
      : `${lead} Carry on with whatever does not need it, then end your turn; their answer — whether they ran it, and any note — reaches you as a message, reviving this session if it has ended.`,
    withdraw: "If you find your own route before they answer, take it back with withdraw_questions, naming this id.",
  });
}
