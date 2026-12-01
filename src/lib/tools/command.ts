import { z } from "zod";
import { getTodo } from "../store/bound/products";
import { onHub } from "../hub";
import { shellImage } from "../shell-pods/pods";
import type { RequestCommand, RequestCommandInput, Seat } from "../session-channels";
import { cappedText } from "./catalogue";
import { requireProduct } from "./product";
import { defTool, type HarnessTool } from "../harness-tool";
import { withVoice } from "./voice";
export type { RequestCommandInput } from "../session-channels";
export type { RequestCommandCall } from "../session-channels";
export type { RequestCommand } from "../session-channels";

export { formatCommandOutcome, formatCommandRouted, commandMoveOf, COMMAND_FIELDS_REFUSED, COMMAND_MOVES, COMMAND_PLACED, type CommandOutcome, type CommandRoute } from "../command-outcome";

/**
 * `request_command` (AFK-276) — the tool half.
 *
 * A session sometimes needs a command only the human can run: the secret it
 * takes is in their head, or the account it touches is theirs and not the
 * platform's. Reached from the sofa there was nowhere to run it, and the
 * session's only move was to describe the command and hope.
 *
 * So: the session hands over a command, and its card **places** it at a
 * prompt in the in-app terminal without running it. The human reads it, edits
 * it, fills in the part the agent must not see, and presses Enter — or does
 * not.
 *
 * Two promises hold this up, and both are the reason for the shapes below.
 *
 *  - **Placing never runs anything.** A newline would run it, so a command
 *    carrying one is refused here rather than stripped, and so is every other
 *    control character: an escape sequence placed at a prompt is a line editor
 *    instruction, and what it does next is a fact about a `.zshrc` this
 *    codebase does not own. `shell-host.ts` sends the text as a bracketed paste
 *    where the shell announced it can take one, which is a second lock on the
 *    same door — but the first one is this.
 *  - **The agent never sees the terminal.** The result says whether it ran and
 *    carries whatever the human chose to type beside that, and nothing else.
 *    The whole point is that what gets typed at that prompt is theirs.
 *
 * The call parks on the session's pending-permission slot, like
 * `ask_questions`, so the waiting badge, the bell and the phone push work
 * without any code of their own. That is in a turn the user started: in one
 * they did not, the command is stored as a card in their Inbox instead
 * (AFK-890), as a question has been since AFK-588, and the session parks or
 * ends its turn rather than holding a slot on it. `session-manager.ts` owns the parking,
 * `CommandCard.tsx` draws it, and `command-card.ts` holds the card's refusal,
 * routed question and stored note. This file holds the tool, its schema, caps
 * and description.
 */

/** The line the card leads on — what this command is for, not what it is. */
export const COMMAND_TITLE_MAX = 100;

/** The sentence under it: why the human is being asked rather than the agent. */
export const COMMAND_WHY_MAX = 400;

/** The step after the run (AFK-6414): one footer row, so the title's cap. */
export const COMMAND_THEN_MAX = COMMAND_TITLE_MAX;

/**
 * How long a command may be. Past p99 of anything a person would read off a
 * card before pressing Enter: a command this does not fit is one to put in a
 * script and ask for the script to be run.
 */
export const COMMAND_MAX = 1000;

/** The note the human sends back with Done or Didn't — as long as an option's. */
export const COMMAND_NOTE_MAX = 1000;

/**
 * What the agent reads before it calls (AFK-276, rewritten by AFK-297).
 *
 * It opens on what the tool cannot do. A session handed a command-shaped tool
 * reasons about the call as though it were the act, and the whole promise here
 * is that it is not; saying so first is also what stops a session treating a
 * placement as a result.
 */
export const REQUEST_COMMAND_DESCRIPTION = `This tool CANNOT RUN the command. It types the characters of \`command\` into the line buffer of a terminal the user is looking at, and stops; they read it, edit it, fill in the part you must not see, and press Enter themselves, or don't. So \`command\` is a DRAFT YOU ARE SHOWING A PERSON, not an act you are performing — reach for this exactly when the command needs something you do not have and they do: a secret only they hold, an account that is theirs, a confirmation that must be a person's. You will learn ONE thing back: whether they ran it, plus any note they typed. They may paste what it printed into that note, and that is the only way its output reaches you — so if the effect matters, verify it yourself afterwards by your own means. The step they take once it has run (where its output goes, what to paste back) goes in \`then\`, the one line the card keeps on screen while the command runs: NEVER in \`why\`, which the card hides once the terminal opens or the command is copied, nor in the title. Set \`paste_back\` where you need what it printed in the note, and the card asks for it once before Done; only for output with no secret in it, since the note reaches you and the transcript. Output carrying a secret, such as a kubeconfig or a token, goes where \`then\` says (a credential on Settings, say), never into the note. It is ONE RUN, AND NOTHING BEYOND IT: anything that needs judging (a plan's changes, a diff, what a check prints) you judge before you place the command, and you build the command to stop by itself where that judgment fails: a saved plan, say, applied only where its changes match a list you pinned. So the command never shows them a plan to compare, output to decide from or a prompt to answer, except a hidden prompt for a secret only they hold. Send ONE command per call, on one line: a newline or any other control character is refused, because placing must never run anything, and chaining with && to get round that gives them a line nobody can read before pressing Enter. Where the command takes a secret, PREFER a form that prompts for it (\`--value "$(read -rs v; echo "$v")"\`, \`--password-stdin\`) over one that takes it as an argument, which lands in their shell history and stays there. \`repo\` names a repo of this product to open the shell in — omit it for the product's workspace. \`cursor\` counts back from the END of the command, so a command ending \`--value ''\` sends \`cursor: 1\` to leave them between the quotes. Caps: title at most ${COMMAND_TITLE_MAX} characters, why at most ${COMMAND_WHY_MAX}, then at most ${COMMAND_THEN_MAX}, command at most ${COMMAND_MAX}. In a turn the user started, it blocks until they answer: send this call alone, never in parallel with another blocking tool. In a turn they did not start, give \`why_yours\` — the line of the accepted Ops policy that keeps this act for the user's own hand, or the wall that stands — and \`tried\` — what you found of routes 1 to 3 of the sourcing order; a call without both is refused, and the ops manager's own call needs neither. Where the product has an ops manager, the command goes to it first, as a \`hand\` question does: it answers from a route a session holds, sources what is missing (a declared tool, a machine identity, a Runbook entry) and answers with it, tells you the act is your own and what to prepare, or places the command in the user's Inbox itself. You read which, and send this call alone. Without an ops manager, the command goes straight to the user's Inbox. Either way nothing has run: what reaches you later (the ops manager's answer, or whether the user ran a placed command) comes as a message — a Do parks until it comes, an exploration, a pass or a role ends its turn.`;

/**
 * What a hub's sessions are told beside it (AFK-1124, ADR 0083): the
 * terminal the command lands in is the person's own, in a shell pod on the hub, which
 * holds only what they signed into there and reaches no Mac, so an act on a
 * Mac itself is done at the Mac. AFK-6289 added what the pod holds of a
 * product's repos and that nothing outlives it, after AFK-5514's commands
 * each relied on a repo or a file the pod did not have.
 */
export const REQUEST_COMMAND_ON_A_HUB = ` On this AFK the terminal is the user's own: it runs in a pod of theirs on the hub, with git, az, kubectl, helm, Terraform, gh, the OpenBao CLI, python3 and node, and only what they have signed into there (device-code sign-ins such as \`az login --use-device-code\`), and gone after an hour idle. \`repo\` brings only that repo into the pod, at \`~/<product slug>/<repo>\`; omit it and every repo of the product comes in, so a command that reads two repos omits \`repo\`. Each is a read-only checkout of main from the hub's own copy, with no remote, so nothing pushes from it, and the pod holds no GitHub credential or SSH key, so nothing clones from GitHub there either: a repo reaches the pod only by being brought in this way. The home is in memory, so a file, a clone or a sign-in one command made is gone once the pod idles out, and the person runs commands in whatever order they take them, hours apart: no command relies on what an earlier one left. A card goes into the user's terminal already open at its place, its product and repo, when that terminal is at an empty prompt, so it may find an earlier card's working directory and variables there, but it never relies on them, since the user answers cards in any order and their terminals close after an hour idle. Steps that depend on each other go in one script, landed in the product's repo and placed as one command, which makes whatever state it needs and stops at the first step that fails. The terminal reaches no Mac: an act on a Mac itself (the Apple ID, launchd) is not one to place here — say what to do at the Mac with \`ask_questions\` instead.`;

/**
 * What sessions are told instead on a hub with no image for terminals
 * (AFK-8592, ADR 0083): the person has no terminal there, so a card's
 * command is copied and run on their own computer, as the card says.
 */
export const REQUEST_COMMAND_ON_A_HUB_WITHOUT_TERMINALS = ` On this AFK the user has no terminal on the hub: they copy the command and run it in a terminal on their own computer, which afk knows nothing about. No repo is brought in and none of the hub's tools are there, so \`repo\` only names where the command belongs, and a command that needs a repo's files or a tool says how to get them rather than assuming that computer has them.`;

/**
 * The kube contexts every person's terminal holds (AFK-4805), as the hub's chart
 * names them from `shells.kubeconfig`: none where it declares none.
 */
export function shellContexts(): string[] {
  return (process.env.AFK_SHELL_CONTEXTS ?? "")
    .split(",")
    .map((c) => c.trim())
    .filter(Boolean);
}

/** What a hub's sessions are told of those contexts, so a card asks for no setup command before kubectl. */
export function requestCommandContexts(contexts: string[]): string {
  if (contexts.length === 0) return "";
  const named = contexts.map((c) => `\`${c}\``);
  const list = named.length === 1 ? named[0] : `${named.slice(0, -1).join(", ")} and ${named[named.length - 1]}`;
  return ` Its kubectl already holds this installation's kube ${contexts.length === 1 ? "context" : "contexts"}, ${list}, so a card runs \`kubectl --context ${contexts[0]} …\` with no setup command before it: the person's first kubectl call in a shell with no sign-in shows them a device code on the terminal and signs them in, for every context and for \`az\`, until the shell idles out.`;
}

/**
 * The description a session is given: a Mac's, or a hub's with the person's
 * terminal said, or that they have none where the hub has no image for one.
 */
export function requestCommandDescription(hub: boolean, contexts: string[] = shellContexts(), terminals: boolean = shellImage() !== null): string {
  if (!hub) return REQUEST_COMMAND_DESCRIPTION;
  if (!terminals) return REQUEST_COMMAND_DESCRIPTION + REQUEST_COMMAND_ON_A_HUB_WITHOUT_TERMINALS;
  return REQUEST_COMMAND_DESCRIPTION + REQUEST_COMMAND_ON_A_HUB + requestCommandContexts(contexts);
}

export const requestCommandSchema = {
  title: cappedText("a title", COMMAND_TITLE_MAX)
    .trim()
    .min(1)
    .describe("What this command achieves, in a few words — the card's headline"),
  why: cappedText("a why", COMMAND_WHY_MAX)
    .trim()
    .min(1)
    .describe("One line on why you cannot run it yourself — what you need from them that you do not have. Hidden once the terminal opens, so never the step after the run: that is `then`"),
  command: cappedText("a command", COMMAND_MAX)
    .trim()
    .min(1)
    .describe("The command, exactly as it should arrive at the prompt — one line, one command"),
  repo: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe("The repo to open the shell in, by name — omit for the product's workspace"),
  cursor: z
    .number()
    .int()
    .min(0)
    .optional()
    .describe("Where to leave the cursor, counted back from the END of the command — 0 or absent leaves it at the end"),
  why_yours: cappedText("a why_yours", COMMAND_WHY_MAX)
    .trim()
    .min(1)
    .optional()
    .describe("In a turn the user did not start: the line of the accepted Ops policy that keeps this act for the user's own hand, or the wall that stands"),
  tried: cappedText("a tried", COMMAND_WHY_MAX)
    .trim()
    .min(1)
    .optional()
    .describe("In a turn the user did not start: what you found of routes 1 to 3 of the sourcing order — a key you hold, a machine identity, a token the user grants"),
  then: cappedText("a then", COMMAND_THEN_MAX)
    .trim()
    .min(1)
    .optional()
    .describe("One line on what they do once it has run — where its output goes, what to paste back. The card keeps it on screen while the command runs, so this, never `why` or the title, is where that step goes"),
  paste_back: z
    .boolean()
    .optional()
    .describe("true where you need what it printed pasted into the note: Done asks for it once. Only for output with no secret in it, since the note reaches you and the transcript"),
};

/**
 * The rules the schema's shape cannot carry.
 *
 * The control-character sweep is the promise, so it is spelled out rather than
 * folded into a regex the caller has to guess at: a rejection that names the
 * character and its position is one a session can fix in a single retry, and
 * one that says "invalid command" is two.
 */
export function validateRequestCommand(input: RequestCommandInput): void {
  const bad = [...input.command].findIndex((c) => /\p{Cc}/u.test(c));
  if (bad >= 0) {
    const code = input.command.codePointAt(bad)!;
    const named =
      code === 0x0a ? "a newline" : code === 0x0d ? "a carriage return" : code === 0x09 ? "a tab" : `\\x${code.toString(16).padStart(2, "0")}`;
    throw new Error(
      `the command contains ${named} at position ${bad} — this card places a command at a prompt and must never run one, ` +
        `so a control character is refused rather than stripped. Send one command on one line; if it needs several, ask for a script to be run.`,
    );
  }
  if (input.cursor !== undefined && input.cursor > input.command.length) {
    throw new Error(
      `cursor is ${input.cursor} but the command is ${input.command.length} characters — it counts back from the end, so it cannot be longer than the command`,
    );
  }
}

/**
 * `request_command` (AFK-276), the same shape of thing as `ask_questions` —
 * a session blocking on a human — and gated the same way: no callback, no surface to answer it on, no tool. An outside
 * session on the HTTP MCP route must not be handed a card nobody can see.
 *
 * The description carries three things the schema cannot, and each of
 * them is a failure this tool would otherwise produce:
 *
 *  - **It will never see the output.** A session told only "the user ran
 *    it" will carry on as though it had read a result, because every other
 *    tool it has ever called handed one back.
 *  - **One command per call.** A newline is refused, so the shape a
 *    session reaches for next is `a && b && c` — which is one line and
 *    one command, but also one thing a human cannot read before pressing
 *    Enter, which is the whole point of the card.
 *  - **Prefer prompting for a secret.** `--value $(read -s)` beats
 *    `--value hunter2`, because the argument lands in shell history and
 *    stays there. Guidance, not enforcement: the platform cannot tell a
 *    secret from a flag, and a wall it guessed at would refuse the
 *    commands that are fine and miss the ones that are not.
 */
export function requestCommandTools({ productId, todoId }: Seat, command: RequestCommand): HarnessTool[] {
  return [
    defTool(
      "request_command",
      requestCommandDescription(onHub()),
      requestCommandSchema,
      async (input) => {
        const call = input as RequestCommandInput;
        validateRequestCommand(call);
        if (call.repo) {
          const product = await requireProduct(productId);
          if (!product.repos.some((r) => r.name === call.repo)) {
            throw new Error(
              `${product.name} has no repo "${call.repo}" — the repos are ${product.repos.map((r) => r.name).join(", ") || "none"}, and omitting repo opens the shell in the workspace`,
            );
          }
        }
        const answer = await command({
          ...call,
          productId,
          // What the tab and the banner name. An exploration has no
          // todo, and the banner says so rather than inventing one.
          ref: (todoId ? (await getTodo(todoId))?.ref : null) ?? null,
        });
        // The words a person reads beside the command (AFK-7231): chains, and an Inbox item called a card.
        return withVoice(answer, [call.title, call.why, call.why_yours, call.tried, call.then].map((text) => ({ text })), "command");
      },
    ),
  ];
}
