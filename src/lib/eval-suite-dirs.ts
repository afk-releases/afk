/**
 * Where the plugin eval suite and its command-mode twins live, relative to
 * the repo root (AFK-12226): a leaf of the line's logic, so the eval-cases
 * gate before a Verify round (`eval-cases.ts`) names them without importing
 * the suite's generator, which sits with the entry points.
 */

/** The suite, as `EVALS_DIR` in `eval-suite/suite.ts` names it. */
export const SUITE_DIR = "plugin/afk/evals";

/** Where the twins live: an eval directory under the plugin, as `--eval-dir` names it. */
export const BY_COMMAND_DIR = "plugin/afk/evals-by-command";

/** The tag every twin carries, and the one `scripts/eval.ts` switches on to run them. */
export const BY_COMMAND_TAG = "by-command";
