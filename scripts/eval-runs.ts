import { mkdtempSync, readFileSync } from "node:fs";
import path from "node:path";
import { endingLines } from "../src/lib/eval-endings";
import { removeSealed } from "./remove-sealed";

const KEEP = "--keep-temp";

type Env = Record<string, string | undefined>;

export interface EvalRuns {
  /** Where the runs' directory is made: the home, never /tmp. */
  home: string;
  /** The CLI's arguments. `--keep-temp` among them, as a pilot has it, leaves the directory for the caller. */
  args: string[];
  env: Env;
  reportPath: string;
  /** Starts the CLI, and resolves to its exit code. */
  start: (args: string[], env: Env) => Promise<number>;
  /** What is done once the CLI has ended and before the endings are said: the cost posted. */
  settle: () => Promise<void>;
  say: (line: string) => void;
}

/**
 * Runs the eval CLI with its runs' sandboxes in a directory of their own, then
 * says how each run ended and removes them. Resolves to the CLI's exit code
 * (AFK-15357).
 *
 * Each run's workspace sits under TMPDIR, and the CLI's sandbox denies writes
 * to /tmp itself. By 2.1.309 that denial covers a workspace inside /tmp too,
 * so every run's shell was read-only there and its session stopped before it
 * cloned anything. Under the home it writes. The sandboxes are always kept
 * until the endings are read, since each run's trace is in one.
 */
export async function evalRuns({ home, args, env, reportPath, start, settle, say }: EvalRuns): Promise<number> {
  const dir = mkdtempSync(path.join(home, ".afk-eval-"));
  const asked = args.includes(KEEP);
  const code = await start(asked ? args : [...args, KEEP], { ...env, TMPDIR: dir });
  await settle();
  endings(reportPath).forEach(say);
  const left = asked ? "kept for you" : removeSealed(dir);
  if (left) say(`[afk] the runs' sandboxes are in ${dir}: ${left}`);
  return code;
}

/** A line for each run, and none where there is no report. */
function endings(reportPath: string): string[] {
  let report: string;
  try {
    report = readFileSync(reportPath, "utf8");
  } catch {
    return [];
  }
  return endingLines(report, (file) => readFileSync(file, "utf8"));
}
