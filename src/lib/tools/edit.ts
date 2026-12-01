/**
 * How the edit tools describe the surgical-edit contract that `applyEdit`
 * (`apply-edit.ts`, AFK-8887) carries out, said once for `edit_doc` and
 * `edit_todo` alike.
 */

/**
 * Said on `edit_doc` and `edit_todo` alike. The last sentence is the load-
 * bearing one: it is the only place either tool's own description tells a
 * session which of the pair to reach for first.
 */
export const EDIT_HINT =
  "Exactly Edit's semantics: old_string must match the current text exactly, including whitespace, and be unique unless replace_all; replacement is literal. Far cheaper than full replacement for small changes — reach for this first and save update_* for genuine rewrites.";

/** The two arguments every edit tool takes, described once. */
export const OLD_STRING_HINT = "The exact text to replace";
export const NEW_STRING_HINT = "What to replace it with ('' deletes it)";
export const REPLACE_ALL_HINT = "Replace every occurrence (default: false)";
