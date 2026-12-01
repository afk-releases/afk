/**
 * The surgical-edit contract, shared by the two things in the store that hold
 * text an agent wrote: a document's body and a todo's.
 *
 * It lives apart from either because a text that is only ever *replaced* is a
 * text an agent will retype rather than amend — which is the trap AFK-140 came
 * from, where a session judged reproducing 63k characters too risky and filed
 * the correction as a todo instead. One contract, named from both tools'
 * descriptions, is what stops that judgement being reached again.
 */

/**
 * Exact-string replacement with the same contract as Claude Code's Edit tool
 * — old must match verbatim (whitespace included) and be unique unless
 * replaceAll — because agents already know that contract cold. A bespoke
 * patch format would be learned; this one is muscle memory.
 */
export function applyEdit(
  content: string,
  oldString: string,
  newString: string,
  replaceAll: boolean,
): string {
  if (oldString === newString) throw new Error("old_string and new_string are identical");
  const count = content.split(oldString).length - 1;
  if (count === 0) {
    throw new Error(
      "old_string not found — it must match the current text exactly, including whitespace. Re-read and try again.",
    );
  }
  if (count > 1 && !replaceAll) {
    throw new Error(
      `old_string matches ${count} places — add surrounding context to make it unique, or pass replace_all`,
    );
  }
  // split/join in both branches: String.replace would interpret $-patterns
  // ($&, $') in newString, and this contract is literal text only.
  return content.split(oldString).join(newString);
}
