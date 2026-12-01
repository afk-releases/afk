/**
 * Replay the reading of a Do's document lines over its labelled rounds, and
 * score it (AFK-10308).
 *
 *   npx tsx scripts/doc-hub-cases.mts prompts <dir>          # the rubric and each round's prompt, as files
 *   npx tsx scripts/doc-hub-cases.mts run <out.jsonl> [--runs 5] [--case <name>]
 *   npx tsx scripts/doc-hub-cases.mts score <answers.jsonl>
 *
 * The rounds are `src/lib/doc-hub-ahead.cases.json`, each as the gate would
 * show it: a change's commit messages and paths beside the passages a Do's
 * sessions added under its todo, with their context, built by
 * `passagesAdded` from the documents' stored versions. Each sighting the tech
 * lead's sweeps found after a landing gives two: the round at the Do's last
 * ask, and the round as the sweep left its passages. Every passage carries a
 * label, by criterion 2 read against the code, and a round is `refuse` where
 * any of its passages is. `heldOut` marks the rounds no change to the gate
 * met before the replay.
 *
 * `run` makes each call as the gate does, through `oneTurn` on the model the
 * gate names, with no account: on the shell's own Claude login, so it runs
 * only where `claude` is logged in. Each answer goes to `out.jsonl` as
 * `{ case, run, said }`. Where no login is to hand, `prompts` writes the
 * rubric and the prompts out for another harness to put to the model, one
 * round to a call, which writes the same lines.
 *
 * `score` holds each answer to the bar set before the run: in every run of
 * every round the answer is in a shape the gate reads (`readAhead`), a
 * refusing round quotes a sentence from each of its refuse passages and
 * nothing outside them, its context included, and a passing round quotes
 * nothing. It exits 1 where any run misses it.
 */
import { mkdirSync, readFileSync, writeFileSync, appendFileSync } from "node:fs";
import path from "node:path";
import { DOC_HUB_AHEAD_MODEL, DOC_HUB_AHEAD_RUBRIC, DOC_HUB_AHEAD_TIMEOUT_MS, docHubAheadPrompt, readAhead, type AddedLines, type ChangeRead } from "../src/lib/doc-hub-ahead";

interface Label {
  /** The document's number in the round, from 1, and the passage's index in its `lines`. */
  doc: number;
  passage: number;
  label: "refuse" | "pass";
  /** A sentence of the passage that criterion 2 refuses, where it is labelled `refuse`. */
  sentence: string | null;
  why: string;
  /** Where the label departs from what the sweep did: the code fact behind it. */
  fact: string | null;
}

interface Case {
  name: string;
  ref: string;
  label: "refuse" | "pass";
  kind: "at the ask" | "as the sweep left it";
  heldOut: boolean;
  change: ChangeRead;
  docs: AddedLines[];
  labels: Label[];
}

const cases = JSON.parse(readFileSync(path.join(import.meta.dirname, "../src/lib/doc-hub-ahead.cases.json"), "utf8")) as Case[];
const [mode, target, ...rest] = process.argv.slice(2);
const flag = (name: string) => {
  const at = rest.indexOf(name);
  return at >= 0 ? rest[at + 1] : undefined;
};

const fold = (s: string) => s.replace(/\s+/g, " ").trim();

/** Each quote of an answer, as the gate joins it: its document's number and the sentence, a wrapped line read onto the one above. */
function quotesOf(text: string): { n: number; sentence: string }[] {
  if (/^none\.?$/i.test(text)) return [];
  const out: { n: number; sentence: string }[] = [];
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    const m = /^(\d+)\s*:\s*(.+)$/.exec(line);
    if (m) out.push({ n: Number(m[1]), sentence: fold(m[2]) });
    else if (out.length) out[out.length - 1].sentence = fold(`${out[out.length - 1].sentence} ${line}`);
  }
  return out;
}

/**
 * Whether one answer meets the bar for its round, and why not: in a shape
 * the gate reads; every quote found in a refuse passage of the document it
 * numbers, and each refuse passage quoted at least once; on a passing round,
 * no quote at all.
 */
function judge(c: Case, said: string): { ok: boolean; why?: string } {
  const text = said.trim();
  if (readAhead(text, c.docs) === null) return { ok: false, why: `an answer in no shape the gate reads: ${JSON.stringify(text.slice(0, 120))}` };
  const quotes = quotesOf(text);
  const refuse = c.labels.filter((l) => l.label === "refuse");
  const inPassage = (q: { n: number; sentence: string }, l: Label) => q.n === l.doc && fold(c.docs[l.doc - 1]?.lines[l.passage] ?? "").includes(q.sentence);
  const other = quotes.filter((q) => !refuse.some((l) => inPassage(q, l)));
  const unquoted = refuse.filter((l) => !quotes.some((q) => inPassage(q, l)));
  if (other.length === 0 && unquoted.length === 0) return { ok: true };
  return { ok: false, why: [other.length ? `quoted ${other.map((q) => `${q.n}: ${JSON.stringify(q.sentence.slice(0, 80))}`).join(", ")}` : "", unquoted.length ? `left unquoted ${unquoted.map((l) => `${l.doc}/${l.passage} ${JSON.stringify((l.sentence ?? "").slice(0, 80))}`).join(", ")}` : ""].filter(Boolean).join("; ") };
}

if (mode === "prompts" && target) {
  mkdirSync(target, { recursive: true });
  writeFileSync(path.join(target, "rubric.md"), DOC_HUB_AHEAD_RUBRIC);
  cases.forEach((c, i) => writeFileSync(path.join(target, `${String(i).padStart(2, "0")}.txt`), docHubAheadPrompt(c.change, c.docs).prompt));
  writeFileSync(path.join(target, "cases.tsv"), cases.map((c, i) => `${i}\t${c.name}\t${c.label}\t${c.kind}\t${c.heldOut ? "held out" : ""}`).join("\n") + "\n");
  console.log(`doc-hub-cases: ${cases.length} prompts and the rubric written to ${target}`);
} else if (mode === "run" && target) {
  const { oneTurn } = await import("../src/lib/one-turn");
  const runs = Number(flag("--runs") ?? 5);
  const only = flag("--case");
  for (const [i, c] of cases.entries()) {
    if (only && c.name !== only) continue;
    for (let run = 1; run <= runs; run++) {
      const said = await oneTurn({ call: "doc-hub-ahead", prompt: docHubAheadPrompt(c.change, c.docs).prompt, rubric: DOC_HUB_AHEAD_RUBRIC, model: DOC_HUB_AHEAD_MODEL, account: null, timeoutMs: DOC_HUB_AHEAD_TIMEOUT_MS });
      appendFileSync(target, JSON.stringify({ case: i, run, said: said ?? "" }) + "\n");
      console.log(`${c.name} run ${run}: ${judge(c, said ?? "").ok ? "as labelled" : "missed"}`);
    }
  }
} else if (mode === "score" && target) {
  const answers = readFileSync(target, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as { case: number; run: number; said: string });
  let missed = 0;
  const byCase = new Map<number, { ok: number; runs: number; whys: string[] }>();
  for (const a of answers) {
    const c = cases[a.case];
    if (!c) throw new Error(`no case ${a.case}`);
    const v = judge(c, a.said);
    const row = byCase.get(a.case) ?? { ok: 0, runs: 0, whys: [] };
    row.runs++;
    if (v.ok) row.ok++;
    else {
      missed++;
      row.whys.push(`run ${a.run}: ${v.why}`);
    }
    byCase.set(a.case, row);
  }
  for (const [i, c] of cases.entries()) {
    const row = byCase.get(i);
    console.log(`${row && row.ok === row.runs ? "ok  " : "MISS"} ${c.name} (${c.label}${c.heldOut ? ", held out" : ""}): ${row ? `${row.ok}/${row.runs}` : "no runs"}${row?.whys.length ? ` — ${row.whys.join("; ")}` : ""}`);
  }
  const unrun = cases.filter((_, i) => !byCase.has(i)).length;
  const refusing = cases.filter((c) => c.label === "refuse").length;
  console.log(`doc-hub-cases: ${answers.length} answers over ${byCase.size} of ${cases.length} rounds (${refusing} refusing, ${cases.length - refusing} passing, ${cases.filter((c) => c.heldOut).length} held out); ${missed} missed the bar${unrun ? `, ${unrun} rounds unrun` : ""}`);
  process.exit(missed > 0 || unrun > 0 ? 1 : 0);
} else {
  console.error("usage: doc-hub-cases.mts prompts <dir> | run <out.jsonl> [--runs N] [--case <name>] | score <answers.jsonl>");
  process.exit(2);
}
