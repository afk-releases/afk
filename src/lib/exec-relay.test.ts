/**
 * The server's exec relay (AFK-7713) against the real `execFile`, once for
 * each shape of call the server's code makes (Verification standard rule
 * 5.3): what the relay hands back is what the real call would have. Then
 * what only the relay does: a reply in its caller's context, input written
 * late, a relay that dies or wedges under a call, and one whose server goes.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import * as real from "node:child_process";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { onRelayed, RELAY_SOURCE, relayExecFile, relayingExecFile, relayPings, relayStatus, startRelay, stopRelay } from "./exec-relay";

const relayed = relayingExecFile(real);

const until = async (ok: () => boolean, ms = 5_000) => {
  const by = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > by) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 10));
  }
};
const ready = () => until(() => relayStatus().ready);

beforeAll(async () => {
  startRelay();
  await ready();
});
afterAll(() => stopRelay());

type Ended = { error: Record<string, unknown> | null; stdout: unknown; stderr: unknown; exit: unknown[]; close: unknown[] };

const fieldsOf = (error: object) => Object.fromEntries(Object.getOwnPropertyNames(error).filter((k) => k !== "stack").map((k) => [k, (error as Record<string, unknown>)[k]]));

/** Run one call through `execFile`, and read everything it ends with: the callback's arguments, every own field of its error but the stack, and the child's exit and close. */
function ended(execFile: typeof real.execFile, file: string, args: string[], options: Record<string, unknown> = {}, then?: (child: real.ChildProcess) => void): Promise<Ended> {
  return new Promise((resolve) => {
    let exit: unknown[] = [];
    const child = (execFile as unknown as (...a: unknown[]) => real.ChildProcess)(file, args, "cwd" in options ? options : { cwd: tmpdir(), ...options }, (error: Error | null, stdout: unknown, stderr: unknown) => {
      // The callback comes before close on the real child, so close is read a turn later.
      setImmediate(() => resolve({ error: error ? fieldsOf(error) : null, stdout, stderr, exit, close }));
    });
    let close: unknown[] = [];
    child.on("exit", (...a) => (exit = a));
    child.on("close", (...a) => (close = a));
    then?.(child);
  });
}

async function same(file: string, args: string[], options: Record<string, unknown> = {}, then?: (child: real.ChildProcess) => void) {
  const forks = relayStatus().forks;
  const theirs = await ended(real.execFile, file, args, options, then);
  const ours = await ended(relayed, file, args, options, then);
  expect(ours).toEqual(theirs);
  // Through the relay that answered, not a fallback to the real call.
  expect(relayStatus()).toMatchObject({ ready: true, forks });
  return ours;
}

describe("the exec relay, against the real execFile (AFK-7713)", () => {
  it("hands back a command's output as strings", async () => {
    const r = await same("sh", ["-c", "echo out; echo err >&2"]);
    expect(r.stdout).toBe("out\n");
    expect(r.stderr).toBe("err\n");
  });

  it("hands back a command's output as a Buffer where the call asks for bytes, and in the encoding it names", async () => {
    const r = await same("sh", ["-c", "printf '\\377\\000x'"], { encoding: "buffer" });
    expect(Buffer.isBuffer(r.stdout)).toBe(true);
    expect([...(r.stdout as Buffer)]).toEqual([255, 0, 120]);
    expect((await same("sh", ["-c", "printf '\\377'"], { encoding: "latin1" })).stdout).toBe("ÿ");
  });

  it("hands back a long output whole, a character split across its chunks included", async () => {
    // 300,000 two-byte characters, after one byte: every pipe chunk boundary falls inside one.
    const r = await same("sh", ["-c", "printf x; i=0; while [ $i -lt 3000 ]; do printf 'éééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééééé'; i=$((i+1)); done"], { maxBuffer: 10_000_000 });
    expect(r.stdout).toBe("x" + "é".repeat(300_000));
  });

  it("hands back a non-zero exit with its code, signal, killed and message", async () => {
    const r = await same("sh", ["-c", "echo said; echo no >&2; exit 3"]);
    expect(r.error).toMatchObject({ code: 3, killed: false, signal: null });
    expect(r.exit).toEqual([3, null]);
  });

  it("hands back a command killed by a signal of its own", async () => {
    const r = await same("sh", ["-c", "kill -9 $$"]);
    expect(r.error).toMatchObject({ code: null, killed: false, signal: "SIGKILL" });
  });

  it("hands back a missing command as ENOENT, with every field the real error carries", async () => {
    const r = await same("afk-no-such-command", ["x"]);
    expect(r.error).toMatchObject({ code: "ENOENT", errno: -2, syscall: "spawn afk-no-such-command", path: "afk-no-such-command", spawnargs: ["x"] });
  });

  it("hands back a directory that isn't there as the real call's error", async () => {
    const r = await same("sh", ["-c", "true"], { cwd: "/afk-no-such-directory" });
    expect(r.error).toMatchObject({ code: "ENOENT" });
  });

  it("kills a command at its timeout, with the kill signal it names", async () => {
    expect((await same("sleep", ["5"], { timeout: 100 })).error).toMatchObject({ killed: true, signal: "SIGTERM", code: null });
    expect((await same("sleep", ["5"], { timeout: 100, killSignal: "SIGKILL" })).error).toMatchObject({ killed: true, signal: "SIGKILL" });
  });

  it("stops a command past its maxBuffer, with what it had read", async () => {
    // One write past the limit, then a wait that writes nothing: a command still writing
    // when execFile closes its pipe dies of SIGPIPE or SIGTERM by a race, run to run.
    const command: [string, string[], Record<string, unknown>] = ["sh", ["-c", "printf 'y\\ny\\ny\\ny\\ny\\ny\\n'; exec sleep 5"], { maxBuffer: 10 }];
    const theirs = await ended(real.execFile, ...command);
    const ours = await ended(relayed, ...command);
    expect([theirs.exit, ours.exit]).toEqual([[null, "SIGTERM"], [null, "SIGTERM"]]);
    expect(ours).toEqual(theirs);
    expect(ours.error).toMatchObject({ code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER", message: "stdout maxBuffer length exceeded" });
    expect(ours.stdout).toBe("y\ny\ny\ny\ny\n");
  });

  it("gives a command the input ended as soon as execFile returns", async () => {
    const r = await same("cat", [], {}, (child) => child.stdin!.end("hello\n"));
    expect(r.stdout).toBe("hello\n");
  });

  it("gives a command input written after an await, in pieces", async () => {
    const late = (child: real.ChildProcess) =>
      void (async () => {
        await new Promise((r) => setTimeout(r, 50));
        child.stdin!.write("one ");
        await new Promise((r) => setTimeout(r, 20));
        child.stdin!.end(Buffer.from("two\n"));
      })();
    expect((await same("cat", [], {}, late)).stdout).toBe("one two\n");
  });

  it("kills a command at kill(), asked at once and later", async () => {
    const before = await same("sleep", ["5"], {}, (child) => child.kill());
    expect(before.error).toMatchObject({ killed: true, signal: "SIGTERM" });
    const theirs = await ended(real.execFile, "sleep", ["5"], {}, (child) => void setTimeout(() => child.kill("SIGINT"), 50));
    const ours = await ended(relayed, "sleep", ["5"], {}, (child) => void setTimeout(() => child.kill("SIGINT"), 50));
    expect(ours).toEqual(theirs);
    expect(ours.error).toMatchObject({ signal: "SIGINT" });
  });

  it("runs in the directory and environment the call had when it was made", async () => {
    const options = { cwd: "/" };
    process.env.AFK_RELAY_PROBE = "at the call";
    const theirs = ended(real.execFile, "sh", ["-c", "pwd; echo $AFK_RELAY_PROBE"], options);
    const ours = ended(relayed, "sh", ["-c", "pwd; echo $AFK_RELAY_PROBE"], options);
    process.env.AFK_RELAY_PROBE = "a turn later";
    options.cwd = "/tmp";
    expect(await ours).toEqual(await theirs);
    expect((await ours).stdout).toBe("/\nat the call\n");
    delete process.env.AFK_RELAY_PROBE;
    const env = { PATH: process.env.PATH!, ONLY: "this" };
    expect((await same("sh", ["-c", "echo $ONLY; echo ${HOME:-none}"], { env })).stdout).toBe("this\nnone\n");
  });

  it("takes a cwd given as a URL, as the real call does", async () => {
    expect((await same("pwd", [], { cwd: new URL("file:///tmp") })).stdout).toBe("/tmp\n");
  });

  it("throws an argument holding a null byte at the call, as the real call does", () => {
    const thrown = (execFile: typeof real.execFile) => {
      try {
        execFile("echo", ["a\0b"], { cwd: tmpdir() }, () => {});
      } catch (e) {
        return fieldsOf(e as Error);
      }
      return null;
    };
    const theirs = thrown(real.execFile);
    expect(theirs).toMatchObject({ code: "ERR_INVALID_ARG_VALUE" });
    expect(thrown(relayed)).toEqual(theirs);
  });

  it("takes the call's shapes without arguments, options or a callback", async () => {
    const theirs = await new Promise((r) => real.execFile("pwd", (e, out) => r([e, out])));
    const ours = await new Promise((r) => (relayed as unknown as (f: string, cb: (e: unknown, o: unknown) => void) => void)("pwd", (e, out) => r([e, out])));
    expect(ours).toEqual(theirs);
    const optionsOnly = await new Promise((r) => (relayed as unknown as (f: string, o: object, cb: (e: unknown, o: unknown) => void) => void)("pwd", { cwd: "/" }, (e, out) => r([e, out])));
    expect(optionsOnly).toEqual([null, "/\n"]);
    // No callback: the child still runs and closes.
    const child = (relayed as unknown as (f: string, a: string[]) => real.ChildProcess)("true", []);
    expect(await new Promise((r) => child.on("close", (...a) => r(a)))).toEqual([0, null]);
  });

  it("resolves promisified with stdout and stderr, rejects carrying both, and carries its child", async () => {
    const theirs = promisify(real.execFile);
    const ours = promisify(relayed);
    expect(await ours("sh", ["-c", "echo out; echo err >&2"], { cwd: tmpdir() })).toEqual(await theirs("sh", ["-c", "echo out; echo err >&2"], { cwd: tmpdir() }));
    const failed = async (f: typeof theirs) => fieldsOf((await f("sh", ["-c", "echo out; echo err >&2; exit 1"], { cwd: tmpdir() }).catch((e: unknown) => e)) as object);
    const r = await failed(ours);
    expect(r).toEqual(await failed(theirs));
    expect(r).toMatchObject({ stdout: "out\n", stderr: "err\n", code: 1 });
    const p = ours("cat", [], { cwd: tmpdir() });
    p.child.stdin!.end("through the child\n");
    expect((await p).stdout).toBe("through the child\n");
  });

  it("carries what callers read of the child: its pid once it runs, exit code, signal, kill's answer and its spawn", async () => {
    const child = relayed("sh", ["-c", "echo $$; exit 4"], { cwd: tmpdir() }, () => {});
    // Every listener at the call: the close can come in the same turn as the output, ahead of a later one (AFK-10158).
    const spawned = new Promise((r) => child.on("spawn", r));
    const out = new Promise<string>((r) => child.stdout!.on("data", (d) => r(String(d))));
    const closed = new Promise((r) => child.on("close", r));
    await spawned;
    expect(child.pid).toBe(Number((await out).trim()));
    await closed;
    expect([child.exitCode, child.signalCode, child.kill()]).toEqual([4, null, false]);
  });
});

describe("what only the relay does (AFK-7713)", () => {
  it("runs each reply in its caller's context, for two callers at once", async () => {
    const als = new AsyncLocalStorage<string>();
    const seen: string[] = [];
    const call = (who: string) =>
      als.run(who, () =>
        new Promise<void>((resolve) => {
          const child = relayed("sh", ["-c", "sleep 0.05; echo x"], { cwd: tmpdir() }, () => seen.push(`${who} callback ${als.getStore()}`));
          child.stdout!.on("data", () => seen.push(`${who} data ${als.getStore()}`));
          child.on("close", () => {
            seen.push(`${who} close ${als.getStore()}`);
            resolve();
          });
        }),
      );
    await Promise.all([call("a"), call("b")]);
    expect(seen.sort()).toEqual(["a callback a", "a close a", "a data a", "b callback b", "b close b", "b data b"]);
  });

  it("forks the relay outside the context of the call that forked it", async () => {
    stopRelay();
    const als = new AsyncLocalStorage<string>();
    als.run("the forking call", () => startRelay());
    await ready();
    const store = await als.run("a later call", () => new Promise((r) => relayed("true", [], { cwd: tmpdir() }, () => r(als.getStore()))));
    expect(store).toBe("a later call");
    // And a reply outside any store reads none, not the forking call's.
    expect(await new Promise((r) => relayed("true", [], { cwd: tmpdir() }, () => r(als.getStore())))).toBeUndefined();
  });

  it("fails a call in flight as killed when the relay dies, kills what it started, and forks from the server until a new relay answers", async () => {
    const { forks, deaths } = relayStatus();
    const child = relayed("sleep", ["30"], { cwd: tmpdir() }, () => {});
    await new Promise((r) => child.on("spawn", r));
    const sleeper = child.pid!;
    const result = new Promise<Ended>((resolve) => {
      let exit: unknown[] = [];
      child.on("exit", (...a) => (exit = a));
      child.on("close", (...close) => resolve({ error: null, stdout: null, stderr: null, exit, close }));
    });
    let error: Record<string, unknown> | null = null;
    // A fresh call to see the error by: the callback above takes none.
    const watched = relayed("sleep", ["30"], { cwd: tmpdir() }, (e) => (error = e ? fieldsOf(e) : null));
    await new Promise((r) => watched.on("spawn", r));
    process.kill(relayStatus().pid!, "SIGKILL");
    expect(await result).toMatchObject({ exit: [null, "SIGKILL"], close: [null, "SIGKILL"] });
    await until(() => error !== null);
    expect(error).toMatchObject({ killed: true, signal: "SIGKILL", code: null });
    // Its group went with it: the sleep it started is gone.
    await until(() => {
      try {
        process.kill(sleeper, 0);
        return false;
      } catch {
        return true;
      }
    });
    expect(relayStatus()).toMatchObject({ ready: false, deaths: deaths + 1 });
    // While no relay answers, the call is the real one, and still runs.
    expect(await promisify(relayed)("sh", ["-c", "echo real"], { cwd: tmpdir() })).toMatchObject({ stdout: "real\n" });
    await ready();
    expect(relayStatus().forks).toBe(forks + 1);
  });

  it("counts a relay that misses its ping's deadline as dead", async () => {
    relayPings(50, 200);
    try {
      const { deaths } = relayStatus();
      process.kill(relayStatus().pid!, "SIGSTOP");
      await until(() => relayStatus().deaths === deaths + 1);
      await ready();
    } finally {
      relayPings(10_000, 10_000);
    }
  });

  it("keeps a relay that answered while the server's own thread was held past the deadline", async () => {
    await ready();
    // A 1 s deadline the relay, stopped only until one ping is out (some 50 ms), never comes near;
    // a hold of 2.5 s, past both the deadline and the second's lateness that starts the wait again.
    relayPings(50, 1_000);
    try {
      const { deaths, forks, pid } = relayStatus();
      // A ping out and its pong on its way: the relay held until one is out, then let go.
      process.kill(pid!, "SIGSTOP");
      const relay = (globalThis as { __afkExecRelayV1?: { awaiting: unknown } }).__afkExecRelayV1!;
      await until(() => relay.awaiting !== null);
      process.kill(pid!, "SIGCONT");
      // Then the server's thread held past the deadline before it reads the pong: held after a turn's
      // poll, so the ping's timer runs ahead of the next one.
      await new Promise<void>((r) =>
        setImmediate(() => {
          const by = Date.now() + 2_500;
          while (Date.now() < by);
          r();
        }),
      );
      await new Promise((r) => setTimeout(r, 300));
      expect(relayStatus()).toMatchObject({ ready: true, deaths, forks });
    } finally {
      relayPings(10_000, 10_000);
    }
  }, 20_000);

  it("keeps a relay whose pong came while the server's thread was held to just past the deadline (AFK-14072)", async () => {
    await ready();
    const relay = (globalThis as { __afkExecRelayV1?: { awaiting: { at: number } | null } }).__afkExecRelayV1!;
    const { deaths, forks, pid } = relayStatus();
    // The relay held while the ping goes, so its pong comes only once the server's thread is held.
    process.kill(pid!, "SIGSTOP");
    relayPings(1_000, 1_000);
    try {
      const sent = relay.awaiting!.at;
      // Let go after a turn's poll, and the thread held to 300 ms past the deadline: the ping's timer
      // fires late by less than the second that starts the wait again, in the next turn's timers,
      // ahead of the poll that reads the pong.
      await new Promise<void>((r) =>
        setImmediate(() => {
          process.kill(pid!, "SIGCONT");
          while (performance.now() < sent + 1_300);
          r();
        }),
      );
      await new Promise((r) => setTimeout(r, 300));
      expect(relayStatus()).toMatchObject({ ready: true, deaths, forks });
    } finally {
      relayPings(10_000, 10_000);
    }
  }, 20_000);

  it("tallies each relayed call with the server's own time on it, by the file it ran", async () => {
    await ready();
    const got: [string, number][] = [];
    onRelayed((file) => ({ done: (ms) => got.push([file, ms]) }));
    try {
      await promisify(relayed)("/bin/sh", ["-c", "true"], { cwd: tmpdir() });
    } finally {
      onRelayed(null);
    }
    expect(got).toEqual([["/bin/sh", expect.any(Number)]]);
    expect(got[0][1]).toBeGreaterThan(0);
  });

  it("keeps one relay a process, however many copies of the module load (rule 2.15)", async () => {
    await ready();
    vi.resetModules();
    const again = await import("./exec-relay");
    expect(again.relayStatus()).toEqual(relayStatus());
    again.startRelay();
    expect(relayStatus().forks).toBe(again.relayStatus().forks);
    // A call through one copy is a call the other copy's relay runs, and its tally the other copy set.
    const got: string[] = [];
    onRelayed((file) => ({ done: () => got.push(file) }));
    try {
      await promisify(again.relayingExecFile(real))("true", [], { cwd: tmpdir() });
    } finally {
      onRelayed(null);
    }
    expect(got).toEqual(["true"]);
  });

  it("puts itself in front of every execFile in the process, the ESM binding and promisify's included", async () => {
    await ready();
    const before = childProcess.execFile;
    const got: string[] = [];
    onRelayed((file) => ({ done: () => got.push(file) }));
    try {
      relayExecFile();
      const esm = await import("node:child_process");
      expect(esm.execFile).toBe(childProcess.execFile);
      expect(childProcess.execFile).not.toBe(before);
      await promisify(esm.execFile)("true", [], { cwd: tmpdir() });
      expect(got).toEqual(["true"]);
    } finally {
      onRelayed(null);
      (childProcess as { execFile: unknown }).execFile = before;
      syncBuiltinESMExports();
    }
  });
});

describe("the relay's own process (AFK-7713)", () => {
  it("kills and reaps what it started when its server goes, and exits", async () => {
    const relay = real.spawn(process.execPath, ["--input-type=module", "-e", RELAY_SOURCE], { stdio: ["ignore", "inherit", "inherit", "ipc"], serialization: "advanced", detached: true });
    const pid = await new Promise<number>((resolve) => {
      relay.on("message", (m: { pid?: number }) => m.pid && resolve(m.pid));
      relay.send({ id: 1, file: "sleep", args: ["30"], options: { cwd: tmpdir(), env: process.env } });
    });
    const exited = new Promise((r) => relay.on("exit", (code, signal) => r([code, signal])));
    relay.disconnect();
    // It kills its group last, itself in it.
    expect(await exited).toEqual([null, "SIGKILL"]);
    expect(() => process.kill(pid, 0)).toThrow(/ESRCH/);
  });
});
