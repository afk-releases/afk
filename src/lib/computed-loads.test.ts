import { readFileSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { treeGraph } from "../../scripts/suite-select/graph.mts";
import { closure, type Edges } from "../../scripts/suite-select/select.mts";

/**
 * Every computed load the suite's selection follows is in its edges
 * (AFK-11886, criterion 7 of AFK-11815's plan, part P2). A landing's `suite`
 * runs the test files whose run-time imports reach a changed path, by
 * reach.mjs's import graph, which sees only literal specifiers. So an
 * `import()` of a computed path, or a worker thread started from a file,
 * in a module an `app` test file reaches, loads modules the graph can't
 * see, and a change to them would select none of their tests. Each such
 * module names what it loads in `scripts/suite-select/edges.json`: a test
 * file under `tests`, which the read recorder's whole run writes, or under
 * `modules`, kept by hand, where an empty list says it loads nothing of the
 * repo (a playwright-core found outside it).
 */

const ROOT = path.resolve(import.meta.dirname, "../..");

/** A test file of the `app` project's kind. */
const TEST = /\.test\.(ts|tsx|mts)$/;

/** Each computed load in a module's text, in words: an `import()` of anything but a literal, or a worker thread from a file. */
function computedLoads(file: string, text: string): string[] {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, file.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const out: string[] = [];
  const literal = (n: ts.Node | undefined) => n !== undefined && (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n));
  const isEval = (n: ts.Node | undefined) => n !== undefined && ts.isObjectLiteralExpression(n) && n.properties.some((p) => ts.isPropertyAssignment(p) && p.name.getText() === "eval" && p.initializer.kind === ts.SyntaxKind.TrueKeyword);
  const named = (e: ts.Expression) => (ts.isIdentifier(e) ? e.text : ts.isPropertyAccessExpression(e) ? e.name.text : "");
  const line = (n: ts.Node) => source.getLineAndCharacterOfPosition(n.getStart()).line + 1;
  const isImport = (n: ts.Node): n is ts.CallExpression => ts.isCallExpression(n) && n.expression.kind === ts.SyntaxKind.ImportKeyword;
  const isWorker = (n: ts.Node): n is ts.NewExpression => ts.isNewExpression(n) && named(n.expression) === "Worker";
  const visit = (n: ts.Node): void => {
    if (isImport(n) && !literal(n.arguments[0])) out.push(`${file}:${line(n)} imports a computed path`);
    if (isWorker(n) && !isEval(n.arguments?.[1])) out.push(`${file}:${line(n)} starts a worker thread from a file`);
    ts.forEachChild(n, visit);
  };
  visit(source);
  return out;
}

describe("computed loads and the suite's edges", () => {
  it("finds an import() of a computed path and a file worker, and leaves literals and eval workers alone", () => {
    const text = ['await import("./a");', "await import(`./b`);", "await import(where);", "await import(`@/app${p}/route`);", 'const s = "await import(x)";', "new Worker(new URL('./w.mjs', import.meta.url));", "new Worker(code, { eval: true });", "new threads.Worker(file);"].join("\n");
    expect(computedLoads("m.ts", text)).toEqual(["m.ts:3 imports a computed path", "m.ts:4 imports a computed path", "m.ts:6 starts a worker thread from a file", "m.ts:8 starts a worker thread from a file"]);
  });

  it("names what each module an app test file reaches loads by a computed path or as a worker's script", () => {
    const edges = JSON.parse(readFileSync(path.join(ROOT, "scripts/suite-select/edges.json"), "utf8")) as Edges;
    const readings = treeGraph(ROOT);
    const tests = [...readings.run.keys()].filter((f) => TEST.test(f) && !f.startsWith("mac-agent/"));
    const reached = closure(readings.run, tests);
    const named = (f: string) => (edges.modules !== undefined && f in edges.modules) || (TEST.test(f) && (edges.tests[f]?.length ?? 0) > 0);
    const unnamed = [...reached].filter((f) => !named(f)).flatMap((f) => computedLoads(f, readFileSync(path.join(ROOT, f), "utf8")));
    expect(unnamed, "name what each loads in scripts/suite-select/edges.json: a test file's under `tests` (a recorded run writes them), any other module's under `modules`").toEqual([]);
  });
});
