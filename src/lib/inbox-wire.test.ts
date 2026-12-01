import { readFileSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { beforeAll, describe, expect, it } from "vitest";
import { chromeInbox, forgetInboxSummary } from "./inbox-summary";
import { openInboxItems } from "./domain/activity";

// Read before the wiring loads, and before the suite's setup wires it, as a server that never loads the wire sees the seam.
const unwired = await chromeInbox().then(
  () => null,
  (e: Error) => e.message,
);

await import("./inbox-wire");
const { sharedInbox } = await import("./inbox");
const { macPerson } = await import("./people");

// A Mac's one person is made at boot, before anything reads who an item is for (AFK-1040).
beforeAll(async () => {
  await macPerson();
});

describe("the Inbox summary's wiring (AFK-6495)", () => {
  it("throws, naming the wire, where nothing wired it", () => {
    expect(unwired).toMatch(/inbox-wire\.ts sets it, and instrumentation\.ts loads that at boot/);
  });

  it("is kept from the shared Inbox once inbox-wire.ts has loaded", async () => {
    forgetInboxSummary();
    const summary = await chromeInbox();
    expect(summary.keys).toEqual(openInboxItems(await sharedInbox()).map((i) => i.key));
  });

  it("is loaded by every server's register before the lease, so a standby's pre-warm finds it wired (AFK-9039)", () => {
    const file = path.join(import.meta.dirname, "../instrumentation.ts");
    const source = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
    const register = source.statements.find((s): s is ts.FunctionDeclaration => ts.isFunctionDeclaration(s) && s.name?.text === "register");
    // Each dynamic import and each call by name, in the order register's body reaches them.
    const reached: string[] = [];
    const visit = (node: ts.Node) => {
      if (ts.isCallExpression(node)) {
        if (node.expression.kind === ts.SyntaxKind.ImportKeyword && ts.isStringLiteralLike(node.arguments[0])) reached.push(node.arguments[0].text);
        else if (ts.isIdentifier(node.expression)) reached.push(`${node.expression.text}()`);
      }
      ts.forEachChild(node, visit);
    };
    visit(register!);
    const wired = reached.indexOf("./lib/inbox-wire");
    expect(wired).toBeGreaterThanOrEqual(0);
    for (const after of ["leaseOn()", "standForLeaderHere()", "takeOver()", "warmFirst()"]) expect(wired).toBeLessThan(reached.indexOf(after));
  });
});
