import { describe, expect, it, vi } from "vitest";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

vi.mock("../shell-env", () => ({
  shellEnv: async () => ({ PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "" }),
}));

const { run } = await import("./exec");

describe("running a command with input", () => {
  // A `kubectl apply -f -` that refuses before reading its manifest closes
  // the pipe under the write; environments' deploys run through here too
  // (AFK-1118), so that must read as the command's exit, never an EPIPE.
  it("reads a command that exits before reading its input as its exit, raising nothing", async () => {
    const raised: unknown[] = [];
    const onError = (e: unknown) => raised.push(e);
    process.on("uncaughtException", onError);
    try {
      const r = await run("sh", ["-c", "exit 3"], { cwd: tmpdir(), input: "x".repeat(8 * 1024 * 1024) });
      expect(r).toMatchObject({ ok: false, code: 3 });
      await new Promise((r) => setTimeout(r, 50));
      expect(raised).toEqual([]);
    } finally {
      process.off("uncaughtException", onError);
    }
  });
});

describe("where a command starts", () => {
  // A delivery's callers name no directory for most commands, and the
  // server's own working directory is afk's tree (AFK-12981).
  it("starts a command whose caller names no directory, or an undefined one, in the system's temporary directory", async () => {
    const tmp = realpathSync(tmpdir());
    expect((await run("sh", ["-c", "pwd -P"])).stdout.trim()).toBe(tmp);
    expect((await run("sh", ["-c", "pwd -P"], { cwd: undefined })).stdout.trim()).toBe(tmp);
  });

  it("starts a command in the directory its caller names", async () => {
    const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "afk-exec-")));
    try {
      expect((await run("sh", ["-c", "pwd -P"], { cwd: dir })).stdout.trim()).toBe(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
