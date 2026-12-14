/**
 * Replay afk's kind reading over a set of todos and score it (AFK-14044).
 *
 *   npx tsx scripts/todo-kind-cases.mts prompts <cases.json> <dir> [--rubric file]
 *   npx tsx scripts/todo-kind-cases.mts score <cases.json> <answers.jsonl>
 *
 * `<cases.json>` is `{ product: { name, ask }, todos: [{ ref, title, body, label? }] }`:
 * each todo as the reader is shown it (an open one as it stands, a closed
 * one as its filing entry holds it, as `readOnce` in `todo-kind.ts` reads
 * it), and `label`, where given, the kind the record shows it to be, set
 * before any run.
 *
 * `prompts` writes `rubric.txt` (the rubric in use, or `--rubric`'s file)
 * and one `<ref>.txt` per todo, each built by `promptFor` as a real call
 * builds it. It is for a harness of its own where no `claude` login is to
 * hand, as in a Do's pod: put the rubric and one prompt to the model in a
 * fresh context per call, and write each reply as a line
 * `{ "ref", "run", "said" }`. `scripts/classify-todos.mts --rubric` is the
 * same comparison where a login and a store are to hand.
 *
 * `score` reads each reply with `readAnswer`, as the board does, and
 * prints each run's kinds, the replies it couldn't read, and, where the
 * cases carry labels, how many of the todos labelled proof each run read
 * as proof and how many of the rest it read as proof: the grain Plan's
 * Proving band acts at (`order.ts`).
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { RUBRIC, promptFor, readAnswer } from "../src/lib/todo-kind";

interface Cases {
  product: { name: string; ask: string };
  todos: { ref: string; title: string; body: string; label?: string }[];
}

const [mode, casesFile, target, ...flags] = process.argv.slice(2);
if (!(mode === "prompts" || mode === "score") || !casesFile || !target) {
  console.error("usage: npx tsx scripts/todo-kind-cases.mts prompts <cases.json> <dir> [--rubric file]\n       npx tsx scripts/todo-kind-cases.mts score <cases.json> <answers.jsonl>");
  process.exit(1);
}
const cases = JSON.parse(readFileSync(casesFile, "utf8")) as Cases;

if (mode === "prompts") {
  const at = flags.indexOf("--rubric");
  const rubric = at >= 0 ? readFileSync(flags[at + 1], "utf8") : RUBRIC;
  mkdirSync(target, { recursive: true });
  writeFileSync(path.join(target, "rubric.txt"), rubric);
  for (const todo of cases.todos) writeFileSync(path.join(target, `${todo.ref}.txt`), promptFor(todo, cases.product));
  console.log(`wrote the rubric and ${cases.todos.length} prompts to ${target}`);
} else {
  const label = new Map(cases.todos.map((t) => [t.ref, t.label]));
  interface Tally { kinds: Map<string, number>; unread: string[]; proofAsProof: number; restAsProof: string[] }
  const runs = new Map<string, Tally>();
  for (const line of readFileSync(target, "utf8").split("\n").filter((l) => l.trim())) {
    const { ref, run, said } = JSON.parse(line) as { ref: string; run: string | number; said: string };
    const tally: Tally = runs.get(String(run)) ?? { kinds: new Map(), unread: [], proofAsProof: 0, restAsProof: [] };
    runs.set(String(run), tally);
    const kind = readAnswer(said)?.kind ?? null;
    if (!kind) tally.unread.push(ref);
    tally.kinds.set(kind ?? "unread", (tally.kinds.get(kind ?? "unread") ?? 0) + 1);
    if (kind === "proof" && label.get(ref) === "proof") tally.proofAsProof += 1;
    if (kind === "proof" && label.get(ref) && label.get(ref) !== "proof") tally.restAsProof.push(ref);
  }
  const proofCases = cases.todos.filter((t) => t.label === "proof").length;
  const restCases = cases.todos.filter((t) => t.label && t.label !== "proof").length;
  for (const [run, tally] of runs) {
    console.log(`run ${run}: ${[...tally.kinds].map(([k, n]) => `${k} ${n}`).join(" · ")}`);
    if (tally.unread.length) console.log(`  unread: ${tally.unread.join(", ")}`);
    if (proofCases + restCases) {
      console.log(`  labelled proof read as proof: ${tally.proofAsProof} of ${proofCases}; the rest read as proof: ${tally.restAsProof.length} of ${restCases}${tally.restAsProof.length ? ` (${tally.restAsProof.join(", ")})` : ""}`);
    }
  }
}
