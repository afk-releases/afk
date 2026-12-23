import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

/**
 * Every write control is drawn through `useWrite` (AFK-2034, ADR 0077): it
 * takes the need its route has in the route manifest, so nobody is drawn a
 * press the gate refuses them, and no component types the need in by hand.
 * A file under src/components, or a browser module under src/lib (one that
 * opens with "use client"), that imports `mutate` or sends a write `fetch`
 * itself fails here unless it is listed below (AFK-2771).
 *
 * `KEPT` are writes that aren't a control's to gate: a product's Settings
 * screen for its own native buttons and fields, which
 * Settings' fieldset disables below an Admin (a fieldset reaches no base-ui
 * widget and no portal, so a card with a Switch, a Select, a menu or a
 * dialog draws through `useWrite` instead, AFK-2771); the terminal, an Admin
 * at All clients' alone; and the writes anyone makes (push subscriptions,
 * usage). `LIB_KEPT` are src/lib's: the terminal's and the live channel's
 * tickets and the terminal's warm-up, which nobody presses, and the sender's
 * own seam. `STAGED` held the files not yet moved, and is empty since
 * AFK-2771: a file listed in any of them that no longer writes for itself
 * fails too, and `STAGED_CEILING` is its size exactly.
 */

const DIR = __dirname;

const KEPT = new Set<string>([
  "ProductSettings.tsx",
  "TerminalDrawer.tsx",
  "TerminalView.tsx",
  "SessionsList.tsx",
  "UsageRecorder.tsx",
  // A browser error's report (AFK-2872): fire and forget, as usage is.
  "BrowserErrorRecorder.tsx",
  // How long a session's page kept its reader waiting (AFK-14906): fire and forget, as usage is.
  "usePageWaits.ts",
  // The sender itself.
  "useWrite.ts",
]);

const STAGED = new Set<string>([]);

const STAGED_CEILING = 0;

/** src/lib's browser modules that write for themselves, by path from src/lib. */
const LIB_KEPT = new Set<string>([
  // The seam every sender is built on.
  "client-data.ts",
  // A ticket for the live channel as a page opens it (AFK-4617).
  "live-client.ts",
  // A ticket for each screen's socket as the screen is shown.
  "screens-client.ts",
  // The terminal's warm-up before anyone presses: an Admin at All clients' alone, as the terminal is.
  "cloud-warm.ts",
]);

const LIB = path.join(DIR, "..", "lib");

/** Every browser module under src/lib, by path from it: a module whose first statement is "use client". */
function libBrowserModules(dir = LIB, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) libBrowserModules(full, out);
    else if (/\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name) && !name.endsWith(".d.ts") && /^\s*["']use client["']/.test(readFileSync(full, "utf8"))) {
      out.push(path.relative(LIB, full));
    }
  }
  return out;
}

/** Every source file under src/components, by path from it; tests aren't controls. */
function sourceFiles(dir = DIR, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) sourceFiles(full, out);
    else if (/\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name) && !name.endsWith(".d.ts")) out.push(path.relative(DIR, full));
  }
  return out;
}

const READS = new Set(["GET", "HEAD"]);

/** Whether a module imports `mutate`, or calls `fetch` with a method that writes (or one it can't read). */
export function writesItself(file: string, text: string): boolean {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  let found = false;
  const visit = (node: ts.Node) => {
    if (found) return;
    if (
      ts.isImportDeclaration(node) &&
      ts.isStringLiteral(node.moduleSpecifier) &&
      /(^|\/)client-data$/.test(node.moduleSpecifier.text) &&
      node.importClause?.namedBindings &&
      ts.isNamedImports(node.importClause.namedBindings) &&
      node.importClause.namedBindings.elements.some((e) => (e.propertyName ?? e.name).text === "mutate")
    ) {
      found = true;
      return;
    }
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      const isFetch =
        (ts.isIdentifier(callee) && callee.text === "fetch") ||
        (ts.isPropertyAccessExpression(callee) && callee.name.text === "fetch" && ts.isIdentifier(callee.expression) && ["window", "globalThis"].includes(callee.expression.text));
      const init = node.arguments[1];
      if (isFetch && init) {
        if (!ts.isObjectLiteralExpression(init)) found = true;
        else {
          for (const p of init.properties) {
            if (ts.isSpreadAssignment(p)) found = true;
            else if (p.name && ts.isIdentifier(p.name) && p.name.text === "method") {
              const v = ts.isPropertyAssignment(p) ? p.initializer : null;
              found ||= !v || !ts.isStringLiteralLike(v) || !READS.has(v.text.toUpperCase());
            }
          }
        }
        if (found) return;
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

function writers(): string[] {
  return sourceFiles()
    .filter((f) => writesItself(f, readFileSync(path.join(DIR, f), "utf8")))
    .sort();
}

describe("write controls draw through useWrite (AFK-2034)", () => {
  it("names every file that writes for itself", () => {
    const unlisted = writers().filter((f) => !KEPT.has(f) && !STAGED.has(f));
    expect(unlisted, "draw these controls through useWrite (src/components/useWrite.ts), which reads the need from the route manifest").toEqual([]);
  });

  it("lists only files that still do", () => {
    const now = new Set(writers());
    const stale = [...KEPT, ...STAGED].filter((f) => !now.has(f));
    expect(stale, "take these out of the list: they no longer write for themselves").toEqual([]);
  });

  it("never lets the staged list grow, and lowers its ceiling as files move", () => {
    expect(STAGED.size, "move the control to useWrite rather than listing it; set STAGED_CEILING to the list's size as files move").toBe(STAGED_CEILING);
  });
});

describe("src/lib's browser modules send through their callers' senders (AFK-2771)", () => {
  const libWriters = () =>
    libBrowserModules()
      .filter((f) => writesItself(f, readFileSync(path.join(LIB, f), "utf8")))
      .sort();

  it("names every one that writes for itself", () => {
    const unlisted = libWriters().filter((f) => !LIB_KEPT.has(f));
    expect(unlisted, "take a Sender or Writer from the component that draws the control (useWrite, useWriter) rather than importing mutate").toEqual([]);
  });

  it("lists only modules that still do", () => {
    const now = new Set(libWriters());
    expect([...LIB_KEPT].filter((f) => !now.has(f)), "take these out of LIB_KEPT: they no longer write for themselves").toEqual([]);
  });

  it("reads src/lib's browser modules, the session hooks among them", () => {
    const modules = libBrowserModules();
    expect(modules).toContain("session-client.ts");
    expect(modules).toContain("stored-cards-client.ts");
  });
});

describe("what counts as writing for itself", () => {
  it.each([
    ['import { mutate } from "@/lib/client-data";', true],
    ['import { useDetail, mutate as send } from "@/lib/client-data";', true],
    ['import { useDetail } from "@/lib/client-data";', false],
    ['import { failureLine, mutate } from "./client-data";', true],
    ['import { mutate } from "../client-data";', true],
    ['fetch("/api/x", { method: "POST" });', true],
    ['window.fetch("/api/x", { method: "delete" });', true],
    ['fetch("/api/x", { method: verb });', true],
    ['fetch("/api/x", opts);', true],
    ['fetch("/api/x", { method: "GET" });', false],
    ['fetch("/api/x", { cache: "no-store" });', false],
    ['fetch("/api/x");', false],
  ])("%s → %s", (text, writes) => {
    expect(writesItself("x.tsx", text)).toBe(writes);
  });
});
