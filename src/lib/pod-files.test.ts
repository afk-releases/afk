import { existsSync, lstatSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { writePodFile } from "./pod-files";

/**
 * A session's mid-session file in its pod (AFK-3581): written by its runner
 * under the pod's files dir at mode 600, replaced whole, removed on null, and
 * never anywhere else.
 */
describe("a pod's runner writing a session's file", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });
  function filesDir(): string {
    const root = mkdtempSync(path.join(tmpdir(), "afk-pod-files-"));
    dirs.push(root);
    return path.join(root, "files");
  }

  it("writes it at mode 600 in a dir of 700, and answers its path", () => {
    const dir = filesDir();
    expect(writePodFile(dir, { name: "kubeconfig-AFK-1", content: "apiVersion: v1\n" })).toEqual({ path: path.join(dir, "kubeconfig-AFK-1") });
    expect(readFileSync(path.join(dir, "kubeconfig-AFK-1"), "utf8")).toBe("apiVersion: v1\n");
    expect(statSync(path.join(dir, "kubeconfig-AFK-1")).mode & 0o777).toBe(0o600);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
  });

  it("replaces what it held, leaving nothing beside it, and narrows a mode a file put there widened", () => {
    const dir = filesDir();
    writePodFile(dir, { name: "k", content: "one" });
    const old = path.join(dir, "k");
    writeFileSync(old, "one", { mode: 0o644 });
    expect(writePodFile(dir, { name: "k", content: "two" })).toEqual({ path: old });
    expect(readFileSync(old, "utf8")).toBe("two");
    expect(statSync(old).mode & 0o777).toBe(0o600);
    expect(readdirSync(dir)).toEqual(["k"]);
  });

  it("replaces a link put at its path rather than writing through it", () => {
    const dir = filesDir();
    writePodFile(dir, { name: "seed", content: "x" });
    const elsewhere = path.join(path.dirname(dir), "elsewhere");
    writeFileSync(elsewhere, "untouched");
    symlinkSync(elsewhere, path.join(dir, "k"));
    expect(writePodFile(dir, { name: "k", content: "secret" })).toEqual({ path: path.join(dir, "k") });
    expect(readFileSync(elsewhere, "utf8")).toBe("untouched");
    expect(lstatSync(path.join(dir, "k")).isSymbolicLink()).toBe(false);
  });

  it("removes it where its content is null", () => {
    const dir = filesDir();
    writePodFile(dir, { name: "k", content: "x" });
    expect(writePodFile(dir, { name: "k", content: null })).toEqual({ path: path.join(dir, "k") });
    expect(existsSync(path.join(dir, "k"))).toBe(false);
    // Removing what is already gone is no error.
    expect(writePodFile(dir, { name: "k", content: null })).toEqual({ path: path.join(dir, "k") });
  });

  it("refuses a name that would leave its dir, and writes nothing", () => {
    const dir = filesDir();
    for (const name of ["../escape", "a/b", "/etc/passwd", ".hidden", "..", "", "x".repeat(101)]) {
      expect(writePodFile(dir, { name, content: "x" })).toEqual({ error: expect.stringMatching(/one plain path segment/) });
    }
    expect(existsSync(path.join(path.dirname(dir), "escape"))).toBe(false);
    expect(existsSync(dir)).toBe(false);
  });

  it("refuses content that is neither text nor null", () => {
    const dir = filesDir();
    expect(writePodFile(dir, { name: "k", content: 7 as never })).toEqual({ error: expect.stringMatching(/text, or null/) });
  });
});
