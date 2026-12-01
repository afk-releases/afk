import { answerAskSteps, askOutputs, getTodo, tickAskStep } from "./store/bound/products";
import { AskTickRefused, fieldsOf, stepsOf, thenKey } from "./domain/ask-ticks";
import { type Actor } from "./domain/jobs";
import { type AskOutput, type AskStep, type Todo } from "./domain/todos";
import { redactText, type Rules } from "./redaction";
import { currentRules } from "./redaction-rules";

/**
 * An ask's answers (AFK-10867, part 4 of AFK-10789's plan): a person gives
 * each on the step where they see what it records, a tick saves the step's
 * answers, and Done saves what the pane still holds and sends them all. An
 * answer is kept in plain text on the ask and read by every session that
 * reads it, so a text answer afk's redaction rules match is refused whole
 * before anything is written, as a plain slot's value was (AFK-1173).
 *
 * What a command printed (AFK-10868, part 5) is the exception: a person
 * pastes a whole log, so a key in it is taken out in place rather than the
 * log refused. The store redacts it with the rules this hands it before it
 * writes, keeps it in `ask_outputs` apart from the tick, and redacts it again
 * with the rules of the moment wherever it is read (`readAskOutputs`).
 */

/** Why a text answer that looks like a key is refused, under its field. */
export const KEY_ANSWER_REFUSAL = "That looks like a key, so afk didn't save it. This answer is kept in plain text on the Ask.";

/** The text answers sent for one step, by field name: the ones a key could be pasted into, an option's words among them (AFK-11610). */
function textAnswers(step: AskStep | undefined, answers: unknown): { name: string; value: string }[] {
  if (!step || typeof answers !== "object") return [];
  const sent = (answers ?? {}) as Record<string, unknown>;
  const typed = (name: string) => (typeof sent[name] === "string" ? [{ name, value: sent[name] as string }] : []);
  return fieldsOf(step).flatMap((f) => (f.kind === "text" ? typed(f.name) : f.kind === "choice" && f.then ? typed(thenKey(f.name)) : []));
}

/** Refuse, before the store writes anything, any text answer the rules match: `sent` is each step's answers, by step number. */
function refuseKeys(todo: Todo, sent: Record<string, unknown>, rules: Rules, named: boolean): void {
  const steps = stepsOf(todo);
  for (const [n, answers] of Object.entries(sent)) {
    const key = textAnswers(steps[Number(n) - 1], answers).find((a) => redactText(a.value.trim(), rules).count > 0);
    if (key) throw new AskTickRefused(named ? `Step ${n}: ${KEY_ANSWER_REFUSAL}` : KEY_ANSWER_REFUSAL, 400, key.name, Number(n));
  }
}

/** A person's tick or untick of one step, saving the answers it carries (`tickAskStep`), once none looks like a key. */
export async function tickWithAnswers(id: string, tick: { step: number; done: boolean; answers?: unknown }, by: Actor | null, opts: { rules?: Rules } = {}): Promise<Todo> {
  if (!tick.done || tick.answers === undefined) return await tickAskStep(id, tick, by);
  const rules = opts.rules ?? (await currentRules());
  const todo = await getTodo(id);
  if (todo) refuseKeys(todo, { [String(tick.step)]: tick.answers }, rules, false);
  return await tickAskStep(id, tick, by, { rules });
}

/**
 * What a command printed on each of an ask's steps (AFK-10868), redacted
 * again with the rules as they are now: what the ask's pane, the tick's
 * answer and read_todo give, and nothing else reads.
 */
export async function readAskOutputs(todoId: string, opts: { rules?: Rules } = {}): Promise<AskOutput[]> {
  return await askOutputs(todoId, opts.rules ?? (await currentRules()));
}

/** The answers a Done sends for steps not yet ticked, saved as ticks by the presser (`answerAskSteps`), once none looks like a key. */
export async function saveDoneAnswers(todo: Todo, drafts: Record<string, unknown>, by: Actor | null, opts: { rules?: Rules } = {}): Promise<Todo> {
  refuseKeys(todo, drafts, opts.rules ?? (await currentRules()), true);
  return await answerAskSteps(todo.id, drafts, by);
}
