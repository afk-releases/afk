import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * The store's bindings (AFK-5228): one per store area, each built once in a
 * bundle over the platform's one connection, so an importer takes the area it
 * uses rather than the whole store. Three terms hold them (the tech lead's,
 * AFK-5201): every binding runs on the connection kept on `globalThis`, opened
 * with `connection.ts`'s options wherever it is opened first; no factory has a second
 * instance in a bundle, since four keep state in their closures; and a store
 * module still opens nothing as it loads.
 *
 * Nothing in this file may import a binding at its top: the first test opens
 * the connection, as a file whose first import of the store sits in a test.
 */
const DIR = __dirname;
const ROOT = path.join(DIR, "../../../..");
const bindings = readdirSync(DIR)
  .filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts") && f !== "connection.ts" && f !== "todo-writes.ts")
  .map((f) => f.slice(0, -3))
  .sort();
const source = (f: string) => readFileSync(path.join(DIR, `${f}.ts`), "utf8");

/** The names a binding withholds, which only the wrapper `todo-writes.ts` or the store calls, and the one it renames. */
const WITHHELD: Record<string, string[]> = {
  identity: ["seedRefCounter", "prefixAt", "lookup"],
  products: ["inFiling", "createTodo", "updateTodo", "writeTodoText", "appendTodoBody", "setTodoState", "closeAskByCheck"],
  needs: ["fileHold", "supersedeAsk", "addNeedsWhereNoLoop"],
  "delivery-lead": ["expireUpkeepTodo", "holdScoredTodo"],
  relationships: ["relationshipWritesRefusal", "applyRelationshipWrites"],
};
const RENAMED: Record<string, Record<string, string>> = { "limit-readings": { backfillLimitReadings: "backfillLimitReadingsFromLog" } };

type Conn = { db: { prepare(sql: string): { get(...a: unknown[]): Promise<unknown> } } };
const g = globalThis as unknown as { __afkConnection?: Conn };

describe("the store's bindings (AFK-5228)", () => {
  it("bind every area storeOver composes, once each", () => {
    const composed = [...readFileSync(path.join(DIR, "../index.ts"), "utf8").matchAll(/= (make\w+)\(/g)].map((m) => m[1]).sort();
    const bound = bindings.flatMap((b) => [...source(b).matchAll(/Area = (make\w+)\(/g)].map((m) => m[1])).sort();
    expect(bound).toEqual(composed);
  });

  it("build each area over the one connection, taking the areas it needs from their bindings", () => {
    for (const b of bindings) {
      const text = source(b);
      expect(text, b).toMatch(/Area = make\w+\(connection\.db\b/);
      expect(text, b).toMatch(/^import \{ connection \} from "\.\/connection";$/m);
      // A dependency is another binding's area, never a factory called again here.
      expect(text.match(/= make\w+\(/g), b).toHaveLength(1);
      for (const [, dep] of text.matchAll(/\b(\w+)Area\b/g)) {
        if (`${dep}Area` === text.match(/export const (\w+Area) =/)?.[1]) continue;
        expect(text, `${b} takes ${dep}Area`).toMatch(new RegExp(`^import \\{ ${dep}Area \\} from "\\./[\\w-]+";$`, "m"));
      }
    }
  });

  it("leave opening the connection to connection.ts alone", () => {
    const openers = readdirSync(DIR).filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts") && /openConnection/.test(source(f.slice(0, -3))));
    expect(openers).toEqual(["connection.ts"]);
    expect(source("connection")).toMatch(/openConnection\(\n  DB_PATH,\n  BUILDING \? \{ lazy: true, keep: true \} : \{ onWrite: nudgeForWrite, onChange: noteChange, keep: true, lazy: TESTING \},\n\)/);
  });

  it("call no area's factory anywhere but storeOver and its binding, so no bundle holds a second instance", () => {
    const callers = new Map<string, string[]>();
    const walk = (dir: string) => {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) walk(p);
        else if (/\.tsx?$/.test(e.name) && !/\.test\.tsx?$/.test(e.name)) {
          for (const [, f] of readFileSync(p, "utf8").matchAll(/(?<!function )\b(make(?:Docs|LimitReadings|Memory|Sessions))\(/g)) {
            callers.set(f, [...(callers.get(f) ?? []), path.relative(ROOT, p)].sort());
          }
        }
      }
    };
    walk(path.join(ROOT, "src"));
    expect(Object.fromEntries(callers)).toEqual({
      makeDocs: ["src/lib/store/bound/docs.ts", "src/lib/store/index.ts"],
      makeLimitReadings: ["src/lib/store/bound/limit-readings.ts", "src/lib/store/index.ts"],
      makeMemory: ["src/lib/store/bound/memory.ts", "src/lib/store/index.ts"],
      makeSessions: ["src/lib/store/bound/sessions.ts", "src/lib/store/index.ts"],
    });
  });

  it("run on the connection kept on globalThis", async () => {
    const before = g.__afkConnection;
    const { connection } = await import("./connection");
    expect(g.__afkConnection).toBe(connection);
    if (before) expect(connection).toBe(before);
    const products = await import("./products");
    // A write through one binding is on the one connection.
    const product = await products.createProduct(`Bound ${Math.random().toString(36).slice(2)}`);
    expect(await connection.db.prepare("SELECT name FROM products WHERE id = ?").get(product.id)).toEqual({ name: product.name });
  });

  it("export each area's names but those withheld, each the area's own", async () => {
    for (const b of bindings) {
      const mod = (await import(/* @vite-ignore */ path.join(DIR, `${b}.ts`))) as Record<string, unknown>;
      const [areaName] = Object.keys(mod).filter((k) => /Area$/.test(k));
      const area = mod[areaName] as Record<string, unknown>;
      const renamed = RENAMED[b] ?? {};
      const want = Object.keys(area)
        .filter((k) => !(WITHHELD[b] ?? []).includes(k))
        .map((k) => renamed[k] ?? k)
        .sort();
      expect(Object.keys(mod).filter((k) => k !== areaName).sort(), b).toEqual(want);
      for (const k of Object.keys(area)) if (!(WITHHELD[b] ?? []).includes(k)) expect(mod[renamed[k] ?? k], `${b}.${k}`).toBe(area[k]);
    }
  });
});
