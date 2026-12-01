import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { GitGraphs, isModule, treeGraph } from "./graph.mts";

const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd, encoding: "utf8" }).trim();

describe("the selection's graph, from the tree and from a commit", () => {
  let root: string;
  let first: string;
  let second: string;

  beforeAll(() => {
    root = mkdtempSync(path.join(tmpdir(), "afk-11877-graph-"));
    const write = (p: string, text: string) => {
      mkdirSync(path.dirname(path.join(root, p)), { recursive: true });
      writeFileSync(path.join(root, p), text);
    };
    write("tsconfig.json", '{ "compilerOptions": { "paths": { "@/*": ["./src/*"] } } }');
    write("src/a.ts", 'import { b } from "./b";\nexport const a = () => import("@/lazy");\n');
    write("src/b.ts", 'import type { T } from "./types";\nexport const b = 1;\n');
    write("src/types.ts", "export type T = 1;\n");
    write("src/lazy.ts", "export {};\n");
    write("src/a.test.ts", 'import { a } from "@/a";\n');
    write("README.md", "not a module\n");
    git(root, "init", "-q");
    git(root, "add", ".");
    git(root, "commit", "-qm", "one");
    first = git(root, "rev-parse", "HEAD");
    write("src/c.ts", 'import "./b";\n');
    write("src/b.ts", 'import "./c";\nexport const b = 2;\n');
    git(root, "add", ".");
    git(root, "commit", "-qm", "two");
    second = git(root, "rev-parse", "HEAD");
  });

  afterAll(() => rmSync(root, { recursive: true, force: true }));

  it("reads a commit's graph as reach.mjs reads the same tree from the disk", () => {
    const graphs = new GitGraphs(root);
    const tree = treeGraph(root);
    const at = graphs.at(second);
    expect(Object.fromEntries(at.readings.run)).toEqual(Object.fromEntries(tree.run));
    expect(Object.fromEntries(at.readings.load)).toEqual(Object.fromEntries(tree.load));
    expect(at.readings.run.get("src/a.ts")).toEqual(["src/b.ts", "src/lazy.ts"]);
    expect(at.readings.load.get("src/a.ts")).toEqual(["src/b.ts"]);
  });

  it("reads an older commit as it stood, from the same reader", () => {
    const graphs = new GitGraphs(root);
    graphs.at(second);
    const at = graphs.at(first);
    expect(at.files.has("src/c.ts")).toBe(false);
    expect(at.readings.run.get("src/b.ts")).toEqual([]);
  });

  it("takes source files as modules, never a declaration, a package's file or a hidden directory's", () => {
    expect(isModule("src/a.tsx")).toBe(true);
    expect(isModule("scripts/x.mjs")).toBe(true);
    expect(isModule("src/a.d.ts")).toBe(false);
    expect(isModule("node_modules/x/index.js")).toBe(false);
    expect(isModule(".next/server/a.js")).toBe(false);
    expect(isModule("README.md")).toBe(false);
  });
});
