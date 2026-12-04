import { existsSync, readdirSync, statSync } from "node:fs";
import { builtinModules } from "node:module";
import path from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { ROOT, parseModule as parse, resolveImport as resolve, runtimeImports } from "./guardrails/imports";

/**
 * Nothing the browser loads reaches the store or the agent SDK (AFK-1167).
 *
 * A `"use client"` module and everything it imports, transitively, is in the
 * browser's bundle. The landing checks run `tsc` and the suites, never
 * `next build`, so a client module that reaches the server's side typechecks
 * and passes. AFK-1053 landed `answers-queued.ts` importing
 * `account-holder.ts`, which reaches `owners.ts`, `db.ts` and the agent SDK:
 * `next build` failed on `fs`, and Inbox, Backlog, Activity and Audit
 * answered 500 on every tier until d6854c2. This walks the same graph the
 * bundler does, from every client module, and names the path to anything
 * the browser must never load.
 *
 * The graph is the one `guardrails/imports.ts` reads (type-only imports
 * erased, packages named but not walked into), shared with the guardrail
 * import ratchet (AFK-2036).
 */

const SRC = path.join(ROOT, "src");

/** Why the browser must never load it, by repo-relative path or package. */
function forbidden(target: string): string | null {
  if (target.startsWith("src/lib/store/")) return "the store";
  if (["src/lib/session-manager.ts", "src/lib/live-session.ts", "src/lib/session-ending.ts", "src/lib/session-events.ts"].includes(target)) return "the session manager";
  if (target === "@anthropic-ai/claude-agent-sdk" || target.startsWith("@anthropic-ai/claude-agent-sdk/")) {
    return "the agent SDK";
  }
  if (target.startsWith("node:") || builtinModules.includes(target)) return "a Node built-in";
  return null;
}

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name.startsWith(".")) continue;
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) sourceFiles(full, out);
    else if (/\.(ts|tsx|mts|js|mjs)$/.test(name) && !name.endsWith(".d.ts") && !/\.(test|guard)\.tsx?$/.test(name)) {
      out.push(full);
    }
  }
  return out;
}

function isClientModule(source: ts.SourceFile): boolean {
  for (const statement of source.statements) {
    if (!ts.isExpressionStatement(statement) || !ts.isStringLiteral(statement.expression)) return false;
    if (statement.expression.text === "use client") return true;
  }
  return false;
}

/** Each forbidden module a client module reaches, with the chain that reaches it. */
function offences(entries: string[]): string[] {
  const found: string[] = [];
  // Where each module was first reached from: a breadth-first walk, so each
  // chain reported is a shortest one.
  const parent = new Map<string, string | null>();
  const queue: string[] = [];
  for (const entry of entries) {
    parent.set(entry, null);
    queue.push(entry);
  }
  const chain = (target: string) => {
    const links = [target];
    for (let at = parent.get(target); at; at = parent.get(at)) links.unshift(at);
    return links.join(" → ");
  };
  while (queue.length) {
    const file = queue.shift()!;
    for (const specifier of runtimeImports(parse(path.join(ROOT, file)))) {
      const target = resolve(specifier, path.join(ROOT, file));
      if (parent.has(target)) continue;
      parent.set(target, file);
      const why = forbidden(target);
      if (why) found.push(`${chain(target)} (${why})`);
      else if (target.startsWith("src/") && existsSync(path.join(ROOT, target))) queue.push(target);
    }
  }
  return found;
}

describe("the browser's bundle", () => {
  const clients = sourceFiles(SRC)
    .filter((file) => isClientModule(parse(file)))
    .map((file) => path.relative(ROOT, file));

  it("finds the client modules", () => {
    expect(clients.length).toBeGreaterThan(50);
  });

  it("never reaches the store, the session manager, the agent SDK or Node's built-ins", () => {
    expect(offences(clients)).toEqual([]);
  });
});
