import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

/**
 * No page draws a native `<select>` (*No control is cut off*; AFK-10157). A
 * browser draws its value on one line and cuts it at its box, so on a phone
 * two choices that differ only at their end read the same, and AGENTS.md
 * asks for `@/components/ui/select`, whose value and options wrap at their
 * spaces. The allow-list's *Credential put in* and *As*, a journey's *Which
 * step* and a session's *Screen* were native until AFK-10157.
 */

const ROOTS = [path.join(__dirname), path.join(__dirname, "..", "app")];

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const at = path.join(dir, name);
    if (statSync(at).isDirectory()) return files(at);
    return /\.tsx$/.test(name) && !/\.test\.tsx$/.test(name) ? [at] : [];
  });
}

/** Each lower-case `<select>` element, as "file:line". */
function nativeSelects(file: string, text: string): string[] {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const found: string[] = [];
  const visit = (node: ts.Node) => {
    if ((ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) && node.tagName.getText(source) === "select") {
      found.push(`${file}:${source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1}`);
    }
    node.forEachChild(visit);
  };
  visit(source);
  return found;
}

describe("no page draws a native select (AFK-10157)", () => {
  it("fails on a <select>, as the allow-list's two were before AFK-10157", () => {
    const before = `export const A = () => (
  <label>
    As
    <select value={as} onChange={(e) => setAs(Number(e.target.value))}>
      <option value={0}>Authorization: Bearer …</option>
    </select>
  </label>
);
export const B = () => <select aria-label="Screen" />;`;
    expect(nativeSelects("AllowListCard.tsx", before)).toEqual(["AllowListCard.tsx:4", "AllowListCard.tsx:9"]);
  });

  it("passes the design system's Select and its parts", () => {
    const fine = `export const A = () => (
  <Select value={v}>
    <SelectTrigger aria-label="As"><SelectValue /></SelectTrigger>
  </Select>
);`;
    expect(nativeSelects("Fine.tsx", fine)).toEqual([]);
  });

  it("finds no native select in src/components or src/app", () => {
    const found = ROOTS.flatMap(files).flatMap((f) => nativeSelects(path.relative(path.join(__dirname, "..", ".."), f), readFileSync(f, "utf8")));
    expect(found).toEqual([]);
  });
});
