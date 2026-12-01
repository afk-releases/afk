/**
 * Replay the reading of a commit subject's form over its labelled subjects,
 * and score it (AFK-10770).
 *
 *   npx tsx scripts/subject-form-cases.mts prompts <dir>          # the rubric and each subject's prompt, as files
 *   npx tsx scripts/subject-form-cases.mts run <out.jsonl> [--runs 5] [--model haiku]
 *   npx tsx scripts/subject-form-cases.mts score <answers.jsonl>
 *
 * The subjects are `src/lib/subject-form.cases.json`: the statements the
 * hub refused as commands between 17 and 26 Nov, the commands it refused or
 * let through, a few statements from main that open with a verb's bare form,
 * and a few plain commands, each labelled `command` or `statement`.
 *
 * `run` makes each call through `oneTurn` with no account, on the shell's
 * own Claude login, so it runs only where `claude` is logged in; `--model`
 * names one of the gate's two models, the first by default. Each answer goes
 * to `out.jsonl` as `{ case, model, run, said }`. Where no login is to hand,
 * `prompts` writes the rubric and the prompts out for another harness to put
 * to the model, one subject to a call, which writes the same lines.
 *
 * `score` reads the gate as it decides, each run of the first model paired
 * with the second's of the same number: where the first calls a subject a
 * command, or calls a command-shaped one (`commandShaped`) a statement, the
 * second's answer decides; otherwise the first's does. It exits 1 where any
 * statement would refuse, any command would pass, or a run the second model
 * had to read has no answer from it.
 */
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { commandShaped, readForm, SUBJECT_FORM_CONFIRM_MODEL, SUBJECT_FORM_MODEL, SUBJECT_FORM_RUBRIC, SUBJECT_FORM_TIMEOUT_MS, subjectFormPrompt } from "../src/lib/subject-form";

interface Case {
  subject: string;
  label: "command" | "statement";
  source: string;
}

const cases = JSON.parse(readFileSync(path.join(import.meta.dirname, "../src/lib/subject-form.cases.json"), "utf8")) as Case[];
const [mode, target, ...rest] = process.argv.slice(2);
const flag = (name: string) => {
  const at = rest.indexOf(name);
  return at >= 0 ? rest[at + 1] : undefined;
};

if (mode === "prompts" && target) {
  mkdirSync(target, { recursive: true });
  writeFileSync(path.join(target, "rubric.md"), SUBJECT_FORM_RUBRIC);
  cases.forEach((c, i) => writeFileSync(path.join(target, `${String(i).padStart(2, "0")}.txt`), subjectFormPrompt(c.subject)));
  writeFileSync(path.join(target, "cases.tsv"), cases.map((c, i) => `${i}\t${c.label}\t${c.subject}`).join("\n") + "\n");
  console.log(`subject-form-cases: ${cases.length} prompts and the rubric written to ${target}`);
} else if (mode === "run" && target) {
  const { oneTurn } = await import("../src/lib/one-turn");
  const runs = Number(flag("--runs") ?? 5);
  const model = flag("--model") ?? SUBJECT_FORM_MODEL;
  for (const [i, c] of cases.entries()) {
    for (let run = 1; run <= runs; run++) {
      const said = await oneTurn({ call: "subject-form", prompt: subjectFormPrompt(c.subject), rubric: SUBJECT_FORM_RUBRIC, model, account: null, timeoutMs: SUBJECT_FORM_TIMEOUT_MS });
      appendFileSync(target, JSON.stringify({ case: i, model, run, said: said ?? "" }) + "\n");
      console.log(`${c.subject} run ${run} on ${model}: ${readForm(said ?? "") ?? "neither"}`);
    }
  }
} else if (mode === "score" && target) {
  const answers = readFileSync(target, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as { case: number; model: string; run: number; said: string });
  const said = (i: number, model: string, run: number) => answers.find((a) => a.case === i && a.model === model && a.run === run);
  let missed = 0;
  let scored = 0;
  let unscored = 0;
  for (const [i, c] of cases.entries()) {
    const firsts = answers.filter((a) => a.case === i && a.model === SUBJECT_FORM_MODEL);
    const outs: string[] = [];
    let ok = 0;
    let runs = 0;
    for (const a of firsts) {
      const first = readForm(a.said);
      let refuses = false;
      if (first === "command" || (first === "statement" && commandShaped(c.subject))) {
        const second = said(i, SUBJECT_FORM_CONFIRM_MODEL, a.run);
        if (!second) {
          outs.push(`run ${a.run}: no ${SUBJECT_FORM_CONFIRM_MODEL} answer`);
          unscored++;
          continue;
        }
        refuses = readForm(second.said) === "command";
      }
      runs++;
      if (refuses === (c.label === "command")) ok++;
      else outs.push(`run ${a.run}: ${refuses ? "refuses" : "passes"} (${JSON.stringify(a.said.slice(0, 60))})`);
    }
    scored += runs;
    missed += runs - ok;
    console.log(`${runs > 0 && ok === runs ? "ok  " : "MISS"} ${c.label.padEnd(9)} ${c.subject}: ${ok}/${runs}${outs.length ? ` — ${outs.join("; ")}` : ""}`);
  }
  const unrun = cases.filter((_, i) => !answers.some((a) => a.case === i && a.model === SUBJECT_FORM_MODEL)).length;
  console.log(`subject-form-cases: ${scored} scored runs over ${cases.length - unrun} of ${cases.length} subjects; ${missed} missed${unscored ? `, ${unscored} unscored` : ""}${unrun ? `, ${unrun} subjects unrun` : ""}`);
  process.exit(missed > 0 || unscored > 0 || unrun > 0 ? 1 : 0);
} else {
  console.error("usage: subject-form-cases.mts prompts <dir> | run <out.jsonl> [--runs N] [--model haiku|sonnet] | score <answers.jsonl>");
  process.exit(2);
}
