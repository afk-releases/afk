import { describe, expect, it } from "vitest";
import { EXEC_OUTPUT_MAX, execOutcome, runCapped } from "./agent.mts";

// A command in an environment's workload (AFK-4977): kubectl exec's ending,
// read so the command's own exit code is never confused with kubectl's.
// The lines below are what kubectl prints: `command terminated with exit
// code N` on stderr, then its own exit with N, where the command exited N.

const ran = (code: number | null, out: string, extra: Partial<{ cut: boolean; timedOut: boolean; spawnError: string }> = {}) => ({ code, out, cut: false, timedOut: false, ...extra });

describe("kubectl exec's ending, read (AFK-4977)", () => {
  it("a command that exits 0 gives 0 and its output", () => {
    expect(execOutcome(ran(0, "1 row\n"), 1000)).toEqual({ exitCode: 0, output: "1 row\n", cut: false });
  });

  it("a command that exits non-zero gives its code, without kubectl's line", () => {
    expect(execOutcome(ran(3, "ERROR: no venue\ncommand terminated with exit code 3\n"), 1000)).toEqual({ exitCode: 3, output: "ERROR: no venue", cut: false });
    // Output that ended mid-line still loses kubectl's line.
    expect(execOutcome(ran(1, "partialcommand terminated with exit code 1\n"), 1000)).toEqual({ exitCode: 1, output: "partial", cut: false });
  });

  it("kubectl failing on its own gives no exit code, and says why", () => {
    const r = execOutcome(ran(1, 'Error from server (NotFound): pods "app-pg-1" not found\n'), 1000);
    expect(r.exitCode).toBeNull();
    expect(r.error).toBe(`kubectl ended with 1, giving no exit code of the command's: Error from server (NotFound): pods "app-pg-1" not found`);
    // A command that prints kubectl's words but whose code differs is not taken at its word.
    expect(execOutcome(ran(1, "command terminated with exit code 7\n"), 1000).exitCode).toBeNull();
  });

  it("a limit or a start that failed gives no exit code", () => {
    expect(execOutcome(ran(null, "half", { timedOut: true }), 60_000)).toEqual({ exitCode: null, output: "half", cut: false, error: "stopped at its limit, 60 s, before it ended" });
    expect(execOutcome(ran(null, "", { spawnError: "spawn /tools/kubectl ENOENT" }), 1000).error).toBe("kubectl didn't start: spawn /tools/kubectl ENOENT");
  });
});

describe("a process run to its end or its limit (AFK-4977)", () => {
  it("keeps stdout and stderr and the exit code", async () => {
    expect(await runCapped("sh", ["-c", "echo out; echo err >&2; exit 4"], {}, 10_000)).toMatchObject({ code: 4, cut: false, timedOut: false, out: expect.stringMatching(/out\n[\s\S]*err\n|err\n[\s\S]*out\n/) });
  });

  it("keeps the tail of output past its cap, and says so", async () => {
    const r = await runCapped("sh", ["-c", `head -c ${EXEC_OUTPUT_MAX * 3} /dev/zero | tr '\\0' a; echo END`], {}, 30_000);
    expect(r.cut).toBe(true);
    expect(r.out.length).toBe(EXEC_OUTPUT_MAX);
    expect(r.out.endsWith("aEND\n")).toBe(true);
  });

  it("stops at its limit", async () => {
    const r = await runCapped("sh", ["-c", "echo started; sleep 30"], {}, 300);
    expect(r).toMatchObject({ timedOut: true, out: "started\n" });
  });
});
