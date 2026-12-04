/**
 * How often agents chain possessives in what they write (AFK-1712, for
 * AFK-1713's read-back), and write things as people (AFK-3588, for AFK-3589's):
 * possessives, chains, "its", things written as people and "it" so written
 * per 1,000 words, by
 * kind — todo titles, todo bodies, documents and stored questions — over a
 * window. The counting is `src/lib/possessive-chains.ts`'s, the same detector
 * `agent-prose.test.ts` holds afk's own prompts to.
 *
 *   npx tsx scripts/possessive-count.mts --sql --from 2026-10-07 [--to 2026-10-21]
 *   npx tsx scripts/possessive-count.mts --rows rows.jsonl [--rows more.jsonl …] [--json]
 *   npx tsx scripts/possessive-count.mts --db postgres://… [--password-file f] --from 2026-10-07 [--to …]
 *
 * `--sql` prints the statement, to paste into `query_history`: a session reads
 * the board that way and no other, and only counts leave it, a row per day and
 * kind. A day of the board took under a second on 21 Oct 2026, so a fortnight
 * fits in one call. `--rows` folds what came back: one JSON object per line,
 * either a row or a whole `query_history` result (`{"columns":[…],"rows":[[…]]}`).
 * `--db` runs it on a connection of its own, for whoever holds one.
 *
 *   npx tsx scripts/possessive-count.mts --source [--json]
 *
 * `--source` counts afk's own text in the tree it runs in (AFK-3588), for a
 * before and an after around a rewrite: the prompts (the literals of the
 * files that brief and wake an agent, every tool file, and the skills'
 * markdown), the JSX text of `src/components` and `src/app`, as AFK-1701
 * counted the screens, and the literals of the `*-words.ts` files that write
 * a screen's words from `src/lib`. `RETIRED_WAKE_TASKS` is left out, since
 * no agent is sent it again. A literal is read whole, so a class name
 * or a key adds words that are not prose, and the rates run a little low.
 *
 *   npx tsx scripts/possessive-count.mts --strings [--at <commit>] [--since <day>] [--json]
 *
 * `--strings` reads screen copy string by string (AFK-7215, for AFK-7216's
 * read-back): every string literal, template literal and JSX text in the
 * non-test `.ts` and `.tsx` files under `SCREEN_COPY`'s paths, as the tree
 * stands at `--at` (HEAD by default), read from git so no checkout is
 * needed. Each string gets `possessiveCounts`, its words, and the commit and
 * day that last wrote it, by `git blame` at that commit: the newest commit
 * among the lines the string spans. The table gives the whole, the two
 * folders the UX standard's `Applies to:` line left out (`src/lib/domain`
 * and `src/lib/inbox`), and what the rewording leaves alone (guardrail files
 * and `role-copy.ts`); `--since` adds the strings last written from that day
 * on. `--json` prints every string with "its" or a thing written as a person.
 * Module names and literal types are left out, as `--source` leaves them.
 * AFK-7188's plan counted them as words, so its rates ran a little low: 3.24
 * and 4.79 "its" per 1,000 words at e53cb49 and 290bd84, where this mode
 * reads 3.47 and 5.14. The paths, the exclusions and the string walk are
 * `src/lib/screen-strings.ts`'s, which `screen-its.guard.ts` reads too
 * (AFK-12321). The last row adds the files the guard reads beside the
 * paths, those b84fe0b reworded and those the UX standard's `Applies to:`
 * line has named since 290bd84; the rows above leave them out.
 *
 *   npx tsx scripts/possessive-count.mts --its-baseline [--at <commit>]
 *
 * `--its-baseline` writes `src/lib/screen-its.json` from the tree at `--at`
 * (HEAD by default): the "its" in each file the guard reads, keeping the
 * reason each entry already gives (AFK-12321).
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import ts from "typescript";
import { possessiveCounts, possessiveCountsSql } from "../src/lib/possessive-chains";
import { CHILD_OUTPUT_BYTES } from "../src/lib/child-output";
import { parseGuardrails } from "../src/lib/guardrails/manifest";
import {
  ADDED, BESIDE_PATHS, LEFT_ALONE, NEVER_SENT, fileStrings, inScreenPaths, itsGuarded, type ItsEntry,
} from "../src/lib/screen-strings";

interface Row {
  day: string;
  kind: string;
  words: number;
  possessives: number;
  chains: number;
  its: number;
  things: number;
  it_things: number;
}

const args = process.argv.slice(2);
const flag = (name: string) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const flags = (name: string) => args.flatMap((a, i) => (a === name && args[i + 1] ? [args[i + 1]] : []));
const DAY = 86_400_000;

function window(): { from: string; to: string } {
  const from = flag("--from");
  if (!from) throw new Error("say which window: --from <day> (and --to, today by default)");
  return { from, to: flag("--to") ?? new Date(Date.now() + DAY).toISOString().slice(0, 10) };
}

function fromFiles(paths: string[]): Row[] {
  const rows: Row[] = [];
  for (const path of paths) {
    for (const line of readFileSync(path, "utf8").split("\n")) {
      if (!line.trim()) continue;
      const parsed = JSON.parse(line) as Row | { columns: string[]; rows: unknown[][] };
      if ("columns" in parsed) {
        for (const values of parsed.rows) rows.push(Object.fromEntries(parsed.columns.map((c, i) => [c, values[i]])) as unknown as Row);
      } else rows.push(parsed);
    }
  }
  return rows;
}

async function fromDb(url: string): Promise<Row[]> {
  const { default: postgres } = await import("postgres");
  const passwordFile = flag("--password-file");
  const sql = postgres(url, {
    ...(passwordFile ? { pass: readFileSync(passwordFile, "utf8").trim() } : {}),
    max: 1,
    onnotice: () => {},
    connection: { application_name: "afk-possessive-count" },
  });
  try {
    return (await sql.begin("read only", (tx) => tx.unsafe(possessiveCountsSql(window())))) as unknown as Row[];
  } finally {
    await sql.end();
  }
}

const KINDS = ["title", "body", "document", "question"];
const per1000 = (n: number, words: number) => (words ? ((1000 * n) / words).toFixed(2) : "–");

function report(rows: Row[]) {
  const days = rows.map((r) => r.day).sort();
  const sum = (of: Row[]) =>
    of.reduce(
      (a, r) => ({
        words: a.words + Number(r.words), possessives: a.possessives + Number(r.possessives), chains: a.chains + Number(r.chains),
        its: a.its + Number(r.its), things: a.things + Number(r.things ?? 0), it_things: a.it_things + Number(r.it_things ?? 0),
      }),
      { words: 0, possessives: 0, chains: 0, its: 0, things: 0, it_things: 0 },
    );
  const kinds = [...KINDS, "all"].map((kind) => {
    const t = sum(kind === "all" ? rows : rows.filter((r) => r.kind === kind));
    return {
      kind, ...t, possessivesPer1000: per1000(t.possessives, t.words), chainsPer1000: per1000(t.chains, t.words),
      itsPer1000: per1000(t.its, t.words), thingsPer1000: per1000(t.things, t.words), itThingsPer1000: per1000(t.it_things, t.words),
    };
  });
  return { from: days[0], to: days[days.length - 1], kinds };
}

const ROOT = resolve(import.meta.dirname, "..");

/** Every file under a directory of the tree whose name passes, tests left out. */
function filesUnder(dir: string, keep: (name: string) => boolean): string[] {
  return readdirSync(join(ROOT, dir), { withFileTypes: true, recursive: true })
    .filter((e) => e.isFile() && keep(e.name) && !/\.test\.tsx?$/.test(e.name))
    .map((e) => join(e.parentPath, e.name));
}

/** The words a source file can show or send: its string and template literals, and with `jsxOnly` its JSX text alone. */
function sourceWords(path: string, jsxOnly = false): string {
  const source = ts.createSourceFile(path, readFileSync(path, "utf8"), ts.ScriptTarget.Latest, true,
    path.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const out: string[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node) || ts.isLiteralTypeNode(node)) return;
    // The wakes no agent is sent again, kept word for word to recognise past sessions by.
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && NEVER_SENT.includes(node.name.text)) return;
    if (ts.isJsxText(node)) out.push(node.text);
    else if (!jsxOnly && (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node))) out.push(node.text);
    else if (!jsxOnly && ts.isTemplateExpression(node)) out.push([node.head.text, ...node.templateSpans.map((s) => s.literal.text)].join(" "));
    ts.forEachChild(node, visit);
  };
  visit(source);
  return out.join("\n");
}

const PROMPT_FILES = [
  "src/lib/preambles.ts", "src/lib/walls.ts", "src/lib/context.ts", "src/lib/wakes.ts", "src/lib/session-manager.ts",
  "src/lib/session-specs.ts", "src/lib/session-hooks.ts", "src/lib/role-copy.ts", "src/lib/session-spec.ts", "src/lib/session-rows.ts",
  "src/lib/live-sessions.ts", "src/lib/live-status.ts", "src/lib/live-presence.ts", "src/lib/session-viewers.ts",
  "src/lib/role-wakes.ts", "src/lib/role-sessions.ts",
  "src/lib/session-asking.ts", "src/lib/session-cards.ts", "src/lib/question-routes.ts", "src/lib/reach-run.ts",
  "src/lib/owed-answers.ts", "src/lib/held-answers.ts", "src/lib/answer-delivery.ts", "src/lib/session-stored-cards.ts",
  "src/lib/session-turn-ends.ts", "src/lib/session-revives.ts",
  "src/lib/do-claims.ts", "src/lib/session-accounts.ts", "src/lib/session-launcher.ts", "src/lib/session-starts.ts", "src/lib/session-runner.ts",
  "src/lib/session-messages.ts", "src/lib/session-tells.ts", "src/lib/peer-messages.ts", "src/lib/filer-reach.ts",
  "src/lib/live-session.ts", "src/lib/session-ending.ts", "src/lib/session-events.ts",
  "src/lib/harness-mcp.ts", "src/lib/guardrails/hold.ts", "src/lib/guardrails/scheduled-pass.ts",
];

/** afk's own text, by surface, as `--source` counts it. */
function sourceRows(): Row[] {
  const isTs = (n: string) => /\.tsx?$/.test(n);
  const surfaces: [string, string[]][] = [
    ["prompts", [
      ...PROMPT_FILES.map((f) => sourceWords(join(ROOT, f))),
      ...filesUnder("src/lib/tools", isTs).map((f) => sourceWords(f)),
      ...filesUnder("plugin/afk", (n) => n.endsWith(".md")).map((f) => readFileSync(f, "utf8")),
    ]],
    ["screens", ["src/components", "src/app"].flatMap((d) => filesUnder(d, (n) => n.endsWith(".tsx")).map((f) => sourceWords(f, true)))],
    ["words", filesUnder("src/lib", (n) => n.endsWith("-words.ts")).map((f) => sourceWords(f))],
  ];
  return surfaces.map(([kind, texts]) => {
    const { itThings, ...c } = possessiveCounts(texts.join("\n"));
    return { day: "tree", kind, ...c, it_things: itThings };
  });
}

interface CopyString { file: string; line: number; text: string; words: number; its: number; things: number; commit: string; day: string }

const git = (...a: string[]) => execFileSync("git", ["-C", ROOT, ...a], { encoding: "utf8", maxBuffer: CHILD_OUTPUT_BYTES });

/** The guarded paths `.afk/guardrails.yaml` names at that commit, read as plain lines. */
function guardedAt(commit: string): string[] {
  try { return parseGuardrails(git("show", `${commit}:.afk/guardrails.yaml`)); } catch { return []; }
}

/** Which commit last wrote each line of a file at a commit, and on which day. */
function blameAt(commit: string, path: string): { sha: string; day: string }[] {
  const lines: { sha: string; day: string }[] = [];
  const days = new Map<string, string>();
  let sha = "";
  for (const l of git("blame", "--porcelain", commit, "--", path).split("\n")) {
    const head = /^([0-9a-f]{40}) \d+ (\d+)/.exec(l);
    if (head) { sha = head[1]; lines[Number(head[2]) - 1] = { sha, day: "" }; continue; }
    const time = /^committer-time (\d+)/.exec(l);
    if (time) days.set(sha, new Date(Number(time[1]) * 1000).toISOString());
  }
  return lines.map((x) => ({ sha: x.sha, day: days.get(x.sha) ?? "" }));
}

/** The strings in screen copy's paths at a commit, and in the files beside them: `files` lists the paths' alone. */
function screenStrings(commit: string): { files: string[]; strings: CopyString[]; guarded: string[] } {
  const tree = git("ls-tree", "-r", "--name-only", commit, "--", "src").split("\n");
  const files = tree.filter(inScreenPaths);
  const outside = BESIDE_PATHS.filter((f) => tree.includes(f));
  const strings: CopyString[] = [];
  for (const file of [...files, ...outside]) strings.push(...stringsOf(commit, file));
  return { files, strings, guarded: guardedAt(commit) };
}

function stringsOf(commit: string, file: string): CopyString[] {
  const found = fileStrings(file, git("show", `${commit}:${file}`));
  if (!found.length) return [];
  const blame = blameAt(commit, file);
  return found.map((s) => {
    const c = possessiveCounts(s.text);
    const last = blame.slice(s.from - 1, s.to).reduce((a, b) => (b && b.day > a.day ? b : a), { sha: "", day: "" });
    return { file, line: s.from, text: s.text, words: c.words, its: c.its, things: c.things, commit: last.sha.slice(0, 9), day: last.day.slice(0, 10) };
  });
}

/**
 * `screen-its.json` as the tree stands at a commit (AFK-12321): one entry for
 * each file the guard reads that holds "its", keeping the reason an entry
 * already gives.
 */
function itsBaseline(commit: string): Record<string, ItsEntry> {
  const path = join(ROOT, ITS_BASELINE);
  const kept = (existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : {}) as Record<string, ItsEntry>;
  const guarded = guardedAt(commit);
  const counts = new Map<string, number>();
  for (const file of git("ls-tree", "-r", "--name-only", commit, "--", "src").split("\n").filter((f) => itsGuarded(f, guarded))) {
    const its = fileStrings(file, git("show", `${commit}:${file}`)).reduce((n, s) => n + possessiveCounts(s.text).its, 0);
    if (its) counts.set(file, its);
  }
  return Object.fromEntries([...counts].sort(([a], [b]) => a.localeCompare(b))
    .map(([file, its]) => [file, kept[file]?.reason ? { its, reason: kept[file].reason } : { its }]));
}

const ITS_BASELINE = "src/lib/screen-its.json";

if (args.includes("--its-baseline")) {
  const at = git("rev-parse", flag("--at") ?? "HEAD").trim();
  // One entry to a line, so a raise and its reason read as one line of the diff.
  const lines = Object.entries(itsBaseline(at)).map(([file, entry]) => `  ${JSON.stringify(file)}: ${JSON.stringify(entry)}`);
  writeFileSync(join(ROOT, ITS_BASELINE), `{\n${lines.join(",\n")}\n}\n`);
  console.log(`${ITS_BASELINE}: written from ${at.slice(0, 9)}`);
} else if (args.includes("--strings")) {
  const at = git("rev-parse", flag("--at") ?? "HEAD").trim();
  const since = flag("--since");
  const { files, strings: read, guarded } = screenStrings(at);
  const strings = read.filter((x) => inScreenPaths(x.file));
  const row = (label: string, keep: (path: string) => boolean, of: CopyString[] = strings) => {
    const s = of.filter((x) => keep(x.file));
    const t = s.reduce((a, x) => ({ words: a.words + x.words, its: a.its + x.its, things: a.things + x.things }), { words: 0, its: 0, things: 0 });
    return { label, files: new Set(s.map((x) => x.file)).size, ...t, withIts: s.filter((x) => x.its).length };
  };
  const all = () => true;
  const rows = [
    row("all", all),
    row("of which src/lib/domain and src/lib/inbox", (f) => ADDED.test(f)),
    row("without those two folders", (f) => !ADDED.test(f)),
    row("left alone (guardrail files, role-copy.ts)", (f) => LEFT_ALONE(f, guarded)),
    row("read by the pass", (f) => !LEFT_ALONE(f, guarded)),
    ...(since ? [row(`read by the pass, last written from ${since}`, (f) => !LEFT_ALONE(f, guarded), strings.filter((x) => x.day >= since))] : []),
    row("read by the guard: the pass's files, and those b84fe0b reworded or Applies to: named since", (f) => !LEFT_ALONE(f, guarded), read),
  ];
  if (args.includes("--json")) {
    console.log(JSON.stringify({ commit: at, files, rows, strings: strings.filter((x) => x.its || x.things) }, null, 2));
  } else {
    console.log(`# Screen copy at ${at.slice(0, 9)}: ${files.length} files under the paths\n`);
    console.log("| Strings | Files with strings | Words | \"its\" | Things as people | Strings with \"its\" |\n|---|---|---|---|---|---|");
    for (const r of rows) console.log(`| ${r.label} | ${r.files} | ${r.words} | ${r.its} (${per1000(r.its, r.words)}) | ${r.things} (${per1000(r.things, r.words)}) | ${r.withIts} |`);
  }
} else if (args.includes("--source")) {
  const rows = sourceRows();
  if (args.includes("--json")) console.log(JSON.stringify(rows, null, 2));
  else {
    console.log(`# Possessives and things as people in afk's own text, per 1,000 words\n`);
    console.log("| Text | Words | Possessives | Chains | \"its\" | Things as people | (\"it\") |\n|---|---|---|---|---|---|---|");
    for (const r of rows) console.log(`| ${r.kind} | ${r.words} | ${per1000(r.possessives, r.words)} | ${per1000(r.chains, r.words)} | ${per1000(r.its, r.words)} | ${per1000(r.things, r.words)} | (${per1000(r.it_things, r.words)}) |`);
  }
} else if (args.includes("--sql")) {
  console.log(possessiveCountsSql(window()));
} else {
  const files = flags("--rows");
  const db = flag("--db");
  if (!files.length && !db) throw new Error("say where the rows come from: --rows <file> or --db <postgres url> (or --sql to print the statement)");
  const r = report(files.length ? fromFiles(files) : await fromDb(db!));
  if (args.includes("--json")) console.log(JSON.stringify(r, null, 2));
  else {
    console.log(`# Possessives and things as people in what agents wrote, ${r.from} to ${r.to}, per 1,000 words\n`);
    console.log("| Text | Words | Possessives | Chains | \"its\" | Things as people | (\"it\") |\n|---|---|---|---|---|---|---|");
    for (const k of r.kinds) console.log(`| ${k.kind} | ${k.words} | ${k.possessivesPer1000} | ${k.chainsPer1000} | ${k.itsPer1000} | ${k.thingsPer1000} | (${k.itThingsPer1000}) |`);
  }
}
