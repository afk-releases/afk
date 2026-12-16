import { existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { cwdStub, onPath, tmpdirSeen } from "./child-cwd.fixture";
import { isSessionEntry, removeAside, removeLeftAside, removeTree } from "./remove-tree";

/** Deleting a tree off the server's thread (AFK-2293). */

function tree(): string {
  const root = mkdtempSync(path.join(tmpdir(), "afk-remove-tree-"));
  const dir = path.join(root, "s-1");
  mkdirSync(path.join(dir, "node_modules", "a", "b"), { recursive: true });
  writeFileSync(path.join(dir, "node_modules", "a", "b", "index.js"), "x");
  writeFileSync(path.join(dir, "file"), "y");
  return dir;
}

describe("removeTree", () => {
  it("deletes a tree, and does nothing to a path already gone", async () => {
    const dir = tree();
    await removeTree(dir);
    expect(existsSync(dir)).toBe(false);
    await expect(removeTree(dir)).resolves.toBeUndefined();
  });

  it("starts its rm in the system's temporary directory, outside afk's checkout (AFK-12661)", async () => {
    const rm = cwdStub("rm", `exec '${onPath("rm")}' "$@"`);
    const dir = tree();
    vi.stubEnv("PATH", rm.path);
    try {
      await removeTree(dir);
      expect(existsSync(dir)).toBe(false);
      expect(rm.started()).toEqual([tmpdirSeen()]);
    } finally {
      vi.unstubAllEnvs();
    }
    await removeTree(path.dirname(dir));
    await removeTree(rm.bin);
  });

  it("leaves a path that isn't absolute alone, saying so", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    await removeTree("relative/dir");
    expect(error.mock.calls[0]?.[0]).toMatch(/isn't an absolute path/);
    error.mockRestore();
  });

  it("logs a failure and resolves, so a finally never replaces what its try returned", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    // An rm that fails, first on the PATH.
    const bin = mkdtempSync(path.join(tmpdir(), "afk-remove-tree-bin-"));
    writeFileSync(path.join(bin, "rm"), "#!/bin/sh\necho refused >&2\nexit 1\n", { mode: 0o755 });
    const dir = tree();
    vi.stubEnv("PATH", `${bin}:${process.env.PATH}`);
    try {
      const result = await (async () => {
        try {
          return "returned";
        } finally {
          await removeTree(dir);
        }
      })();
      expect(result).toBe("returned");
      expect(existsSync(dir)).toBe(true);
      expect(error.mock.calls[0]?.[0]).toMatch(/could not be deleted/);
    } finally {
      vi.unstubAllEnvs();
      error.mockRestore();
    }
    await removeTree(path.dirname(dir));
    await removeTree(bin);
  });
});

describe("removeAside", () => {
  it("frees the path once its rename settles, so a session's launch makes it afresh, and deletes what it moved", async () => {
    const dir = tree();
    const root = path.dirname(dir);
    let settled = false;
    const pending = removeAside(dir).then(() => (settled = true));
    // The rename is awaited (AFK-14253): the path goes free while the delete is still to run.
    while (existsSync(dir)) await new Promise((r) => setImmediate(r));
    expect(settled).toBe(false);
    mkdirSync(dir);
    await pending;
    expect(readdirSync(root)).toEqual(["s-1"]);
    expect(readdirSync(dir)).toEqual([]);
  });

  it("does nothing where the path is gone", async () => {
    await expect(removeAside(path.join(tmpdir(), "afk-remove-tree-none", "s-2"))).resolves.toBeUndefined();
  });
});

describe("removeLeftAside", () => {
  it("deletes what an earlier delete moved aside and left, and nothing of a session's", async () => {
    const dir = tree();
    const root = path.dirname(dir);
    mkdirSync(path.join(root, ".removing-s-0-abc", "deep"), { recursive: true });
    await removeLeftAside(root);
    expect(readdirSync(root)).toEqual(["s-1"]);
    expect(isSessionEntry(".removing-s-0-abc")).toBe(false);
    expect(isSessionEntry("s-1")).toBe(true);
    await removeTree(root);
  });
});
