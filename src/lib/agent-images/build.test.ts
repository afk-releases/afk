import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { BUILDER_VERSION, inputsOf } from "./build";

/**
 * An image's key read from one `git cat-file --batch-check` (AFK-12664)
 * keeps the key a rev-parse a path gave, since the keep keys, the toolchain
 * keys and a copy's image keys all read it, and a key that moved would
 * rebuild or re-key each once.
 */
const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=session", "-c", "user.email=s@afk.invalid", ...args], { cwd, encoding: "utf8" }).trim();

/** The key as `inputsOf` made it before AFK-12664: a `git rev-parse <rev>:<path>` each, in order. */
function keyByRevParse(dir: string, paths: string[], extra: string[] = [], rev = "HEAD"): string {
  const h = createHash("sha256").update(`afk-images/${BUILDER_VERSION}\n`);
  for (const p of [...new Set(paths)].sort()) {
    let id = "absent";
    try {
      id = execFileSync("git", ["rev-parse", `${rev}:${p === "." ? "" : p}`], { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    } catch {
      /* absent */
    }
    h.update(`${p}=${id}\n`);
  }
  for (const e of extra) h.update(`${e}\n`);
  return h.digest("hex").slice(0, 32);
}

/** A checkout with two commits, a directory, and a submodule's commit its repo doesn't hold; and its bare clone. */
function repos() {
  const root = mkdtempSync(path.join(tmpdir(), "afk-inputs-"));
  const dir = path.join(root, "work");
  mkdirSync(path.join(dir, "images", "runner"), { recursive: true });
  git(root, "init", "-q", "-b", "main", dir);
  writeFileSync(path.join(dir, "images", "runner", "Dockerfile"), "FROM scratch\n");
  writeFileSync(path.join(dir, "package.json"), "{}\n");
  git(dir, "add", ".");
  git(dir, "commit", "-qm", "first");
  writeFileSync(path.join(dir, "package.json"), '{"name":"acme"}\n');
  git(dir, "update-index", "--add", "--cacheinfo", `160000,${"c".repeat(40)},vendor/lib`);
  git(dir, "commit", "-qam", "second");
  const bare = path.join(root, "bare.git");
  git(root, "clone", "-q", "--bare", dir, bare);
  return { dir, bare };
}

describe("an image's inputs, read in one git", () => {
  const { dir, bare } = repos();
  const cases: [string, string[], string?][] = [
    ["a file", ["package.json"]],
    ["a directory", ["images/runner"]],
    ["the whole tree", ["."]],
    ["a missing path", ["images/runner/Dockerfile.dockerignore"]],
    ["a submodule's commit", ["vendor/lib"]],
    ["a path twice and out of order", ["package.json", "images/runner/Dockerfile", "package.json", "."]],
    ["a rev other than HEAD", ["package.json", "images", "vendor/lib"], "HEAD~1"],
    ["a rev that isn't there", ["package.json"], "nope"],
    ["a path across lines", ["package.json", "images/\nrunner"]],
    ["no paths", []],
  ];
  for (const [what, paths, rev] of cases) {
    it(`keys ${what} as a rev-parse a path did, in a checkout and a bare repo`, async () => {
      for (const at of [dir, bare]) expect(await inputsOf(at, paths, ["runner"], rev)).toBe(keyByRevParse(at, paths, ["runner"], rev));
    });
  }

  it("moves with what a path holds", async () => {
    expect(await inputsOf(dir, ["package.json"], [], "HEAD")).not.toBe(await inputsOf(dir, ["package.json"], [], "HEAD~1"));
    expect(await inputsOf(dir, ["images"], [], "HEAD")).toBe(await inputsOf(dir, ["images"], [], "HEAD~1"));
  });
});
