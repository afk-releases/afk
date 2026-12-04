import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { anchorFindings, docAnchors, main, report } from "./doc-anchors.mts";

// scripts/doc-anchors.mts (AFK-9568): each shape the week to 23 Nov 2026's
// Verify rounds sent back under rule 2.11, planted in one file's base and
// head, and the shapes it leaves alone.

const BASE = `import { other } from "./other";

/** The room a pool has free. */
export interface Room {
  /** CPUs free. */
  free: number;
}

/** How much of a room is free, less the other. */
export function roomIn(r: Room): number {
  return r.free - other;
}

/** The most a pool admits at once. */
export const LIMIT = 4;

export class Pool {
  /** Whether a room admits one more. */
  admit(r: Room): boolean {
    return roomIn(r) > LIMIT;
  }
}
`;

const kinds = (base: string | null, head: string) => anchorFindings(base, head, "src/lib/pool.ts").map((f) => `${f.kind} ${f.line}`);

describe("anchorFindings", () => {
  it("lists a constant put between a function's comment and the function", () => {
    const head = BASE.replace("export function roomIn", "export const SPARE = 1;\n\nexport function roomIn");
    const f = anchorFindings(BASE, head, "src/lib/pool.ts");
    expect(f).toHaveLength(1);
    expect(f[0]).toMatchObject({ kind: "moved", line: 9 });
    expect(f[0].says).toContain("described `roomIn` at the base");
    expect(f[0].says).toContain("sits above `SPARE`");
  });

  it("lists an interface put in with its own comment, the two now stacked on it", () => {
    const head = BASE.replace("export const LIMIT", "/** A pool's shape. */\nexport interface Shape {\n  size: number;\n}\n\nexport const LIMIT");
    expect(kinds(BASE, head)).toEqual(["moved 14", "stacked 14"]);
  });

  it("lists a function put between a method's comment and the method", () => {
    const head = BASE.replace("  admit(r: Room)", "  /** Room's spare. */\n  spare(): number {\n    return 0;\n  }\n  admit(r: Room)");
    const f = anchorFindings(BASE, head, "src/lib/pool.ts");
    expect(f.map((x) => x.kind)).toEqual(["moved", "stacked"]);
    expect(f[0].says).toContain("described `Pool.admit` at the base");
  });

  it("lists a member's comment left on the next member, and a comment stacked on another", () => {
    const moved = BASE.replace("  /** CPUs free. */\n  free: number;", "  /** CPUs free. */\n  held: number;\n  free: number;");
    expect(kinds(BASE, moved)).toEqual(["moved 5"]);
    const stacked = BASE.replace("/** The most a pool admits at once. */", "/** The most a pool admits at once. */\n/** Four, as the cell gives it. */");
    expect(kinds(BASE, stacked)).toEqual(["stacked 14"]);
  });

  it("lists a delete that leaves a comment on the next declaration, which was there at the base", () => {
    const head = BASE.replace("export function roomIn(r: Room): number {\n  return r.free - other;\n}\n\n/** The most a pool admits at once. */\n", "");
    const f = anchorFindings(BASE, head, "src/lib/pool.ts");
    expect(f.map((x) => x.kind)).toEqual(["moved"]);
    expect(f[0].says).toContain("`roomIn` is gone");
  });

  it("leaves a renamed declaration that keeps its comment alone", () => {
    expect(kinds(BASE, BASE.replaceAll("roomIn", "freeIn"))).toEqual([]);
    expect(kinds(BASE, BASE.replace("export const LIMIT = 4;", "export const MOST = 4;"))).toEqual([]);
  });

  it("matches two comments of the same text in order", () => {
    const base = "/** One. */\nexport const a = 1;\n\n/** One. */\nexport const b = 2;\n";
    expect(kinds(base, base.replace("export const b", "export const c = 3;\nexport const b"))).toEqual(["moved 4"]);
    expect(kinds(base, base.replace("export const a = 1;\n", "export const a = 1;\nexport const z = 0;\n"))).toEqual([]);
  });

  it("counts a new file's first comment stacked on a declaration's own as the module's, but not a second stack", () => {
    const added = 'import { x } from "./x";\n\n/**\n * The pool module.\n */\n/** The first. */\nexport const first = x;\n\n/** A. */\n/** B. */\nexport const second = 2;\n';
    expect(kinds(null, added)).toEqual(["stacked 9"]);
  });

  it("leaves a stack main already had, however the branch rewords it, and a comment a blank line parts from what follows", () => {
    const base = "/** About the module. */\n/** The first. */\nexport const first = 1;\n";
    expect(kinds(base, base.replace("About the module.", "About the module, reworded."))).toEqual([]);
    const loose = "/**\n * The module.\n */\n\nexport const first = 1;\n";
    expect(kinds(loose, loose.replace("export const first", "export const zero = 0;\nexport const first"))).toEqual([]);
  });
});

const made: string[] = [];
afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const git = (root: string, ...args: string[]) => execFileSync("git", ["-C", root, ...args], { cwd: root, encoding: "utf8" });

function write(root: string, files: Record<string, string | null>) {
  for (const [name, text] of Object.entries(files)) {
    const at = path.join(root, name);
    if (text === null) unlinkSync(at);
    else {
      mkdirSync(path.dirname(at), { recursive: true });
      writeFileSync(at, text);
    }
  }
}

/** A repo whose main holds `src/lib/pool.ts`, a branch `work` off it carrying `after`, and main moved on past the branch's base by `later`. */
function repo(after: Record<string, string | null>, later: Record<string, string> = {}): string {
  const root = mkdtempSync(path.join(tmpdir(), "doc-anchors-"));
  made.push(root);
  git(root, "init", "-q", "-b", "main");
  git(root, "config", "user.email", "fixture@app.localhost");
  git(root, "config", "user.name", "fixture");
  write(root, { "src/lib/pool.ts": BASE, "README.md": "fixture\n" });
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "base");
  git(root, "checkout", "-q", "-b", "work");
  write(root, after);
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "work");
  git(root, "checkout", "-q", "main");
  write(root, later);
  git(root, "add", "-A");
  git(root, "commit", "-q", "--allow-empty", "-m", "later");
  return root;
}

describe("docAnchors", () => {
  it("reads a renamed file against its path at the base, from the merge base, and leaves main's own moves out", () => {
    const head = BASE.replace("export function roomIn", "export const SPARE = 1;\n\nexport function roomIn");
    // main, past the branch's base, puts a declaration between a comment and its own: not the branch's.
    const root = repo({ "src/lib/pool.ts": null, "src/lib/pools.ts": head }, { "src/lib/pool.ts": BASE.replace("export const LIMIT", "export const MAIN = 0;\nexport const LIMIT") });
    const r = docAnchors({ repo: root, base: "main", head: "work" });
    expect(r.files).toEqual(["src/lib/pools.ts"]);
    expect(r.findings.map((f) => `${f.kind} ${f.file}:${f.line}`)).toEqual(["moved src/lib/pools.ts:9"]);
    expect(r.ok).toBe(false);
    expect(report(r)).toContain("moved: src/lib/pools.ts:9: the comment that described `roomIn`");
  });

  it("passes a branch whose comments each sit above what they describe", () => {
    const root = repo({ "src/lib/pool.ts": BASE.replace("export const LIMIT = 4;", "export const LIMIT = 4;\n\n/** Spare room. */\nexport const SPARE = 1;"), "README.md": "fixture, changed\n" });
    const r = docAnchors({ repo: root, base: "main", head: "work" });
    expect(r).toMatchObject({ ok: true, findings: [], files: ["src/lib/pool.ts"] });
    expect(report(r)).toContain("ok: every doc comment sits above the declaration it described");
  });

  it("exits 0 on a clean branch, 1 where it lists a comment, and 2 on an unknown flag or a revision git can't read", () => {
    const quiet = () => {};
    const stranded = repo({ "src/lib/pool.ts": BASE.replace("export function roomIn", "export const SPARE = 1;\n\nexport function roomIn") });
    const clean = repo({ "README.md": "fixture, changed\n" });
    expect(main(["--repo", clean, "--base", "main", "--head", "work"], quiet, quiet)).toBe(0);
    expect(main(["--repo", stranded, "--base", "main", "--head", "work"], quiet, quiet)).toBe(1);
    const warned: string[] = [];
    expect(main(["--repo", clean, "--bse", "main"], quiet, (l) => warned.push(l))).toBe(2);
    expect(warned.join("\n")).toContain("usage: doc-anchors");
    expect(main(["--repo", clean, "--base", "no-such-rev", "--head", "work"], quiet, quiet)).toBe(2);
  });
});
