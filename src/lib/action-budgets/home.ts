import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

/**
 * A home of the action budgets' own (AFK-3676), set before anything reads
 * `AFK_HOME` as it loads: each area's test imports this first, after
 * `outside-count`, so the repos and files its fixtures make are under it.
 */
process.env.AFK_HOME = mkdtempSync(path.join(/*turbopackIgnore: true*/ tmpdir(), "afk-action-budgets-"));
