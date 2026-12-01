/**
 * How often Do sessions keep the agent-prose rules that ask for a tool call,
 * per rule, per week and either side of the commit that added it (AFK-81).
 * The counting is `src/lib/rule-compliance.ts`'s.
 *
 *   npx tsx scripts/rule-compliance.mts --sql --from 2026-10-11 [--to 2026-10-12] [--sessions]
 *   npx tsx scripts/rule-compliance.mts --cells cells.jsonl [--cells more.jsonl …] [--json]
 *   npx tsx scripts/rule-compliance.mts --db postgres://… [--password-file f] --from 2026-09-01 [--to …]
 *
 * `--sql` prints the statement for one window, to paste into `query_history`:
 * a session reads the board's history that way and no other (the Ops policy
 * closes database `afk` to sessions), and ten seconds holds about a day of Do
 * sessions. It returns a cell per rule and day; `--sessions` prints the
 * statement under it instead, a row of counts per session, to look into one
 * day. `--cells` folds what came back: one JSON object per line, either a cell
 * or a whole `query_history` result (`{"columns":[…],"rows":[[…]]}`), so the
 * results can be saved as they are. A later file's cell replaces an earlier
 * one for the same rule, day and side, so days can be gathered again, whole,
 * into a file of their own. Only counts leave either statement, never transcript text.
 *
 * `--db` runs it a day at a time on a connection of its own, for whoever holds
 * one: a test copy's store, or a person with the replica's history role.
 */
import { readFileSync } from "node:fs";
import { cellsSql, formatReport, report, sessionRowsSql, type Cell } from "../src/lib/rule-compliance";

const args = process.argv.slice(2);
const flag = (name: string) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const flags = (name: string) => args.flatMap((a, i) => (a === name && args[i + 1] ? [args[i + 1]] : []));
const DAY = 86_400_000;

function fromFiles(paths: string[]): Cell[] {
  const cells = new Map<string, Cell>();
  for (const path of paths) {
    // within a file, a day split across windows sums; across files, the later file's day wins
    const file = new Map<string, Cell>();
    const put = (cell: Cell) => {
      const key = `${cell.rule} ${cell.day} ${cell.before}`;
      const had = file.get(key);
      file.set(key, had ? sum(had, cell) : cell);
    };
    for (const line of readFileSync(path, "utf8").split("\n")) {
      if (!line.trim()) continue;
      const parsed = JSON.parse(line) as Cell | { columns: string[]; rows: unknown[][] };
      if ("columns" in parsed) {
        for (const values of parsed.rows) put(Object.fromEntries(parsed.columns.map((c, i) => [c, values[i]])) as unknown as Cell);
      } else put(parsed);
    }
    for (const [key, cell] of file) cells.set(key, cell);
  }
  return [...cells.values()];
}

const COUNTS = ["sessions", "applied", "kept", "total", "spent", "messages", "duration_ms"] as const;
const sum = (a: Cell, b: Cell): Cell => ({ ...a, ...Object.fromEntries(COUNTS.map((k) => [k, Number(a[k]) + Number(b[k])])) });

async function fromDb(url: string): Promise<Cell[]> {
  const { default: postgres } = await import("postgres");
  const passwordFile = flag("--password-file");
  const sql = postgres(url, {
    ...(passwordFile ? { pass: readFileSync(passwordFile, "utf8").trim() } : {}),
    max: 1,
    onnotice: () => {},
    connection: { application_name: "afk-rule-compliance" },
  });
  const from = new Date(flag("--from") ?? "2026-08-27");
  const to = new Date(flag("--to") ?? Date.now());
  const cells: Cell[] = [];
  try {
    for (let t = from.getTime(); t < to.getTime(); t += DAY) {
      const window = { from: new Date(t), to: new Date(Math.min(t + DAY, to.getTime())) };
      const got = await sql.begin("read only", (tx) => tx.unsafe(cellsSql(window)));
      cells.push(...(got as unknown as Cell[]));
      process.stderr.write(`${window.from.toISOString().slice(0, 10)}: ${got.length} cells\n`);
    }
  } finally {
    await sql.end();
  }
  return cells;
}

/** Every rule sees every session, so any one rule's cells count them. */
const sessions = (all: Cell[]) => all.filter((c) => c.rule === all[0]?.rule).reduce((n, c) => n + Number(c.sessions), 0);

if (args.includes("--sql")) {
  const from = flag("--from");
  if (!from) throw new Error("--sql needs --from (and --to, a day later by default)");
  const window = { from, to: flag("--to") ?? new Date(new Date(from).getTime() + DAY) };
  console.log(args.includes("--sessions") ? sessionRowsSql(window) : cellsSql(window));
} else {
  const files = flags("--cells");
  const db = flag("--db");
  if (!files.length && !db) throw new Error("say where the cells come from: --cells <file> or --db <postgres url> (or --sql to print the statement)");
  const cells = files.length ? fromFiles(files) : await fromDb(db!);
  const reports = report(cells);
  console.log(
    args.includes("--json")
      ? JSON.stringify(reports.map(({ rule, weeks, before, after }) => ({ rule: rule.key, since: rule.since, weeks, before, after })), null, 2)
      : `# Rule compliance over ${sessions(cells)} Do sessions\n\n${formatReport(reports)}`,
  );
}
