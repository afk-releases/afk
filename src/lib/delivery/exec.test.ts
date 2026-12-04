import { describe, expect, it, vi } from "vitest";
import { tmpdir } from "node:os";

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
