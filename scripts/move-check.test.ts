import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { headerLines, importLines, moveCheck, report, rewrite } from "./move-check.mts";

// scripts/move-check.mts (AFK-5965), run on fixture repos: a base commit on
// main, and a branch that moves code out of src/lib/big.ts.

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

const BIG = `/** A long module. */
import { other } from "./other";

export interface Room {
  free: number;
}

export function roomIn(r: Room): number {
  return r.free - other;
}

export const LIMIT = 4;

export function admit(r: Room): boolean {
  return roomIn(r) > LIMIT;
}
`;

/** A repo whose main holds `src/lib/big.ts` and `base`, and a branch `move` carrying `after`. */
function repo(after: Record<string, string | null>, base: Record<string, string> = {}): string {
  const root = mkdtempSync(path.join(tmpdir(), "move-check-"));
  made.push(root);
  git(root, "init", "-q", "-b", "main");
  git(root, "config", "user.email", "fixture@example.com");
  git(root, "config", "user.name", "fixture");
  write(root, {
    ".afk/guardrails.yaml": "paths:\n  - src/lib/guardrails/**\n",
    "src/lib/other.ts": "export const other = 1;\n",
    "src/lib/big.ts": BIG,
    "src/lib/caller.ts": 'import { admit } from "./big";\nexport const ok = admit({ free: 9 });\n',
    "src/lib/guardrails/fence.ts": 'import { LIMIT } from "../big";\nexport const fence = LIMIT;\n',
    ...base,
  });
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "base");
  git(root, "checkout", "-q", "-b", "move");
  write(root, after);
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "move");
  return root;
}

const BIG_AFTER = `/** A long module. */
import { other } from "./other";

export * from "./room";

export const LIMIT = 4;

export function admit(r: Room): boolean {
  return roomIn(r) > LIMIT;
}
`;

const ROOM = `/**
 * The room, moved out of big.ts.
 */
import { other } from "./other";

export interface Room {
  free: number;
}

export function roomIn(r: Room): number {
  return r.free - other;
}
`;

const check = (root: string, rewrites = []) => moveCheck({ repo: root, base: "main", head: "move", from: ["src/lib/big.ts"], main: "main", rewrites });

describe("the move check (AFK-5965)", () => {
  it("passes a clean move, with nothing new to list", () => {
    const r = check(repo({ "src/lib/big.ts": BIG_AFTER, "src/lib/room.ts": ROOM }));
    expect(r.lost).toEqual([]);
    expect(r.newInterface).toEqual([]);
    expect(r.exports).toEqual([{ file: "src/lib/big.ts", base: ["LIMIT", "Room", "admit", "roomIn"], head: ["LIMIT", "Room", "admit", "roomIn"], added: [], removed: [] }]);
    expect(r.guardrails).toEqual([]);
    expect(r.ok).toBe(true);
  });

  it("fails a line the move lost, by its file and line at the base", () => {
    const r = check(repo({ "src/lib/big.ts": BIG_AFTER, "src/lib/room.ts": ROOM.replace("r.free - other", "r.free") }));
    expect(r.lost).toEqual([{ file: "src/lib/big.ts", line: 9, text: "  return r.free - other;" }]);
    expect(r.newInterface).toEqual([{ file: "src/lib/room.ts", line: 11, text: "  return r.free;" }]);
    expect(r.ok).toBe(false);
  });

  it("lists a line the move adds, as the new interface, and passes", () => {
    const r = check(repo({ "src/lib/big.ts": BIG_AFTER, "src/lib/room.ts": `${ROOM}\nconst roomOf = roomIn;\n` }));
    expect(r.newInterface).toEqual([{ file: "src/lib/room.ts", line: 14, text: "const roomOf = roomIn;" }]);
    expect(r.ok).toBe(true);
  });

  it("fails an export the move took away", () => {
    const r = check(repo({ "src/lib/big.ts": BIG_AFTER.replace('export * from "./room";\n', 'import { roomIn, type Room } from "./room";\n'), "src/lib/room.ts": ROOM }));
    expect(r.exports[0].removed).toEqual(["Room", "roomIn"]);
    expect(r.ok).toBe(false);
  });

  it("names a guardrail path the change touches, by main's manifest", () => {
    const r = check(repo({ "src/lib/big.ts": BIG_AFTER, "src/lib/room.ts": ROOM, "src/lib/guardrails/fence.ts": 'import { LIMIT } from "../limit";\nexport const fence = LIMIT;\n' }));
    expect(r.guardrails).toEqual(["src/lib/guardrails/fence.ts"]);
    // Its import line is rewired, so it is a dropped import, not a lost line.
    expect(r.lost).toEqual([]);
    expect(r.importsDropped).toEqual([{ file: "src/lib/guardrails/fence.ts", line: 1, text: 'import { LIMIT } from "../big";' }]);
  });

  it("gives back a caller's changed line through a rewrite", () => {
    const after = { "src/lib/big.ts": BIG_AFTER, "src/lib/room.ts": ROOM, "src/lib/caller.ts": 'import { admit } from "./big";\nexport const ok = admitting({ free: 9 });\n' };
    expect(check(repo(after)).ok).toBe(false);
    const r = moveCheck({ repo: repo(after), base: "main", head: "move", from: ["src/lib/big.ts"], main: "main", rewrites: [{ regexp: "\\badmit\\(", with: "admitting(" }] });
    expect(r.lost).toEqual([]);
    expect(r.ok).toBe(true);
  });

  it("lists an import the old file drops apart from the lost lines, and passes", () => {
    const r = check(repo({ "src/lib/big.ts": BIG_AFTER.replace('import { other } from "./other";\n', ""), "src/lib/room.ts": ROOM }));
    expect(r.lost).toEqual([]);
    expect(r.importsDropped).toEqual([{ file: "src/lib/big.ts", line: 2, text: 'import { other } from "./other";' }]);
    expect(r.ok).toBe(true);
    // Here room.ts imports `other` in other words, so big.ts's line goes unmatched.
    const dropped = check(repo({ "src/lib/big.ts": BIG_AFTER.replace('import { other } from "./other";\n', ""), "src/lib/room.ts": ROOM.replace('from "./other";', 'from "./other.ts";') }));
    expect(dropped.lost).toEqual([]);
    expect(dropped.importsDropped).toEqual([{ file: "src/lib/big.ts", line: 2, text: 'import { other } from "./other";' }]);
    expect(dropped.newInterface).toEqual([]);
  });

  it("lists an added line below a lazy import in a new file", () => {
    const r = check(repo({ "src/lib/big.ts": BIG_AFTER, "src/lib/room.ts": `${ROOM}\nconst lazy = () =>\n  import("./other").then((m) => m.other);\nconst added = 2;\n` }));
    expect(r.newInterface.map((l) => l.text)).toEqual(["const lazy = () =>", '  import("./other").then((m) => m.other);', "const added = 2;"]);
  });

  it("counts a taken-away line that starts with --, such as an SQL comment's", () => {
    const r = check(repo({ "src/lib/big.ts": BIG_AFTER, "src/lib/room.ts": ROOM, "k8s/notes.sql": "select 1;\n" }, { "k8s/notes.sql": "-- old note\nselect 1;\n" }));
    expect(r.lost).toEqual([{ file: "k8s/notes.sql", line: 1, text: "-- old note" }]);
    expect(r.ok).toBe(false);
  });

  it("refuses a file to move from that the base lacks", () => {
    expect(() => moveCheck({ repo: repo({ "src/lib/room.ts": ROOM }), base: "main", head: "move", from: ["src/lib/gone.ts"] })).toThrow(/src\/lib\/gone.ts: not at [0-9a-f]{12}, so nothing moved from it/);
  });

  it("lists each place that still names the old path", () => {
    const r = check(repo({ "src/lib/big.ts": BIG_AFTER, "src/lib/room.ts": ROOM }));
    expect(r.oldPaths.map((l) => `${l.file}:${l.line}`)).toEqual(["src/lib/caller.ts:1", "src/lib/guardrails/fence.ts:1", "src/lib/room.ts:2"]);
    expect(report(r, { repo: "", base: "main", head: "move", from: ["src/lib/big.ts"], main: "main" })).toContain("ok: every lost line is given back");
  });
});

describe("what the move check reads as no code", () => {
  it("takes a multi-line import and an export-star line as imports", () => {
    expect([...importLines('import {\n  a,\n  b,\n} from "./x";\nexport * from "./y";\nconst c = 1;\n')]).toEqual([1, 2, 3, 4, 5]);
  });

  it("opens no import at a dynamic import() or past an import's trailing comment", () => {
    expect([...importLines('const [a] = await Promise.all([\n  import("./a"),\n]);\nexport function added() {}\n')]).toEqual([]);
    expect([...importLines('import { a } from "./a"; // why\nexport function added() {}\n')]).toEqual([1]);
  });

  it("takes the directives and the comments above a file's first code as its header, but not that code's own comment", () => {
    const text = '"use client";\n\nimport x from "y";\n\n/**\n * The module.\n */\n\n/** The first function. */\nexport function f() {}\n// later\nconst g = 1;\n';
    expect([...headerLines(text)]).toEqual([1, 5, 6, 7]);
    // A section's divider after the header is moved code, not header.
    const divided = 'import x from "y";\n\n/** The module. */\n\n// ----\n// Sizes.\n\n/** The first function. */\nexport function f() {}\n';
    expect([...headerLines(divided)]).toEqual([3]);
  });

  it("applies literals and regular expressions in order, every match", () => {
    expect(rewrite("this.live.get(this.live)", [{ literal: "this.live", with: "live" }, { regexp: "live\\.get\\(", with: "liveSessions.get(" }])).toBe("liveSessions.get(live)");
  });
});
