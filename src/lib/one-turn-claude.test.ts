import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { oneTurnOrWhy } from "./one-turn";
import { lineDeps } from "./one-turn-line";

lineDeps.memory = async () => null;

/**
 * A Claude Code call's CLI as afk starts it (AFK-9924), driven through the
 * real Agent SDK against a stand-in CLI that speaks its stream: the stand-in
 * answers each control request, answers the prompt with a result, or, told
 * to fail, says why on stderr and exits. The SDK ends a tool-less call's
 * stdin once the prompt is written, so a stand-in left to itself is gone
 * within a millisecond of its result, before a walk on a loaded host reads
 * it: one told to hold stays up after answering until it is let go.
 */
const DIR = mkdtempSync(path.join(tmpdir(), "afk-one-turn-cli-"));
const CLI = path.join(DIR, "cli.mjs");
writeFileSync(
  CLI,
  `import { createInterface } from "node:readline";
if (process.env.STAND_IN_FAILS) {
  process.stderr.write("Error: the stand-in holds no credential\\n");
  process.exit(1);
}
const held = Buffer.alloc(32 * 2 ** 20, 1);
createInterface({ input: process.stdin }).on("line", (line) => {
  const m = JSON.parse(line);
  if (m.type === "control_request") process.stdout.write(JSON.stringify({ type: "control_response", response: { subtype: "success", request_id: m.request_id, response: {} } }) + "\\n");
  else if (m.type === "user") {
    if (process.env.STAND_IN_HOLDS) setInterval(() => {}, 2 ** 30);
    process.stdout.write(JSON.stringify({ type: "result", subtype: "success", result: "KIND: bug " + held[0], total_cost_usd: 0.01, is_error: false, session_id: "s", num_turns: 1, usage: {}, modelUsage: {} }) + "\\n");
  }
});
process.on("SIGUSR2", () => process.exit(0));
`,
);

const standIn = (extra: Record<string, string> = {}, spawned?: (child: ChildProcess) => void) => ({
  claudeSpawn: (o: { env: Record<string, string | undefined>; signal: AbortSignal }) => {
    const child = spawn(process.execPath, [CLI], { env: { ...o.env, ...extra } as NodeJS.ProcessEnv, signal: o.signal, stdio: ["pipe", "pipe", "pipe"] });
    spawned?.(child);
    return child;
  },
});

/**
 * A stand-in that holds after its answer, with /proc read through `reads`:
 * let go once a walk begun after its result came has read its status, so
 * however late the call's read at its result starts, it finds the CLI
 * running.
 */
function heldStandIn(reads: { read: (p: string) => Promise<string>; list: (p: string) => Promise<string[]> } = { read: (p) => readFile(p, "utf8"), list: (p) => readdir(p) }) {
  let child: ChildProcess | null = null;
  let answered = false;
  const letGo = (read: string) => {
    if (child && read === `/proc/${child.pid}/status`) child.kill("SIGUSR2");
  };
  return {
    ...standIn({ STAND_IN_HOLDS: "1" }, (c) => {
      child = c;
      c.stdout?.on("data", (chunk: Buffer) => void (answered ||= String(chunk).includes('"type":"result"')));
    }),
    procReads: {
      list: reads.list,
      read: async (p: string) => {
        const was = answered;
        const text = await reads.read(p);
        if (was) letGo(p);
        return text;
      },
    },
  };
}

/** What afk's log writes from here on, a line each. */
function hubLog(): string[] {
  const lines: string[] = [];
  for (const stream of [process.stdout, process.stderr]) {
    vi.spyOn(stream, "write").mockImplementation(((chunk: unknown) => {
      lines.push(...String(chunk).split("\n").filter(Boolean));
      return true;
    }) as typeof stream.write);
  }
  return lines;
}

afterEach(() => vi.restoreAllMocks());
afterAll(() => rmSync(DIR, { recursive: true, force: true }));

/** A server with no /proc, as a Mac's: every read fails. */
const noProc = { read: async (p: string) => Promise.reject(new Error(`ENOENT: ${p}`)), list: async (p: string) => Promise.reject(new Error(`ENOENT: ${p}`)) };

const ask = { call: "todo-kind" as const, prompt: "Todo: the export drops a column", rubric: "Classify the todo.", model: "sonnet", account: null, for: "afk" as const };

describe("a Claude Code call's CLI (AFK-9924)", () => {
  it.runIf(existsSync("/proc/self/status"))("answers, and leaves one line naming the call, who it was for and its CLI's peak, read at its result", async () => {
    const lines = hubLog();
    expect(await oneTurnOrWhy(ask, heldStandIn())).toEqual({ said: "KIND: bug 1" });
    const ours = lines.filter((l) => l.includes("one-turn"));
    expect(ours).toHaveLength(1);
    const peak = /todo-kind for afk itself on the shell's own login: Claude Code's process tree peaked at (\d+) MiB \(summed VmHWM of 1 process; summed VmRSS at most (\d+) MiB, 1 at once, over (\d+) samples\)$/.exec(ours[0]);
    expect(peak).not.toBeNull();
    // The 32 MiB the stand-in holds, read at the result while it still ran.
    expect(Number(peak![2])).toBeGreaterThan(32);
    expect(Number(peak![1])).toBeGreaterThanOrEqual(Number(peak![2]));
  });

  it("says why a CLI that failed failed, its stderr's tail included, as the SDK's own spawn would", async () => {
    const lines = hubLog();
    const out = await oneTurnOrWhy(ask, standIn({ STAND_IN_FAILS: "1" }));
    expect(out).toEqual({ why: expect.stringContaining("stderr: Error: the stand-in holds no credential") });
    expect(lines.filter((l) => l.includes("one-turn"))).toEqual([expect.stringMatching(/^\[afk\] one-turn: todo-kind for afk itself on the shell's own login: /)]);
  });

  it("still leaves its line where no walk read its CLI's tree, saying no peak was read, whether it answered or failed", async () => {
    const lines = hubLog();
    expect(await oneTurnOrWhy(ask, { ...standIn(), procReads: noProc })).toEqual({ said: "KIND: bug 1" });
    expect(await oneTurnOrWhy(ask, { ...standIn({ STAND_IN_FAILS: "1" }), procReads: noProc })).toEqual({ why: expect.stringContaining("stderr: Error: the stand-in holds no credential") });
    expect(lines.filter((l) => l.includes("one-turn"))).toEqual(
      Array(2).fill("[afk] one-turn: todo-kind for afk itself on the shell's own login: no peak was read of Claude Code's process tree"),
    );
  });
});
