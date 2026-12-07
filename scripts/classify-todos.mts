/**
 * Give every todo that has no kind yet a kind (AFK-69).
 *
 *   npx tsx scripts/classify-todos.mts <db>            # dry run
 *   npx tsx scripts/classify-todos.mts <db> --execute  # writes
 *   npx tsx scripts/classify-todos.mts <db> --model sonnet --out answers.json
 *
 * `<db>` is a store as `HARNESS_DB` names it: a password-less `postgres://`
 * URL, its password in the file `AFK_PG_PASSWORD_FILE` names.
 *
 * A script rather than a migration, and the reason is mechanical rather
 * than stylistic: opening the store migrates it, at import in every Next
 * worker, `next build`'s parallel page-data collectors included. Three hundred CLI spawns cannot happen there — not once, and
 * certainly not once per worker. Unlike `backfillTodoCreator`, which
 * reconstructed a fact the sessions had already written down, a kind is not
 * recoverable from anything in the database: it takes a model reading the
 * body.
 *
 * Idempotent, and safe to stop: it only touches rows where `kind IS NULL` and
 * nothing has been pinned, so re-running picks up where it left off and never
 * overwrites an answer — yours or an earlier run's. Nothing else on the row
 * is written.
 *
 * `--out` records every answer — the kind *and* the line the model gave for
 * it — as JSON without writing the database. That is how the model and rubric
 * comparisons on AFK-69 were run: repeated passes over the same rows, none of
 * them touching the board, and the reasons there to diagnose from when two
 * passes disagree.
 */
import { openStore } from "../src/lib/store";
import { CLASSIFIER_MODEL, RUBRIC, classifyTodo } from "../src/lib/todo-kind";
import type { TodoKind } from "../src/lib/domain/todos";
import { readFileSync, writeFileSync } from "node:fs";

const [dbPath, ...flags] = process.argv.slice(2);
const execute = flags.includes("--execute");
// The classifier's own default, never a second literal here: this script
// spent a run announcing "model haiku" while the classifier had moved to
// Sonnet, because the default was written down twice.
const model = flagValue("--model") ?? CLASSIFIER_MODEL;
const out = flagValue("--out");
const limit = Number(flagValue("--limit") ?? 0);
/** How many CLIs at once. Matches todo-kind.ts's own cap by default. */
const concurrency = Number(flagValue("--concurrency") ?? 6);
/**
 * A candidate wording, to be scored against the one in use. This is what
 * makes a change to the rules a measurement rather than an argument: run both
 * over the same rows, compare the answers, keep the winner.
 */
const rubricFile = flagValue("--rubric");
const rubric = rubricFile ? readFileSync(rubricFile, "utf8") : RUBRIC;

function flagValue(name: string): string | undefined {
  const at = flags.indexOf(name);
  return at >= 0 ? flags[at + 1] : undefined;
}

if (!dbPath) {
  console.error(
    "usage: npx tsx scripts/classify-todos.mts <db-path> [--execute] [--model sonnet|haiku] [--rubric file.md] [--out file.json] [--limit n] [--concurrency n]",
  );
  process.exit(1);
}

const store = openStore(dbPath);
/** What this run classifies, read when `main` starts. */
let work: NonNullable<Awaited<ReturnType<typeof store.getTodo>>>[] = [];

/** Every answer, with the line the model gave for it — see `--out`. */
const answers: {
  ref: string;
  id: string;
  kind: TodoKind | null;
  size: string | null;
  landsCode: boolean | null;
  reason: string | null;
  title: string;
}[] = [];
const tally = new Map<string, number>();
let done = 0;

/** Fixed pool: `concurrency` workers pulling from one list. */
const next = (() => {
  let i = 0;
  return () => (i < work.length ? work[i++] : null);
})();

// Wrapped in a function rather than run at the top level: tsx transforms this
// file to CJS, where top-level await is not available.
async function main() {
  // The kind backfill's own scope (AFK-3404), read as filed is the server's
  // part: this reads each todo's text as it stands.
  const todos = (await Promise.all((await store.todosUnreadForKind()).map(({ id }) => store.getTodo(id)))).filter((t) => t !== null);
  work = limit > 0 ? todos.slice(0, limit) : todos;
  console.log(
    `${work.length} todos missing a kind, size or lands-code answer${limit > 0 ? ` (of ${todos.length})` : ""} · model ${model} · rubric ${rubricFile ?? "in use"} · ${
      execute ? "WRITING" : "dry run"
    }`,
  );
  await Promise.all(
    Array.from({ length: Math.min(concurrency, work.length) }, async () => {
      for (let todo = next(); todo; todo = next()) {
        const product = await store.getProduct(todo.productId);
        const answer = await classifyTodo(todo, product, model, rubric);
        const kind = answer?.kind ?? null;
        answers.push({
          ref: todo.ref,
          id: todo.id,
          kind,
          size: answer?.size ?? null,
          landsCode: answer?.landsCode ?? null,
          reason: answer?.reason ?? null,
          title: todo.title,
        });
        tally.set(kind ?? "no answer", (tally.get(kind ?? "no answer") ?? 0) + 1);
        if (execute && answer) {
          await store.setTodoReading(todo.id, answer);
        }
        done += 1;
        if (done % 25 === 0) console.log(`  ${done}/${work.length}`);
      }
    }),
  );
  report();
}

function report() {
  if (out) {
    answers.sort((a, b) => a.ref.localeCompare(b.ref));
    writeFileSync(out, JSON.stringify(answers, null, 2));
    console.log(`wrote ${answers.length} answers to ${out}`);
  }
  console.log(
    [...tally.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([kind, n]) => `${kind} ${n}`)
      .join(" · "),
  );
  if (!execute) console.log("dry run — nothing written. Pass --execute to write.");
}

void main();
