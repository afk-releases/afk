import { readFileSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { BY_PLATFORM } from "./domain/todos";
import { beforeEach, describe, expect, it, vi } from "vitest";

/*
 * AFK-3404. Both readers, kind and waits, are asked on a filing and on an
 * edit of a todo's title or body, and never on afk's own appended dated
 * lines or an ask's or a trust todo's filing, which were about a third of
 * the kind calls. The queues themselves read nothing under the suite, so
 * this pins who asks.
 *
 * AFK-5227. The store asks them through `todo-readers.ts`, which
 * `todo-readers-wire.ts` sets, so this loads the wiring as the server's boot
 * does, and pins that the boot loads it first and that every wrapped name is
 * its wrapper's own.
 */
const asked = vi.hoisted(() => ({ kind: [] as string[], waits: [] as string[] }));
vi.mock("./todo-kind", async (real) => ({
  ...(await real<typeof import("./todo-kind")>()),
  classifyLater: (id: string) => void asked.kind.push(id),
}));
vi.mock("./todo-waits", async (real) => ({
  ...(await real<typeof import("./todo-waits")>()),
  readWaitsLater: (id: string) => void asked.waits.push(id),
}));

const { todoReadersWired } = await import("./todo-readers");
const wiredBefore = todoReadersWired();
await import("./todo-readers-wire");
const db = { ...(await import("./store/bound/products")), ...(await import("./store/bound/todo-writes")) };
const { BY_HUMAN } = await import("./domain/todos");

beforeEach(() => {
  asked.kind.length = 0;
  asked.waits.length = 0;
});

describe("what asks afk to read a todo (AFK-3404)", () => {
  it("a filing and an edit of its words ask both readers once each", async () => {
    const product = await db.createProduct(`Readers ${Math.random()}`);
    const todo = await db.createTodo(product.id, "A todo", BY_HUMAN, "Its words");
    expect(asked).toEqual({ kind: [todo.id], waits: [todo.id] });
    await db.updateTodo(BY_PLATFORM, todo.id, { body: "New words" });
    await db.updateTodo(BY_PLATFORM, todo.id, { title: "A new title" });
    expect(asked).toEqual({ kind: [todo.id, todo.id, todo.id], waits: [todo.id, todo.id, todo.id] });
    // A save that changes nothing asks nothing.
    await db.updateTodo(BY_PLATFORM, todo.id, { title: "A new title" });
    expect(asked.kind).toHaveLength(3);
  });

  it("an appended dated line and a filed ask ask neither", async () => {
    const product = await db.createProduct(`Readers ${Math.random()}`);
    const work = await db.createTodo(product.id, "The work", BY_HUMAN);
    asked.kind.length = 0;
    asked.waits.length = 0;
    await db.appendTodoBody(BY_PLATFORM, work.id, "**Readiness checked** by the ops manager, 2026-10-28 21:00 UTC: it needs nothing.");
    await db.fileHold({
      productId: product.id,
      hold: "ask",
      title: "Make a key",
      body: "",
      action: null,
      check: null,
      filedBy: { creator: "agent" },
      forTodos: [work.id],
    });
    expect(asked).toEqual({ kind: [], waits: [] });
  });
});

describe("the readers' wiring (AFK-5227)", () => {
  it("is set by loading todo-readers-wire.ts, never by loading the store", () => {
    // This file loaded the store's seam before the wiring, as a test or a script does.
    expect(wiredBefore).toBe(false);
    expect(todoReadersWired()).toBe(true);
    const g = globalThis as unknown as { __harnessKindBoard?: unknown; __afkWaitBoard?: unknown };
    expect(g.__harnessKindBoard).toBeDefined();
    expect(g.__afkWaitBoard).toBeDefined();
  });

  it("is the first thing the server's boot loads, before anything can file", () => {
    const file = path.join(import.meta.dirname, "../instrumentation.ts");
    const source = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
    const register = source.statements.find((s): s is ts.FunctionDeclaration => ts.isFunctionDeclaration(s) && s.name?.text === "register");
    const loads: string[] = [];
    const visit = (node: ts.Node) => {
      if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword && ts.isStringLiteralLike(node.arguments[0])) {
        loads.push(node.arguments[0].text);
      }
      ts.forEachChild(node, visit);
    };
    visit(register!);
    expect(loads[0]).toBe("./lib/todo-readers-wire");
  });
});

describe("a wrapped name (AFK-5227)", () => {
  // Each classifies, reads waits, stamps the owner (AFK-1040), tells a Do of an edit (AFK-2732) or ends live Dos on a close (AFK-804).
  const WRAPPED = ["createTodo", "fileHold", "fileHoldUnclassified", "updateTodo", "appendTodoBody", "setTodoState", "expireUpkeepTodo", "closeAskByCheck"];

  it("is the wrapper's own function in store/bound/todo-writes.ts", () => {
    // The wrappers live there since AFK-5228; the structure guard fails a wrapped name taken from any other store module.
    const file = path.join(import.meta.dirname, "store/bound/todo-writes.ts");
    const wrapper = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
    const own = new Set<string>();
    for (const s of wrapper.statements) {
      const exported = ts.canHaveModifiers(s) && ts.getModifiers(s)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
      if (ts.isFunctionDeclaration(s) && exported && s.name) own.add(s.name.text);
    }
    for (const name of WRAPPED) expect(own, `${name} is a wrapper in store/bound/todo-writes.ts`).toContain(name);
  });

  it("ends a todo's live Dos on a close and tells its Do of an edit", async () => {
    const g = globalThis as unknown as { __afkOnTodoClosed?: unknown; __afkOnTodoEdited?: unknown };
    const closed: string[] = [];
    const edited: string[] = [];
    g.__afkOnTodoClosed = async (todo: { id: string }) => void closed.push(todo.id);
    g.__afkOnTodoEdited = async (todo: { id: string }) => void edited.push(todo.id);
    try {
      const product = await db.createProduct(`Wrappers ${Math.random()}`);
      const todo = await db.createTodo(product.id, "A todo", BY_HUMAN, "Its words");
      await db.appendTodoBody(BY_PLATFORM, todo.id, "A dated line.");
      await db.updateTodo(BY_PLATFORM, todo.id, { body: "New words" });
      await db.setTodoState(BY_PLATFORM, todo.id, "closed", "done");
      expect(edited).toEqual([todo.id, todo.id]);
      expect(closed).toEqual([todo.id]);
    } finally {
      delete g.__afkOnTodoClosed;
      delete g.__afkOnTodoEdited;
    }
  });
});
