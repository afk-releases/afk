import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { makeReadOnlyClone } from "./runner-start";

/** A command to its end, as the runner's own `ranInSessionEnv` runs one. */
function ran(command: string, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd: tmpdir(), stdio: "ignore" });
    child.on("error", reject);
    child.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`${command} exited ${code}`))));
  });
}

/** Every path under `dir`, its own included. */
function walk(dir: string): string[] {
  return [dir, ...readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]))];
}

/** AFK-10942, criterion 5: afk's go-ahead check reads afk at main in a clone its runner made read-only before its CLI started. */
describe("the go-ahead check's read-only clone", () => {
  it("clones afk's remote at main and leaves nothing in it writable", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "afk-ro-clone-"));
    try {
      const work = path.join(dir, "work");
      mkdirSync(path.join(work, "src"), { recursive: true });
      writeFileSync(path.join(work, "src", "a.ts"), "export const a = 1;\n");
      const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: work, stdio: "ignore" });
      git("init", "-q", "-b", "main");
      git("add", ".");
      git("commit", "-q", "-m", "one");
      execFileSync("git", ["clone", "-q", "--bare", work, path.join(dir, "git", "fixture", "afk.git")], { cwd: tmpdir(), stdio: "ignore" });
      const clone = { path: "/git/fixture/afk.git", dir: path.join(dir, "scratch", "go-ahead-clone", "afk") };
      await makeReadOnlyClone(`file://${dir}/`, clone, ran);
      expect(statSync(path.join(clone.dir, "src", "a.ts")).isFile()).toBe(true);
      const writable = walk(clone.dir).filter((p) => (statSync(p).mode & 0o222) !== 0);
      expect(writable).toEqual([]);
      // A revive finds it made, and leaves it as it is.
      await makeReadOnlyClone(`file://${dir}/`, clone, async () => {
        throw new Error("ran again");
      });
    } finally {
      execFileSync("chmod", ["-R", "u+w", dir], { cwd: tmpdir() });
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("fails where the clone can't be made, so the check never starts on a tree it could change", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "afk-ro-clone-"));
    try {
      await expect(makeReadOnlyClone(`file://${dir}`, { path: "/git/none/afk.git", dir: path.join(dir, "c", "afk") }, ran)).rejects.toThrow("git exited");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
