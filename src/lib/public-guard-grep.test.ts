import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";

/**
 * The whole-tree scan's git grep under a small stand-in for what one
 * child's output may take (AFK-13033): over a release's images the lines
 * its needles meet pass the cap though few are findings. In a file of its
 * own, since the mock shrinks the cap for every child the guard runs.
 */
const CAP = 64 * 1024;
vi.mock("./child-output", async (original) => ({ ...(await original<typeof import("./child-output")>()), CHILD_OUTPUT_BYTES: CAP }));

const { describeFindings, scanTree } = await import("./public-guard");
type Guard = Parameters<typeof scanTree>[2];

const AUTHOR = ["-c", "user.email=s@afk.invalid", "-c", "user.name=session"];
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

function repoWith(files: Record<string, string>): { dir: string; sha: string } {
  const dir = mkdtempSync(path.join(os.tmpdir(), "afk-guard-grep-"));
  git(dir, "init", "-q", "-b", "main");
  for (const [f, t] of Object.entries(files)) writeFileSync(path.join(dir, f), t);
  git(dir, "add", "-A");
  git(dir, ...AUTHOR, "commit", "-qm", "init");
  return { dir, sha: git(dir, "rev-parse", "HEAD") };
}

/** A name whose needle, its first word, meets every line of the noise, where the name itself meets two. */
const guard: Guard = { terms: [{ kind: "client", test: /(?<![A-Za-z0-9])Acme\s+Corp(?![A-Za-z0-9])/i, needle: "acme" }], identifiers: null };

describe("the whole-tree scan's grep (AFK-13033)", () => {
  it("answers findings where the lines its needles meet pass what one child's output may take", async () => {
    const noise = Array.from({ length: 6_000 }, (_, i) => (i === 4_000 ? "made by ACME corp" : `acme widget part ${i}`)).join("\n");
    const { dir, sha } = repoWith({ "noise.txt": `${noise}\n`, "other.txt": "fine\nAcme Corp\n" });
    // The grep's whole output is several times the stand-in cap.
    expect(git(dir, "grep", "-z", "-n", "-I", "-i", "-F", "-e", "acme", sha).length).toBeGreaterThan(4 * CAP);
    expect(describeFindings(await scanTree(dir, sha, guard))).toEqual(["noise.txt:4001: another client's name", "other.txt:2: another client's name"]);
  });

  it("joins a line git prints across several chunks before testing it", async () => {
    // Lines under the cap but past a pipe's 64 KiB, so each reaches the reader in pieces.
    const long = (end: string) => `acme ${"y".repeat(CAP - 200)} ${end}`;
    const { dir, sha } = repoWith({ "wide.txt": `${long("plain")}\n${long("Acme Corp")}\n${long("acme")}\n` });
    expect(describeFindings(await scanTree(dir, sha, guard))).toEqual(["wide.txt:2: another client's name"]);
  });

  it("refuses, in an overrun's words, one line longer than the cap", async () => {
    const { dir, sha } = repoWith({ "long.txt": `acme ${"x".repeat(CAP * 2)}\n` });
    await expect(scanTree(dir, sha, guard)).rejects.toThrow(`git grep: its stdout passed the ${CAP} bytes one child's output may take here (child-output.ts)`);
  });

  it("answers nothing where git grep meets no line, and throws with git's words on any other end", async () => {
    const { dir, sha } = repoWith({ "a.txt": "fine\n" });
    expect(await scanTree(dir, sha, guard)).toEqual([]);
    // A needle met on a line the name itself isn't on.
    expect(await scanTree(dir, sha, { terms: [{ ...guard.terms[0], needle: "fine" }], identifiers: null })).toEqual([]);
    const bad = "0".repeat(40);
    await expect(scanTree(dir, bad, guard)).rejects.toThrow();
  });
});
