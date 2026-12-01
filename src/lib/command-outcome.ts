/**
 * What a session reads of a command it handed over (AFK-276), in a module of
 * its own with no imports, so the stored card's answer (AFK-890) reads in the
 * same words wherever it is built — `rest.ts` is drawn in the browser too.
 * `tools/command.ts` owns the tool and re-exports these.
 */

/** What the human did, as the card resolves the parked call. */
export interface CommandOutcome {
  ran: boolean;
  note?: string;
}

/**
 * The result the session reads.
 *
 * `ran` is the whole of what it learns about the world, and `said` is the
 * whole of what it learns from the human — their own words, under their own
 * key, because `note` is steering everywhere else on this surface and a
 * session that has read a hundred of those should not have to work out which
 * kind this one is.
 *
 * The steering matters here more than most: a session that has just been told
 * its command ran knows nothing about what it did, and the failure mode this
 * guards against is one that carries on as though it had read the output.
 */
export function formatCommandOutcome(outcome: CommandOutcome): string {
  return JSON.stringify({
    ran: outcome.ran,
    ...(outcome.note ? { said: outcome.note } : {}),
    note: outcome.ran
      ? outcome.note
        ? "The user ran it. You did not see the terminal and never will: `said` is what they typed or pasted, which may not be all it printed, and says nothing for certain about whether it worked — verify the effect yourself before you rely on it."
        : "The user ran it. You did not see the terminal and never will, so nothing here says what it printed or whether it worked — verify the effect yourself before you rely on it."
      : "The user did not run it. Nothing changed. Do not assume it will be run later: re-plan, or ask.",
  });
}

/**
 * What the ops manager does with a command routed to it (AFK-7220), as its
 * answer's labels say them, each with its words in `other`. A forward is
 * the fourth move: it places the command in the user's Inbox itself.
 */
export const COMMAND_MOVES = {
  route: "Answered from a route",
  sourced: "Sourced a tool or identity",
  own: "Your own act",
} as const;

/**
 * How a held command's row records the ops manager's forward (AFK-7220): it
 * placed the command for the user, as a stored command of its own, so the
 * held row is settled with this rather than read as sent back to the Do.
 */
export const COMMAND_PLACED = "Placed for the user";

/**
 * Where a command routed to the ops manager stands (AFK-7220), as the
 * session reads it and its transcript draws it: still with the ops manager,
 * placed in the user's Inbox, or answered by one of its three moves.
 */
export type CommandRoute = "with_ops" | "placed" | "answered" | "sourced" | "own";

/** Which of the ops manager's moves an answer took (AFK-7220), and its words; words with no move label read as answered. */
export function commandMoveOf(answer: string): { route: Extract<CommandRoute, "answered" | "sourced" | "own">; answer?: string } {
  const moves = [
    ["answered", COMMAND_MOVES.route],
    ["sourced", COMMAND_MOVES.sourced],
    ["own", COMMAND_MOVES.own],
  ] as const;
  for (const [route, label] of moves) {
    if (answer === label) return { route };
    if (answer.startsWith(`${label}, `)) return { route, answer: answer.slice(label.length + 2).trim() };
  }
  return answer.trim() ? { route: "answered", answer: answer.trim() } : { route: "answered" };
}

const ROUTED_NOTES: Record<Exclude<CommandRoute, "placed" | "with_ops">, string> = {
  answered:
    "The ops manager ran or read this itself, from a route a session holds, so nothing reached the user and nothing of yours ran. What it showed is under `answer`: work from it, and verify yourself what your work rests on.",
  sourced:
    "The ops manager made what was missing (a declared tool, a machine identity or a Runbook entry), so nothing reached the user. `answer` says what it is and how you use it: do the act yourself with it, and ask again only where it does not reach.",
  own:
    "The ops manager judged this act your own, not the user's, so nothing reached the user. `answer` says how to do it, or what to prepare first (one script, a dry run on a throwaway copy) before asking again.",
};

/**
 * What the session reads of a command the ops manager settled or still
 * holds (AFK-7220). `parks` is a Do, which waits by parking; anyone else
 * waits by ending its turn.
 */
export function formatCommandRouted(
  outcome: { route: CommandRoute; answer?: string; why?: string },
  parks: boolean,
): string {
  const later = parks
    ? "Carry on with whatever does not need it; then park with wait_for"
    : "Carry on with whatever does not need it, then end your turn;";
  if (outcome.route === "placed") {
    return JSON.stringify({
      stored: true,
      placed: true,
      route: "placed",
      by: "the ops manager",
      ...(outcome.why ? { why: outcome.why } : {}),
      note: `The ops manager placed this command in the user's Inbox as a Command item from it, so the act is theirs. Nothing has run. ${parks ? `${later}({ sitting: true }), and whether they ran it, and any note, revives you.` : `${later} whether they ran it, and any note, reaches you as a message.`}`,
      withdraw: "If you find your own route before they answer, take it back with withdraw_questions, naming its title.",
    });
  }
  if (outcome.route === "with_ops") {
    return JSON.stringify({
      ran: false,
      route: "with_ops",
      note: `This command is with the ops manager, held for it: nothing reached the user, and nothing has run. ${parks ? `${later}({ role: true }), and its answer revives you.` : `${later} its answer reaches you as a message.`}`,
    });
  }
  return JSON.stringify({
    ran: false,
    route: outcome.route,
    answeredBy: "the ops manager",
    ...(outcome.answer ? { answer: outcome.answer } : {}),
    ...(outcome.why ? { why: outcome.why } : {}),
    note: ROUTED_NOTES[outcome.route],
  });
}

/** What a refusal for a missing `why_yours` or `tried` opens on (AFK-7220): the transcript reads the state from it. */
export const COMMAND_FIELDS_REFUSED = "request_command in a turn the user did not start needs";
