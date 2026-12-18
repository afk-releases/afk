import { readFileSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { describe, expect, it, vi } from "vitest";
import { sessionFactory, type SessionFactories } from "./session-factories";

// The revive a client's move calls, seen rather than run (AFK-6048).
const followed = vi.hoisted(() => [] as unknown[]);
vi.mock("./session-revives", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./session-revives")>()),
  followClientMove: async (move: unknown) => void followed.push(move),
}));

// Read before the wiring loads, as a test or a script that never wires it sees the seam.
const unwired = (() => {
  try {
    sessionFactory("productMcpServer");
    return null;
  } catch (e) {
    return (e as Error).message;
  }
})();

await import("./session-wire");
const { createProductMcpServer } = await import("./harness-mcp");
const { clientDocsTools } = await import("./tools/surfaces");
const { wikiTools } = await import("./tools/wiki");
const { answerStale } = await import("./tools/delivery-lead");
const { nobodyToAnswer } = await import("./inbox-address");
const { tellRole } = await import("./role-words");
const { peerTools } = await import("./tools/peers");
const { conversationTools, filingTools, tidyingTools } = await import("./tools/conversations");
const { podHelloWired } = await import("./runner-link");
const { offerPodSockets } = await import("./simulators");
const { notePodPages } = await import("./screens");
const { sessionManager } = await import("./session-manager");
const { launchManager } = await import("./session-spec");
const { clientMoved } = await import("./cells/coordinator");

describe("the session factories' wiring (AFK-5214)", () => {
  it("throws, naming the wire, where nothing wired them", () => {
    expect(unwired).toMatch(/productMcpServer is not wired: session-wire\.ts sets it at boot/);
  });

  it("is set by loading session-wire.ts, each to the module above it", () => {
    const wired: SessionFactories = { productMcpServer: createProductMcpServer, clientDocsTools, wikiTools, answerStale, nobodyToAnswer, tellRole, peerTools, conversationTools, tidyingTools, filingTools };
    for (const name of Object.keys(wired) as (keyof SessionFactories)[]) expect(sessionFactory(name)).toBe(wired[name]);
  });

  it("wires a pod's hello to the simulators and the screens (AFK-5217)", () => {
    expect(podHelloWired()).toEqual({ offerSockets: offerPodSockets, notePages: notePodPages });
  });

  it("loads the session manager, which wires the seams it sets (AFK-5226)", () => {
    expect(launchManager()).toBe(sessionManager.launches);
  });

  it("has a client's sessions follow it to its new cell, through the coordinator's hook (AFK-6048)", async () => {
    const move = { clientId: "acme", from: "old-cell", to: "new-cell" };
    await clientMoved(move);
    expect(followed).toEqual([move]);
  });

  it("is the first thing a leading server's take-over loads, before anything can start a session", () => {
    const file = path.join(import.meta.dirname, "../instrumentation.ts");
    const source = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
    const takeOver = source.statements.find((s): s is ts.FunctionDeclaration => ts.isFunctionDeclaration(s) && s.name?.text === "takeOver");
    const loads: string[] = [];
    const visit = (node: ts.Node) => {
      if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword && ts.isStringLiteralLike(node.arguments[0])) {
        loads.push(node.arguments[0].text);
      }
      ts.forEachChild(node, visit);
    };
    visit(takeOver!);
    expect(loads[0]).toBe("./lib/session-wire");
  });
});
