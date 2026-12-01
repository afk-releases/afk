import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

/**
 * A `Button` keeps its 44pt floor below `lg` (Q8, *A control's box meets its
 * floor at every width*; AFK-10104). Its sizes give it `h-11` there, and a
 * bare `h-auto` in its classes takes that height away, so one fails here
 * unless the same classes give it `min-h-11` back. A prefixed `lg:h-auto`
 * is the desk's own and passes. Only the words written in the element's
 * `className` are read: a class string held in a variable isn't. *+
 * Connection* and *+ Use a connection* carried `h-auto p-0` until AFK-9811,
 * and *Show query* until AFK-8359.
 */

const ROOTS = [path.join(__dirname), path.join(__dirname, "..", "app")];

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const at = path.join(dir, name);
    if (statSync(at).isDirectory()) return files(at);
    return /\.tsx$/.test(name) && !/\.test\.tsx$/.test(name) ? [at] : [];
  });
}

/** Every string a className's value writes, literally or inside a call such as `cn(…)`. */
function words(node: ts.Node): string[] {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return [node.text];
  if (ts.isTemplateExpression(node)) return [node.head.text, ...node.templateSpans.flatMap((s) => [...words(s.expression), s.literal.text])];
  const out: string[] = [];
  node.forEachChild((c) => void out.push(...words(c)));
  return out;
}

/** Each `<Button>` whose classes hold a bare `h-auto` and no `min-h-11`, as "file:line". */
function droppedFloors(file: string, text: string): string[] {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const found: string[] = [];
  const visit = (node: ts.Node) => {
    if ((ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) && node.tagName.getText(source) === "Button") {
      for (const a of node.attributes.properties) {
        if (!ts.isJsxAttribute(a) || a.name.getText(source) !== "className" || !a.initializer) continue;
        const classes = words(a.initializer).join(" ").split(/\s+/);
        if (classes.includes("h-auto") && !classes.includes("min-h-11")) {
          found.push(`${file}:${source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1}`);
        }
      }
    }
    node.forEachChild(visit);
  };
  visit(source);
  return found;
}

describe("a Button keeps its floor below lg (AFK-10104)", () => {
  it("fails on h-auto without min-h-11, as the two adds were before AFK-9811", () => {
    const before = `export const A = () => (
  <Card
    action={
      <Button size="sm" variant="link" className="h-auto p-0 text-xs" onClick={() => setAdding(true)}>
        + Connection
      </Button>
    }
  />
);
export const B = () => <Button size="sm" variant="link" className={cn("h-auto p-0", "text-xs")} />;`;
    expect(droppedFloors("ClientConnectionsCard.tsx", before)).toEqual(["ClientConnectionsCard.tsx:4", "ClientConnectionsCard.tsx:10"]);
  });

  it("passes h-auto beside min-h-11, a desk-only lg:h-auto, and other elements", () => {
    const fine = `export const A = () => (
  <>
    <Button variant="link" size="sm" className="col-span-full h-auto min-h-11 p-0 text-xs lg:min-h-0">Show query</Button>
    <Button className="lg:h-auto lg:px-0" />
    <Button size="sm" variant="link" className="text-xs">+ Connection</Button>
    <img className="h-auto max-w-full" />
  </>
);`;
    expect(droppedFloors("Fine.tsx", fine)).toEqual([]);
  });

  it("finds no Button in src/components or src/app that drops its floor", () => {
    const found = ROOTS.flatMap(files).flatMap((f) => droppedFloors(path.relative(path.join(__dirname, "..", ".."), f), readFileSync(f, "utf8")));
    expect(found).toEqual([]);
  });
});
