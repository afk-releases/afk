import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { startsOf } from "./exec-relay-testing";
import { filesAt } from "./landing-findings";

/** Many files at commits in one `git cat-file --batch` (AFK-14743), read as a `git show` of each read them, on real git. */

// Every execFile goes through the server's exec relay, as on the hub (AFK-13152), so a test counts what it starts.
vi.mock("node:child_process", async (actual) => (await import("./exec-relay-testing")).execFileStandIn(await actual()));

const AUTHOR = ["-c", "user.email=s@afk.invalid", "-c", "user.name=session"];
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
const dirs: string[] = [];
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

function repo(files: Record<string, string>): { dir: string; sha: string } {
  const dir = mkdtempSync(path.join(tmpdir(), "afk-git-batch-"));
  dirs.push(dir);
  git(dir, "init", "-q", "-b", "main");
  for (const [f, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    writeFileSync(path.join(dir, f), text);
  }
  git(dir, "add", "-A");
  git(dir, ...AUTHOR, "commit", "-qm", "c");
  return { dir, sha: git(dir, "rev-parse", "HEAD") };
}

/** What `git show <rev>:<path>` prints, or null where it fails, as each read was made before. */
function shown(dir: string, rev: string, p: string): string | null {
  try {
    return execFileSync("git", ["show", `${rev}:${p}`], { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  } catch {
    return null;
  }
}

describe("filesAt", () => {
  it("reads every file as its own `git show` did, in one git process however many there are", async () => {
    const { dir, sha } = repo({ "a.txt": "a\n", "dir/b with space.txt": "b\nno newline", "é.txt": "é\n", "empty.txt": "" });
    const asked = ["a.txt", "dir/b with space.txt", "é.txt", "empty.txt", "absent.txt"].map((p) => ({ rev: sha, path: p }));
    const { result, forked, relayed } = await startsOf("git", () => filesAt(dir, [...asked, { rev: "0".repeat(40), path: "a.txt" }]));
    expect(forked + relayed).toBe(1);
    for (const f of asked) expect([f.path, result.get(`${f.rev}:${f.path}`)]).toEqual([f.path, shown(dir, f.rev, f.path)]);
    expect(result.get(`${"0".repeat(40)}:a.txt`)).toBeNull();
    expect(result.get(`${sha}:absent.txt`)).toBeNull();
  });

  it("reads a directory, which is no blob, and a name holding a newline, a `git show` each", async () => {
    const { dir, sha } = repo({ "dir/x.txt": "x\n", "line\nbreak.txt": "n\n" });
    const asked = [
      { rev: sha, path: "dir/x.txt" },
      { rev: sha, path: "dir" },
      { rev: sha, path: "line\nbreak.txt" },
    ];
    const { result, forked, relayed } = await startsOf("git", () => filesAt(dir, asked));
    expect(forked + relayed).toBe(3);
    for (const f of asked) expect([f.path, result.get(`${f.rev}:${f.path}`)]).toEqual([f.path, shown(dir, f.rev, f.path)]);
    expect(result.get(`${sha}:line\nbreak.txt`)).toBe("n\n");
  });

  it("reads a file at a time where the batch passes the bound, and gives a file past it as the `git show` it was would have: none", async () => {
    const { dir, sha } = repo({ "small.txt": "12345\n", "large.txt": "x".repeat(40) + "\n", "also.txt": "6789\n" });
    const asked = ["small.txt", "large.txt", "also.txt"].map((p) => ({ rev: sha, path: p }));
    const { result, forked, relayed } = await startsOf("git", () => filesAt(dir, asked, 20));
    // The batch, then each file alone.
    expect(forked + relayed).toBe(4);
    expect(result.get(`${sha}:small.txt`)).toBe("12345\n");
    expect(result.get(`${sha}:also.txt`)).toBe("6789\n");
    expect(result.get(`${sha}:large.txt`)).toBeNull();
  });

  it("starts nothing for nothing asked", async () => {
    const { dir } = repo({ "a.txt": "a\n" });
    const { result, forked, relayed } = await startsOf("git", () => filesAt(dir, []));
    expect([result.size, forked + relayed]).toEqual([0, 0]);
  });
});
