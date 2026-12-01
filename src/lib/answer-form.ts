/**
 * The rules of answering a question card (AFK-1099): what a press selects,
 * when an answer is complete, and how it is written back. `PermissionCard`
 * steps an AskUserQuestion batch, `GrillCard` serves `ask_questions` one at
 * a time and `OriginAnswerRow` overrides an origin's answer, and each kept its
 * own copy of these until they had to be edited in step (AFK-102, AFK-104,
 * AFK-109, AFK-666).
 *
 * A form is keyed by question text, not by position: `GrillCard` stays
 * mounted across the questions of its queue, and `PermissionCard` steps back
 * and forth through a batch, so a selection belongs to its question.
 */

/** The free-type option every question ends on. */
export const OTHER = "Other";

/** As much of a question as answering it needs. */
export interface FormQuestion {
  question: string;
  options: { label: string }[];
  multiSelect?: boolean;
}

/** One question's answer: the labels picked, in pick order, and what "Other" says. */
export interface Answer {
  labels: string[];
  otherText: string;
}

/** Every question's answer so far, by question text. */
export interface AnswerForm {
  selections: Record<string, string[]>;
  otherText: Record<string, string>;
}

export const EMPTY_FORM: AnswerForm = { selections: {}, otherText: {} };

/** Every option of a question, in gutter order — "Other" is always last. */
export function optionLabels(q: FormQuestion): string[] {
  return [...q.options.map((o) => o.label), OTHER];
}

/**
 * What a press on `label` leaves selected. A multi-select question toggles
 * the one label; a single-select one swaps to it, and a press on the label
 * already picked clears it.
 */
export function toggle(selected: readonly string[], label: string, multiSelect?: boolean): string[] {
  if (multiSelect) {
    return selected.includes(label) ? selected.filter((l) => l !== label) : [...selected, label];
  }
  return selected.includes(label) ? [] : [label];
}

/** Whether an answer can be sent: something picked, and "Other" never blank. */
export function complete(a: Answer): boolean {
  return a.labels.length > 0 && (!a.labels.includes(OTHER) || a.otherText.trim().length > 0);
}

/** One question's answer out of the form, as `GrillCard` sends it. */
export function answerOf(form: AnswerForm, q: FormQuestion): Answer {
  return { labels: form.selections[q.question] ?? [], otherText: form.otherText[q.question] ?? "" };
}

/** The form after a press on `label`. */
export function pick(form: AnswerForm, q: FormQuestion, label: string): AnswerForm {
  const next = toggle(form.selections[q.question] ?? [], label, q.multiSelect);
  return { ...form, selections: { ...form.selections, [q.question]: next } };
}

/** The form with `text` typed into a question's "Other". */
export function typeOther(form: AnswerForm, q: FormQuestion, text: string): AnswerForm {
  return { ...form, otherText: { ...form.otherText, [q.question]: text } };
}

/**
 * The answer as AskUserQuestion's `answers` carry it, mirroring the
 * extension: the labels picked, comma-joined, with "Other"'s text last.
 */
export function answerText(a: Answer): string {
  const labels = a.labels.filter((l) => l !== OTHER);
  if (a.labels.includes(OTHER)) labels.push(a.otherText.trim());
  return labels.join(", ");
}

/** The answer as a stepped batch's settled row shows it: in pick order, "Other" as its text. */
export function summaryOf(a: Answer): string {
  return a.labels
    .map((l) => (l === OTHER ? a.otherText.trim() : l))
    .filter(Boolean)
    .join(", ");
}
