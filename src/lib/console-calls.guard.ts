import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { onTree, walkTree } from "./tree-walk.guard";

// A plain copy of the compiler's exports, as module-state.test.ts reads them: through the module runner's import, each `ts.isX` a walk calls costs about four times as much.
const TS: typeof ts = { ...ts };

/**
 * No server code calls `console` but the logger (AFK-2224).
 *
 * Every line the server and the cell agent write goes through `log.ts` (the
 * cell agent's own `logLine`), which writes JSON where a cluster reads it and
 * redacts as it writes. A `console` call would write a free-text line that a
 * log agent can't tell a level, a module or a request in, unredacted.
 *
 * Read by the TypeScript parser, so a `console` call inside script text afk
 * hands a pod or a browser to run (`cell-agent/templates.mts`, the journey
 * and eval scripts) is the text it is, and passes. Not held: tests and their
 * setup, the pages and components, which run in a browser, and anything a
 * "use client" file runs there; the runner and the Mac agent, which log on a
 * Mac; and scripts a person runs.
 */

const ROOT = path.resolve(__dirname, "../..");
const SCANNED = ["src", "cell-agent"];
const LOGGER = "src/lib/log.ts";

/** Files whose `console` is not the server's log, each with why: what they print is their own process's output. */
const KEPT: Record<string, string> = {
  "src/lib/job-compose.ts": "run as its own process in a check's job (`node job-compose.ts`), where what it prints is the job's result",
  // On a server, routeConsole() still sends its lines through the log where JSON is asked for.
  "src/lib/remove-tree.ts": "shipped flat into a recording's compose job with job-compose.ts (journey-kit.ts's COMPOSE_FILES), so it imports only those files and can't take log.ts",
};

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name.startsWith(".")) continue;
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) sourceFiles(full, out);
    else if (/\.(ts|tsx|mts)$/.test(name) && !name.endsWith(".d.ts")) out.push(full);
  }
  return out;
}

/** Whether a file is held: server code, not a test, a page or the logger. */
function held(rel: string, text: string): boolean {
  if (rel === LOGGER || rel in KEPT) return false;
  if (/\.(test|fixture|guard)\.|(^|\/)test-[^/]+$|(^|\/)test-setup/.test(rel)) return false;
  if (rel.startsWith("src/components/") || /^src\/app\/.*\/(page|layout|not-found|error|loading)\.tsx$/.test(rel)) return false;
  return !/^\s*["']use client["']/.test(text);
}

/** Every reference to `console` in a file's code, by line: a call, or the function handed on. */
export function consoleUses(file: string, text: string, sf = TS.createSourceFile(file, text, TS.ScriptTarget.Latest, true)): number[] {
  const lines: number[] = [];
  const visit = (n: ts.Node) => {
    if (TS.isPropertyAccessExpression(n) && TS.isIdentifier(n.expression) && n.expression.text === "console")
      lines.push(sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1);
    TS.forEachChild(n, visit);
  };
  visit(sf);
  return lines;
}

const offenders: string[] = [];
onTree({
  files: () => SCANNED.flatMap((dir) => sourceFiles(path.join(ROOT, dir))),
  read: (file, text, source) => {
    const rel = path.relative(ROOT, file);
    if (held(rel, text)) offenders.push(...consoleUses(file, text, source()).map((line) => `${rel}:${line}`));
  },
});

describe("console calls (AFK-2224)", () => {
  it("are left in no server code but the logger", () => {
    walkTree();
    expect(offenders, "write with log.info / log.warn / log.error from src/lib/log.ts").toEqual([]);
  });

  it("keep only files that still exist and still call console", () => {
    for (const rel of Object.keys(KEPT)) expect(consoleUses(rel, readFileSync(path.join(ROOT, rel), "utf8")).length, rel).toBeGreaterThan(0);
  });

  it("are read in code, never in the script text a file hands elsewhere", () => {
    const text = ['const s = `console.log("in a pod")`;', "// console.error(x)", 'log.info("m", "x");', "console.warn(y);", "f(console.error);"].join("\n");
    expect(consoleUses("x.ts", text)).toEqual([4, 5]);
  });
});
