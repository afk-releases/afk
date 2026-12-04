import { readdirSync, statSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { onTree, walkTree } from "./tree-walk.guard";

// A plain copy of the compiler's exports, as module-state.test.ts reads them: through the module runner's import, each `ts.isX` a walk calls costs about four times as much.
const TS: typeof ts = { ...ts };

/**
 * No date afk draws is worded by the browser's locale (AFK-1991).
 *
 * `toLocaleString` on a moment reads "10/21/2026, 10:11:55 AM" in an en-US
 * browser and "21/10/2026, 10:11:55" in an en-GB one; afk says it one way,
 * "21 Oct 2026, 10:11", through date-fns (`moment-words.ts`). So a call to
 * `toLocaleDateString` or `toLocaleTimeString` fails here wherever it is,
 * and so does `toLocaleString` on a `new Date(…)` or with no locale named.
 * A number formatted for money or a count names its locale and stays out.
 *
 * Read by the TypeScript parser, so a comment that names one of them, or
 * script text afk hands a browser to run, is the text it is, and passes.
 */

const ROOT = path.resolve(__dirname, "../..");
const SCANNED = ["src/components", "src/app", "src/lib"];

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name.startsWith(".")) continue;
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) sourceFiles(full, out);
    else if (/\.(ts|tsx|mts)$/.test(name) && !name.endsWith(".d.ts") && !/\.(test|guard)\./.test(name)) out.push(full);
  }
  return out;
}

/** Each call in `text` that words a date by the reader's locale, as `line: call`. */
function localeDates(fileName: string, text: string, source = TS.createSourceFile(fileName, text, TS.ScriptTarget.Latest, true)): string[] {
  const found: string[] = [];
  const visit = (node: ts.Node): void => {
    if (TS.isCallExpression(node) && TS.isPropertyAccessExpression(node.expression)) {
      const name = node.expression.name.text;
      const receiver = node.expression.expression;
      const first = node.arguments[0];
      const unnamed = !first || (TS.isIdentifier(first) && first.text === "undefined");
      const onDate = TS.isNewExpression(receiver) && TS.isIdentifier(receiver.expression) && receiver.expression.text === "Date";
      if (name === "toLocaleDateString" || name === "toLocaleTimeString" || (name === "toLocaleString" && (unnamed || onDate))) {
        const { line } = source.getLineAndCharacterOfPosition(node.getStart(source));
        found.push(`${line + 1}: ${node.getText(source).slice(0, 80)}`);
      }
    }
    TS.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

const offenders: string[] = [];
onTree({
  files: () => SCANNED.flatMap((dir) => sourceFiles(path.join(ROOT, dir))),
  read: (file, text, source) => offenders.push(...localeDates(file, text, source()).map((at) => `${path.relative(ROOT, file)}:${at}`)),
});

describe("dates afk draws", () => {
  it("are never worded by the browser's locale", () => {
    walkTree();
    expect(offenders).toEqual([]);
  });

  it("finds a moment worded by the locale, and leaves a count with its locale named", () => {
    const text = [
      "// toLocaleString() in a comment is words",
      "const a = new Date(at).toLocaleString();",
      'const b = d.toLocaleDateString("en-GB", { weekday: "short" });',
      "const c = startedAt.toLocaleTimeString();",
      "const e = when.toLocaleString(undefined, { month: 'short' });",
      'const f = n.toLocaleString("en-GB");',
      'const g = new Date(at).toLocaleString("en-GB");',
    ].join("\n");
    expect(localeDates("x.ts", text).map((l) => Number(l.split(":")[0]))).toEqual([2, 3, 4, 5, 7]);
  });
});
