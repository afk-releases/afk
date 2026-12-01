import type { Actor } from "./jobs";
import type { AskField, AskStep, AskThen, AskTick, AskTicksRewrite, ListedTodo } from "./todos";

/**
 * An ask's ticks (AFK-10866, part 3 of AFK-10789's plan): a person marks
 * each step done as they go, afk keeps who and when, and the pane folds a
 * ticked step and marks the first one left. A tick wakes no session and
 * closes nothing: Done stays the act. A rewrite of the steps keeps the ticks
 * of every step before the first one whose words changed, and clears the
 * rest (decision 12). A step's answers (AFK-10867, part 4) ride on its tick,
 * so they stand, fall and stay after a close exactly as the tick does.
 */

type Ticked = Pick<ListedTodo, "askSteps" | "holdAction" | "askTicks">;

/**
 * An ask's steps as `askStepsOf` (`holds.ts`) reads them, its one action
 * standing as its one step where it was filed before steps. Here too, since
 * the store keeps the ticks and sits below `holds.ts`.
 */
export function stepsOf(todo: Pick<ListedTodo, "askSteps" | "holdAction">): AskStep[] {
  if (todo.askSteps && todo.askSteps.length > 0) return todo.askSteps;
  return todo.holdAction ? [{ text: todo.holdAction }] : [];
}

/**
 * The ticks that stand on the steps as they are now, in step order: a tick
 * whose step is gone, or whose words no longer match the step's, stands for
 * nothing, so it is never drawn or counted, whatever wrote the steps.
 */
export function standingTicks(todo: Ticked): AskTick[] {
  const steps = stepsOf(todo);
  return (todo.askTicks ?? [])
    .filter((t) => t.step >= 1 && t.step <= steps.length && sameStep(steps[t.step - 1], t))
    .sort((a, b) => a.step - b.step);
}

/** How many of an ask's steps are ticked, of how many: the header's and the Inbox row's *N of M done*. */
export function tickCount(todo: Ticked): { done: number; of: number } {
  return { done: standingTicks(todo).length, of: stepsOf(todo).length };
}

/** The first step left unticked, numbered from 1: the step you're on. Null once every step is ticked. */
export function stepYoureOn(todo: Ticked): number | null {
  const ticked = new Set(standingTicks(todo).map((t) => t.step));
  const steps = stepsOf(todo);
  for (let n = 1; n <= steps.length; n++) if (!ticked.has(n)) return n;
  return null;
}

/**
 * Whether a step is the one a tick or an earlier step was: the same words
 * and, from AFK-10867, the same fields, so a rewrite that changes a field
 * counts as a changed step (decision 12).
 */
export function sameStep(step: Pick<AskStep, "text" | "fields"> | undefined, was: Pick<AskStep, "text" | "fields">): boolean {
  if (!step || step.text !== was.text) return false;
  return JSON.stringify(step.fields?.length ? step.fields : null) === JSON.stringify(was.fields?.length ? was.fields : null);
}

/** The first step, from 1, whose words or fields differ between two sets of steps; null where they are the same. */
export function firstChangedStep(before: AskStep[], after: AskStep[]): number | null {
  const n = Math.max(before.length, after.length);
  for (let i = 0; i < n; i++) if (!before[i] || !sameStep(after[i], before[i])) return i + 1;
  return null;
}

/**
 * What a rewrite of the steps leaves of the ticks (decision 12): each step
 * before the first whose words or fields changed keeps its tick, with the
 * answers it saved (AFK-10867), and the rest clear.
 * Null where no step's words changed, so the ticks and the info line stand
 * as they were. Otherwise `rewrite` is the info line wherever a step was
 * ticked, cleared or kept, since a person coming back needs to know the
 * steps changed under their ticks; null where none was, which takes an
 * earlier line away. A rewrite of an ask sent back (`sentBack`, AFK-10869)
 * writes the line whether or not a step was ticked, since whoever sent it
 * back is owed word of what changed. `when` is the rewrite's moment, or
 * that with who sent the ask back and when, where it brings one back.
 */
export function ticksAfterRewrite(
  ticks: AskTick[] | null,
  before: AskStep[],
  after: AskStep[],
  when: string | { at: string; sentBack: NonNullable<AskTicksRewrite["sentBack"]> },
): { ticks: AskTick[] | null; rewrite: AskTicksRewrite | null } | null {
  const from = firstChangedStep(before, after);
  if (from === null) return null;
  const was = ticks ?? [];
  const kept = was.filter((t) => t.step < from && sameStep(after[t.step - 1], t));
  return {
    ticks: kept.length > 0 ? kept : null,
    rewrite: rewriteOf(when, from, kept, was.length > 0),
  };
}

/** The info line a rewrite writes from step `from`: where a step was ticked, or the rewrite brings a sent-back ask back (AFK-10869); null otherwise. */
function rewriteOf(when: Parameters<typeof ticksAfterRewrite>[3], from: number, kept: AskTick[], ticked: boolean): AskTicksRewrite | null {
  const { at, sentBack } = typeof when === "string" ? { at: when, sentBack: undefined } : when;
  if (!ticked && !sentBack) return null;
  const steps = kept.map((t) => t.step).sort((a, b) => a - b);
  return { at, from, kept: steps, ...(sentBack ? { sentBack } : {}), ...(ticked ? {} : { noTicks: true as const }) };
}

/**
 * The info line at the top of the steps after a rewrite of a ticked ask:
 * from which step it rewrote, and which steps are still ticked, with their
 * answers where any of them holds one (AFK-10867). "The ops manager rewrote
 * the steps from step 3. Steps 1 and 2 are still ticked." The steps are
 * written as things, never as keeping anything (AFK-11114). After a
 * send-back (AFK-10869) the first sentence ends with `sentBack`, the pane's
 * words for who sent it back and when (`sentBackWords`), and where no step
 * was ticked it is the whole line.
 */
export function rewriteLine(rewrite: AskTicksRewrite, answered = false, sentBack = ""): string {
  const head = `The ops manager rewrote the steps from step ${rewrite.from}${sentBack ? ` ${sentBack}` : ""}.`;
  if (rewrite.noTicks) return head;
  const kept = rewrite.kept;
  const with_ = answered ? ", with their answers" : "";
  if (kept.length === 0) return `${head} Every tick cleared.`;
  if (kept.length === 1) return `${head} Step ${kept[0]} is still ticked${answered ? ", with its answers" : ""}.`;
  return `${head} Steps ${kept.slice(0, -1).join(", ")} and ${kept[kept.length - 1]} are still ticked${with_}.`;
}

/**
 * Who sent an ask back and when, as the rewrite's info line ends its first
 * sentence (AFK-10869): "after you sent it back at 14:11" to the person who
 * did, their name to anyone else, as a tick by someone else names them.
 * `when` is the moment in the reader's words (`momentNearWords`).
 */
export function sentBackWords(sentBack: NonNullable<AskTicksRewrite["sentBack"]>, youId: string | null, when: string): string {
  if (!sentBack.by) return `after it was sent back at ${when}`;
  return `after ${sentBack.by.id === youId ? "you" : sentBack.by.name} sent it back at ${when}`;
}

/**
 * A tick the store refused, with the HTTP status its route answers, and,
 * where an answer was refused (AFK-10867), the field and the step it is on,
 * so the pane says why under that field.
 */
export class AskTickRefused extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly field?: string,
    readonly step?: number,
  ) {
    super(message);
  }
}

/**
 * A ticked step's folded line: its words as plain text on one line, a link
 * read as its text, a fenced command as its code, and emphasis and code
 * marks gone. A command's own characters stay as they are, so
 * `~/Downloads` and `mail_version` read as written (AFK-10868). The pane
 * cuts it to fit.
 */
export function foldedWords(text: string): string {
  const code: string[] = [];
  const keep = (c: string) => `\u0000${code.push(c) - 1}\u0000`;
  return text
    .replace(/```[^\n]*\n([\s\S]*?)```/g, (_, c: string) => ` ${keep(c)} `)
    .replace(/`([^`\n]+)`/g, (_, c: string) => keep(c))
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\*+|~~|(?<![\p{L}\p{N}])_+|_+(?![\p{L}\p{N}])/gu, "")
    .replace(/\u0000(\d+)\u0000/g, (_, i: string) => code[Number(i)])
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * The most a person's tick of an ask's step may send, its answers with it
 * (AFK-10868): 64 KB, the cap on what a command printed (the Security
 * lead's term (a)). `capped-body.ts` gives it beside the other body caps;
 * it is written here so the pane counts against the same figure.
 */
export const ASK_TICK_BODY_MAX = 64 * 1024;

/** The longest one line of text an ask's field takes (AFK-1173, AFK-10867): a figure or an id, never a paragraph. */
export const MAX_ANSWER_CHARS = 200;

/**
 * A step's fields (AFK-10867): its own, or, on an ask filed before fields
 * with a plain slot (`paste: { name, plain: true }`), that slot read as one
 * text field of its name (decision 16), saved on tick and closed on Done
 * like any other. A key's slot is no field: Save writes it to the
 * Credentials card.
 */
export function fieldsOf(step: Pick<AskStep, "fields" | "paste">): AskField[] {
  if (step.fields?.length) return step.fields;
  const slot = step.paste;
  if (slot?.plain) return [{ kind: "text", name: slot.name, label: slot.name, ...(slot.pattern ? { pattern: slot.pattern } : {}) }];
  return [];
}

/** Whether any of an ask's steps takes an answer: such an ask closes on Done alone (decision 10). */
export function takesAnswers(todo: Pick<ListedTodo, "askSteps" | "holdAction">): boolean {
  return stepsOf(todo).some((s) => fieldsOf(s).length > 0);
}

/**
 * One answer as the pane sent it, trimmed, or why it is refused: a choice
 * one of its options; a text one line, at most 200 characters, matching the
 * field's pattern where it has one. Whether a text looks like a key is the
 * redaction rules' to say, on the server, before this is written.
 */
export function readAnswer(field: AskField, value: unknown): { value: string } | { error: string } {
  if (typeof value !== "string" || !value.trim()) {
    return { error: field.kind === "choice" ? `Pick ${field.label}.` : `Give ${field.label}.` };
  }
  // What a command printed keeps its lines and their indentation, less the blank lines around it (AFK-10868).
  if (field.kind === "output") return { value: value.replace(/^(?:[ \t]*\r?\n)+/, "").trimEnd() };
  const v = value.trim();
  if (field.kind === "choice") {
    return field.options.includes(v) ? { value: v } : { error: `${field.label} is one of ${field.options.join(", ")}.` };
  }
  const refused = textRefusal(field, v);
  return refused ? { error: refused } : { value: v };
}

/** Why one line of text is no answer to its field, or to an option's words (AFK-11610), or null where it is one. */
function textRefusal(field: Pick<AskThen, "label" | "pattern" | "example">, v: string): string | null {
  if (/[\r\n]/.test(v)) return `${field.label} is one line.`;
  if (v.length > MAX_ANSWER_CHARS) return `${field.label} is at most ${MAX_ANSWER_CHARS} characters: this is ${v.length}.`;
  if (!field.pattern || new RegExp(field.pattern, "u").test(v)) return null;
  return `That doesn't look like ${field.label}: it should ${field.example ? `look like ${field.example}` : `match ${field.pattern}`}.`;
}

/**
 * Where a choice's answers keep the words its picked option asks for
 * (AFK-11610): beside the option, under the field's name with `:then`,
 * which no field's name can be, so the option stays the field's value.
 */
export function thenKey(name: string): string {
  return `${name}:then`;
}

/** What the picked option of a choice asks for after it, or null: an option without `then`, or none picked. */
export function thenOf(field: AskField, value: string | undefined): AskThen | null {
  return field.kind === "choice" && value !== undefined ? (field.then?.[value] ?? null) : null;
}

/** The words a picked option asks for, as sent, trimmed, or why they are refused: one line, matching its pattern where it has one. */
function readThen(then: AskThen, value: unknown): { value: string } | { error: string } {
  const v = typeof value === "string" ? value.trim() : "";
  if (!v) return { error: `Give ${then.label}.` };
  const refused = textRefusal(then, v);
  return refused ? { error: refused } : { value: v };
}

/**
 * A step's answers as sent, each read against its field, or the first
 * refusal with the field it names. Every field of the step needs one, and
 * a choice whose picked option asks for words (AFK-11610) needs them too,
 * kept under `thenKey` and refused under it; words sent for an option not
 * picked are dropped.
 */
export function readStepAnswers(fields: AskField[], sent: unknown): { answers: Record<string, string> } | { error: string; field: string } {
  const given = sent && typeof sent === "object" ? (sent as Record<string, unknown>) : {};
  const answers: Record<string, string> = {};
  for (const field of fields) {
    const read = readAnswer(field, given[field.name]);
    if ("error" in read) return { error: read.error, field: field.name };
    answers[field.name] = read.value;
    const then = thenOf(field, read.value);
    if (!then) continue;
    const words = readThen(then, given[thenKey(field.name)]);
    if ("error" in words) return { error: words.error, field: thenKey(field.name) };
    answers[thenKey(field.name)] = words.value;
  }
  return { answers };
}

/** One answer an ask holds (AFK-10867): the step it is on, its field, the person's value, and who gave it and when. */
export interface AskAnswer {
  step: number;
  name: string;
  label: string;
  /** The field's kind: an output's value is its mark, the line count (`outputMark`), and its text is read apart (AFK-10868). */
  kind: AskField["kind"];
  value: string;
  /** The words a choice's picked option asked for (AFK-11610), apart from the option, under `wordsLabel`, its `then`'s label. */
  words?: string;
  wordsLabel?: string;
  by: Actor | null;
  at: string;
}

/**
 * The answers an ask holds, in step and field order: those its standing
 * ticks saved, open or closed, handed back or declined. A hand-back takes
 * the steps off the todo and keeps the ticks, so there each tick's own
 * fields read them, or, on a plain slot's, the names it saved them under.
 */
export function answersOf(todo: Ticked): AskAnswer[] {
  const steps = stepsOf(todo);
  const ticks = steps.length > 0 ? standingTicks(todo) : [...(todo.askTicks ?? [])].sort((a, b) => a.step - b.step);
  const fieldsAt = (t: AskTick): AskField[] =>
    steps.length > 0 ? fieldsOf(steps[t.step - 1]) : (t.fields ?? Object.keys(t.answers ?? {}).filter((name) => !name.includes(":")).map((name) => ({ kind: "text", name, label: name })));
  return ticks.flatMap((t) =>
    fieldsAt(t).flatMap((f) => {
      const value = t.answers?.[f.name];
      if (value === undefined) return [];
      const then = thenOf(f, value);
      const words = then ? t.answers?.[thenKey(f.name)] : undefined;
      return [{ step: t.step, name: f.name, label: f.label, kind: f.kind, value, ...(then && words !== undefined ? { words, wordsLabel: then.label } : {}), by: t.by, at: t.at }];
    }),
  );
}

/** The first step, from 1, with a field no standing tick has answered, and that field's name and label; null where every field is answered. */
export function firstUnanswered(todo: Ticked): { step: number; name: string; label: string } | null {
  const answered = new Set(answersOf(todo).map((a) => `${a.step}\u0000${a.name}`));
  const steps = stepsOf(todo);
  for (let i = 0; i < steps.length; i++) {
    const field = fieldsOf(steps[i]).find((f) => !answered.has(`${i + 1}\u0000${f.name}`));
    if (field) return { step: i + 1, name: field.name, label: field.label };
  }
  return null;
}

/** A value in inline code marks, as a body's line writes it. */
function code(value: string): string {
  return value.includes("`") ? `\`\` ${value} \`\`` : `\`${value}\``;
}

/** A choice's option with the words it asked for (AFK-11610), "Differs: Webhook is active", as every one-line view joins them; the value alone where there are none. */
export function withWords(a: Pick<AskAnswer, "value" | "words">): string {
  return a.words === undefined ? a.value : `${a.value}: ${a.words}`;
}

/**
 * The answers as one line, "LINE is `afk c936a87`; RESTARTS is `More than 20`",
 * for the closing line, the hand-back line and Audit. An output is given by
 * its line count alone, "LOG is 41 lines, kept on the Ask" (AFK-10868), so
 * none of what it printed reaches a body or Audit. A choice whose option
 * asked for words gives both, "PAGE is `Differs: Webhook is active`" (AFK-11610).
 */
export function sayAnswers(answers: (Pick<AskAnswer, "name" | "value"> & Partial<Pick<AskAnswer, "kind" | "words">>)[]): string {
  return answers.map((a) => (a.kind === "output" ? `${a.name} is ${a.value}, kept on the Ask` : `${a.name} is ${code(withWords(a))}`)).join("; ");
}

/** How many lines a command printed, as the pane counts them under its box: a last line ending in a newline counts once. */
export function lineCount(text: string): number {
  if (!text) return 0;
  return text.replace(/\r?\n$/, "").split(/\r?\n/).length;
}

/** What a tick keeps of an output (AFK-10868): its line count, "41 lines", which is all the closing line, the hand-back line and Audit give. */
export function outputMark(text: string): string {
  const n = lineCount(text);
  return `${n} ${n === 1 ? "line" : "lines"}`;
}

/** The output fields a step's tick saves, by name: those whose text goes to `ask_outputs` rather than the tick. */
export function outputNames(step: Pick<AskStep, "fields" | "paste"> | undefined): string[] {
  return step ? fieldsOf(step).flatMap((f) => (f.kind === "output" ? [f.name] : [])) : [];
}
