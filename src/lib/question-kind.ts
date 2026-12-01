import { homedir } from "node:os";
import { type Product } from "./domain/products";
import { QUESTION_KIND_MEANING, QUESTION_KINDS, type QuestionKind } from "./domain/sessions";
import { minimalLaunchReady } from "./shell-env";
import { mapModel } from "./account-token";
import { isScriptedProvider, type Account } from "./domain/clients";
import type { ClassifierCost, ModelUsageBlob } from "./domain/spend";
import { log } from "./log";

/**
 * The classifier backstop for a question's `kind` (AFK-339): what the route
 * asks (`classifyKind`) when a Do leaves an `ask_questions` question unmarked,
 * built in `todo-kind.ts`'s idiom and for the same reason its header gives —
 * a bare `query()` with a string prompt, one turn and no tools spawns a CLI,
 * answers, exits, and writes to neither `sessions` nor `session_events`. It
 * is a function call, not a mode: classifying a question is not work anyone
 * should be able to open, and a role must never appear to be answering one
 * because the platform asked what it was about.
 *
 * Unlike `todo-kind.ts`, there is no settle-and-queue here. A todo's body is
 * edited by a human or a session mid-thought and is worth debouncing; a
 * question is asked once, and the route needs its kind at the moment its
 * role rung decides where the batch goes (`route-policy.ts`'s `classify`
 * hop) — so this is called directly, awaited, in the one place that needs
 * the answer, and only once the batch reaches that rung.
 */

/**
 * Haiku. Unlike `todo-kind.ts`'s Sonnet, this one is not a close call the
 * argument had to decide: the route's role rung is on the path of every unmarked
 * question a Do asks on a product with roles, so the tier that answers in
 * seconds rather than tens of seconds is the one that keeps a card's
 * one-minute median wait intact. A failed or implausible classification
 * falls back to the product manager, which forwards what is not its own — so
 * a wrong guess here costs one extra hop, not a stuck question.
 */
export const QUESTION_KIND_MODEL = "haiku";

/** A question over this is trimmed for the prompt — `QUESTION_MAX` already caps it, this is a second floor. */
const QUESTION_LIMIT = 800;

/**
 * The rubric: the five kinds AFK-335's plan named (the fifth, security, AFK-992's), in the route's own words
 * (`QUESTION_KIND_MEANING`), plus the options a card carries — a pick's
 * labels are often what actually says whether a question is about the work
 * looking right (`ux`) or being provably right (`verification`).
 */
export const RUBRIC = `You classify a question an autonomous coding agent asked while working on a software product, into exactly one of five kinds.

${QUESTION_KINDS.map((k) => `${k} — ${QUESTION_KIND_MEANING[k]}`).join("\n")}

Judge by what the question actually asks, not by which words it uses — a question about a skill or a script is still a product question where it decides what gets built or for whom, and a question about a command, a deploy or an environment is ops even where the product it touches is a developer tool. A question about a secret, data reaching somewhere it should not, a dependency's vulnerability or supply chain, or authentication and permissions is security — unless it asks consent to run something, which is ops.

Reply with one short line saying what the question is actually asking, then a final line reading exactly:

KIND: <one of ${QUESTION_KINDS.join(", ")}>`;

/** What the model is shown: the question, its options, and the product it was asked on. */
function promptFor(
  question: string,
  options: { label: string }[],
  product: Product | null,
): string {
  const text = question.length > QUESTION_LIMIT ? `${question.slice(0, QUESTION_LIMIT)}\n…(truncated)` : question;
  return [
    product ? `Product: ${product.name}` : null,
    product?.ask ? `What that product is for: ${product.ask.trim()}` : null,
    "",
    `Question: ${text}`,
    options.length > 0 ? `Options offered: ${options.map((o) => o.label).join(", ")}` : null,
    "",
    "Which of the five is it?",
  ]
    .filter((line) => line !== null)
    .join("\n");
}

/** The kind out of what the model actually said — `todo-kind.ts#readKind`'s own reading, over the four question kinds. */
export function readKind(said: string): QuestionKind | null {
  const declared = /kind:\s*([a-z ]+)/i.exec(said)?.[1]?.trim().toLowerCase();
  const named = QUESTION_KINDS.find((k) => declared === k);
  if (named) return named;
  const lower = said.toLowerCase();
  let last: QuestionKind | null = null;
  let at = -1;
  for (const kind of QUESTION_KINDS) {
    const found = lower.lastIndexOf(kind);
    if (found > at) [at, last] = [found, kind];
  }
  return last;
}

type OnSpend = (cost: ClassifierCost) => void;

/** The one call (`one-turn.ts`): one turn, no tools, on whichever engine the account runs, a kind back. */
async function ask(
  prompt: string,
  model: string,
  onSpend: OnSpend | undefined,
  account: Account | null,
): Promise<QuestionKind | null> {
  const { oneTurn } = await import("./one-turn");
  // Spend is told whatever came back, `todo-kind.ts`'s own reason: the
  // process ran and the money went, so the ledger counts more calls than
  // there were verdicts and that is the true figure.
  const said = await oneTurn({ call: "question-kind", prompt, rubric: RUBRIC, model, account, onSpend });
  return said === null ? null : readKind(said);
}

/**
 * Classify one unmarked question. Never throws: a spawn that died, a CLI
 * that broke, or a reply that parsed into nothing all answer null, which
 * the route policy reads as a failed classification and sends to the product
 * manager (AFK-335, grilled 2026-09-22).
 *
 * Silently answers null under Vitest, the way `classifyLater` and
 * `classifyRest` do: a suite that drove a real CLI per unmarked question
 * would stop being ten seconds long.
 */
export async function classifyQuestionKind(
  question: string,
  options: { label: string }[],
  product: Product | null,
  model: string = QUESTION_KIND_MODEL,
  onSpend?: OnSpend,
  /** The account of the client the question's product is on (AFK-428). */
  account: Account | null = null,
): Promise<QuestionKind | null> {
  if (process.env.VITEST) return null;
  try {
    return await ask(promptFor(question, options, product), model, onSpend, account);
  } catch (e) {
    if (process.env.KIND_DEBUG) log.error("question-kind", "classify question kind failed", e);
    return null;
  }
}
