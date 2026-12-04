/**
 * The lander's tests' sync exec relay (AFK-7735) against the real
 * `execFileSync` and `spawnSync`, once for each shape of call the lander's
 * worlds make (Verification standard rule 5.3): what the relay hands back is
 * what the real call would have. Their `execFile` is the server's relay
 * (AFK-7713), held to the real call in exec-relay.test.ts.
 */
import * as real from "node:child_process";
import { promisify } from "node:util";
import { tmpdir } from "node:os";
import { describe, expect, it } from "vitest";
import { relayStatus } from "./exec-relay";
import { execFileStandIn } from "./exec-relay-testing";

const relay = execFileStandIn(real);

describe("the lander's tests' execFile (AFK-6046)", () => {
  it("is the server's exec relay, which exec-relay.test.ts holds to the real execFile (AFK-7713)", async () => {
    const by = Date.now() + 5_000;
    while (!relayStatus().ready && Date.now() < by) await new Promise((r) => setTimeout(r, 10));
    const { forks } = relayStatus();
    expect(await promisify(relay.execFile)("sh", ["-c", "echo out"])).toEqual({ stdout: "out\n", stderr: "" });
    expect(relayStatus()).toMatchObject({ ready: true, forks });
  });
});

/** Every own field a sync call ends with, its stack and pid aside, which are the relay's process's: what it returned, or what it threw. */
function endedSync(call: () => unknown): { returned?: unknown; threw?: Record<string, unknown> } {
  const fields = (o: object) =>
    Object.fromEntries(Object.getOwnPropertyNames(o).filter((k) => k !== "stack" && k !== "pid").map((k) => [k, (o as Record<string, unknown>)[k] === o ? "itself" : (o as Record<string, unknown>)[k]]));
  try {
    const r = call();
    if (r && typeof r === "object" && !Buffer.isBuffer(r)) {
      const f = fields(r);
      return { returned: f.error ? { ...f, error: fields(f.error as object) } : f };
    }
    return { returned: r };
  } catch (e) {
    expect(e).toBeInstanceOf(Error);
    return { threw: fields(e as Error) };
  }
}

function sameSync(name: "execFileSync" | "spawnSync", file: string, args: string[], options: Record<string, unknown> = {}) {
  const call = (cp: typeof real) => (cp[name] as (...a: unknown[]) => unknown)(file, args, { cwd: tmpdir(), ...options });
  const theirs = endedSync(() => call(real));
  const ours = endedSync(() => call(relay));
  expect(ours).toEqual(theirs);
  return ours;
}

describe("the sync exec relay, against the real execFileSync and spawnSync (AFK-7735)", () => {
  it("returns a command's output as a string, or as a Buffer where the call asks for no encoding", () => {
    expect(sameSync("execFileSync", "sh", ["-c", "echo out"], { encoding: "utf8" }).returned).toBe("out\n");
    const bytes = sameSync("execFileSync", "sh", ["-c", "printf '\\377\\000x'"]).returned;
    expect(Buffer.isBuffer(bytes)).toBe(true);
    expect([...(bytes as Buffer)]).toEqual([255, 0, 120]);
  });

  it("throws a non-zero exit with its status, signal, output and message", () => {
    const r = sameSync("execFileSync", "sh", ["-c", "echo said; echo no >&2; exit 3"], { encoding: "utf8", stdio: "pipe" });
    expect(r.threw).toMatchObject({ status: 3, signal: null, stdout: "said\n", stderr: "no\n", message: expect.stringMatching(/^Command failed: sh -c/) });
    const buffers = sameSync("execFileSync", "sh", ["-c", "echo no >&2; exit 1"], { stdio: "pipe" });
    expect(Buffer.isBuffer(buffers.threw!.stderr)).toBe(true);
    expect(buffers.threw!.output).toEqual([null, Buffer.from(""), Buffer.from("no\n")]);
  });

  it("throws a missing command as ENOENT, with every field the real error carries", () => {
    expect(sameSync("execFileSync", "afk-no-such-command", ["x"]).threw).toMatchObject({ code: "ENOENT", syscall: "spawnSync afk-no-such-command", path: "afk-no-such-command", spawnargs: ["x"], error: "itself" });
  });

  it("kills a command at its timeout", () => {
    expect(sameSync("execFileSync", "sleep", ["5"], { timeout: 100 }).threw).toMatchObject({ signal: "SIGTERM", code: "ETIMEDOUT" });
  });

  it("gives a command its input", () => {
    expect(sameSync("execFileSync", "cat", [], { input: "hello\n", encoding: "utf8" }).returned).toBe("hello\n");
    expect(sameSync("execFileSync", "cat", [], { input: Buffer.from([1, 2, 3]) }).returned).toEqual(Buffer.from([1, 2, 3]));
  });

  it("runs in the directory and environment the call has", () => {
    process.env.AFK_RELAY_PROBE = "at the call";
    try {
      expect(sameSync("execFileSync", "sh", ["-c", "pwd; echo $AFK_RELAY_PROBE"], { cwd: "/", encoding: "utf8" }).returned).toBe("/\nat the call\n");
      expect(sameSync("execFileSync", "sh", ["-c", "echo $AFK_RELAY_PROBE"], { env: { PATH: process.env.PATH }, encoding: "utf8" }).returned).toBe("\n");
    } finally {
      delete process.env.AFK_RELAY_PROBE;
    }
  });

  it("returns spawnSync's status, output and signal, and a missing command as its error", () => {
    expect(sameSync("spawnSync", "sh", ["-c", "echo out; echo err >&2; exit 2"], { encoding: "utf8" }).returned).toMatchObject({ status: 2, stdout: "out\n", stderr: "err\n", signal: null });
    expect(sameSync("spawnSync", "sh", ["-c", "kill -9 $$"]).returned).toMatchObject({ status: null, signal: "SIGKILL" });
    expect(sameSync("spawnSync", "afk-no-such-command", []).returned).toMatchObject({ status: null, error: { code: "ENOENT" } });
  });

  it("throws a call whose relay process died under it, and runs the next call on a new one", () => {
    expect(() => relay.execFileSync("sh", ["-c", "kill -9 $PPID; sleep 5"], { cwd: tmpdir() })).toThrow(/^the sync exec relay exited \(SIGKILL\) during the call/);
    expect(relay.execFileSync("sh", ["-c", "echo again"], { cwd: tmpdir(), encoding: "utf8" })).toBe("again\n");
  });
});
