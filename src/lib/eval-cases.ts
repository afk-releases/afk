import { z } from "zod";
import { BY_COMMAND_DIR, BY_COMMAND_TAG, SUITE_DIR } from "./eval-suite-dirs";

/**
 * The eval-cases gate before a Verify round (AFK-12226, rule 1.2.1): a case
 * of the plugin eval suite whose briefing a branch changes runs through
 * `run_eval` before the round, or the Do names why it doesn't cover the
 * change. Branches commit the suite's copies as main had them, so the gate
 * learns the changed cases by regenerating the suite at the head
 * (`eval-cases-run.ts`), beside any `case.yaml` the diff itself changes. A
 * run counts where `run_eval` recorded it ended with a report naming the
 * case, at a commit whose digest of the case (`eval-suite/digest.ts`) is
 * the head's. A tool's words regenerate `_tools.json` copies alone, which
 * 1.2.14 keeps to the Do and the Verify, so only a `case.yaml` counts.
 */

/** The run recorded at the head a Verify ask reads, which its brief quotes. */
export const EVAL_CASES_CHECK = "eval-cases";

/** The event `run_eval` writes on its session as a run with a report ends. */
export const EVAL_ENDED_EVENT = "eval_ended";

/** The file the generator writes in the gate's pod: the cases whose `case.yaml` it rewrote, and every case's digest. */
export const CASES_READ_FILE = ".afk-eval-cases.json";

/**
 * The most cases an ask may name in `uncovered`: the dispute list's 30,
 * more than one change rewrites the briefing of (the three incidents that
 * drew the gate each rewrote two). It bounds what the ask keeps and the
 * Verify's brief quotes, ahead of the gate reading it.
 */
export const UNCOVERED_MAX = 30;

/** One reason's characters, at most: the scale of a dispute's `why`, room to say what a case covers and why the change isn't that. */
export const UNCOVERED_WHY_MAX = 2_000;

/** What the generator read at the head: `byCommandOnly`, the cases that are only a command-mode twin, is absent from a generator older than AFK-14004. */
export interface CasesRead {
  changed: string[];
  digests: Record<string, string>;
  byCommandOnly?: string[];
}

/** One ended run as `run_eval` recorded it: its id, the commit and repo it ran, and each case its report held, with that case's digest there. */
export interface EvalEnded {
  run: string;
  repo: string;
  commit: string;
  state: string;
  cases: Record<string, string | null>;
}

/** A case the Do says doesn't cover the change, and why. */
export interface UncoveredCase {
  case: string;
  why: string;
}

/** How each changed case stands: a run that counts, the Do's reason, or neither. */
export interface CasesJudged {
  ran: { case: string; run: string; commit: string }[];
  uncovered: UncoveredCase[];
  missing: string[];
}

const CasesReadShape = z.object({ changed: z.array(z.string()), digests: z.record(z.string(), z.string()), byCommandOnly: z.array(z.string()).optional() });

/** The generator's file read, or null where it isn't one. */
export function casesReadOf(text: string): CasesRead | null {
  try {
    return CasesReadShape.safeParse(JSON.parse(text)).data ?? null;
  } catch {
    return null;
  }
}

const CASE_FILE = new RegExp(`^(?:${SUITE_DIR}|${BY_COMMAND_DIR})/([^/]+)/case\\.yaml$`);

/** The cases whose `case.yaml` a path the diff changes is, in the suite or its twins. */
export function casesOfPaths(paths: readonly string[]): string[] {
  return paths.flatMap((p) => CASE_FILE.exec(p)?.[1] ?? []);
}

const EvalEndedShape = z.object({ run: z.string(), repo: z.string(), commit: z.string(), state: z.string().catch(""), cases: z.record(z.string(), z.string().nullable()) });

/** One `eval_ended` payload as recorded, or null where it isn't one. */
export function evalEndedOf(payload: unknown): EvalEnded | null {
  return EvalEndedShape.safeParse(payload).data ?? null;
}

/**
 * Each case changed at the head (`changed`, the generator's and the diff's)
 * judged: the newest run on `repo` whose report held it at the head's
 * digest, else the Do's reason, else missing. A reason naming a case not
 * changed is left out, since it changes nothing.
 */
export function judgeCases(at: { changed: readonly string[]; digests: Record<string, string>; runs: readonly EvalEnded[]; uncovered: readonly UncoveredCase[]; repo: string }): CasesJudged {
  const { changed, digests, runs, uncovered, repo } = at;
  const out: CasesJudged = { ran: [], uncovered: [], missing: [] };
  for (const name of [...new Set(changed)].sort()) {
    const head = digests[name];
    const run = head ? runs.filter((r) => r.repo === repo && r.cases[name] === head).at(-1) : undefined;
    const why = uncovered.find((u) => u.case === name);
    if (run) out.ran.push({ case: name, run: run.run, commit: run.commit });
    else if (why) out.uncovered.push(why);
    else out.missing.push(name);
  }
  return out;
}

/**
 * The refusal: each case no run or reason covers, with the `run_eval` call
 * to make. A case in `byCommandOnly` is only a command-mode twin, which
 * `scripts/eval.ts` runs only for `--tag by-command`, so its call names the
 * tag (AFK-14004).
 */
export function evalCasesRefusal(missing: readonly string[], branch: string, byCommandOnly: readonly string[] = []): string {
  const tag = (c: string) => (byCommandOnly.includes(c) ? `tag: "${BY_COMMAND_TAG}", ` : "");
  const calls = missing.map((c) => `- ${c}: \`run_eval({ branch: "${branch}", case: "${c}", ${tag(c)}max_cost_usd: <the case's ceiling> })\``).join("\n");
  return `Your branch changes the briefing of ${missing.length === 1 ? "an eval case" : `${missing.length} eval cases`} of the plugin suite, as afk regenerated it at your head, and no run of ${missing.length === 1 ? "it" : "them"} through \`run_eval\` at a commit that reads the same text is recorded on this todo (rule 1.2.1). No Verify was asked for. Run each at your pushed head, then ask again:\n${calls}\nWhere a case doesn't cover what your change does, name it in \`uncovered\` with why instead, and your Verify judges the reason.`;
}

/** The record's words where no case's briefing changes at the head, which the brief leaves out. */
export const NO_CASE_CHANGED = "no eval case's briefing changes at this head";

/** What the brief reads of the gate at this head, in the run's own record: each changed case, its run or the Do's reason quoted, or that none changed. */
export function evalCasesWords(judged: CasesJudged): string {
  const ran = judged.ran.map((r) => `- ${r.case}: run ${r.run} through run_eval at ${r.commit.slice(0, 12)}, whose text of the case is the head's`);
  const why = judged.uncovered.map((u) => `- ${u.case}: not run; the Do says it doesn't cover the change: ${JSON.stringify(u.why)}`);
  const missing = judged.missing.map((c) => `- ${c}: neither run nor named`);
  const lines = [...ran, ...why, ...missing];
  if (lines.length === 0) return NO_CASE_CHANGED;
  return `each eval case whose briefing changes at this head, as afk regenerated the suite there; judge each reason quoted against rule 1.2.1:\n${lines.join("\n")}`;
}
