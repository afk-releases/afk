import type * as ChildProcess from "node:child_process";
import { subscribe, unsubscribe } from "node:diagnostics_channel";
import { fileURLToPath } from "node:url";
import { MessageChannel, receiveMessageOnPort, Worker, type MessagePort } from "node:worker_threads";
import { onRelayed, relayingExecFile, relayStatus, startRelay } from "./exec-relay";

/**
 * Every command a lander test's code starts with `execFile`, the lander's
 * own git above all, started instead by the server's exec relay
 * (`exec-relay.ts`, AFK-7713, first made here for AFK-6046): a fork of a
 * test's worker, once it holds PGlite's memory, took about 10 ms, against
 * about 2.5 ms from a bare node, and the lander's git was 61 to 74% of each
 * lander file's time. `spawn` stays real. exec-relay.test.ts holds the relay
 * to the real `execFile` for each shape of call the server's code makes.
 *
 * `execFileSync` and `spawnSync`, the worlds' own git above all, go to a
 * relay of their own (AFK-7735): a thread (exec-relay-thread-testing.mjs)
 * that hands each call to its own small process while the test's thread
 * waits on it, and the result handed back as the real call returns or
 * throws it, every own field of the error included. The worlds' own git was
 * 11 to 31% of each lander file's time, and a `git rev-parse` from a worker
 * holding PGlite took about 10.6 ms, against 1.5 ms through the relay.
 *
 * A `vi.mock("node:child_process")` factory returns it, given the real
 * module, so it imports nothing of child_process's at run time: an import
 * here would re-enter the module it mocks.
 */
export function execFileStandIn(real: typeof ChildProcess) {
  // The server's own relay (AFK-7713), forked now; until it answers, a command forks from the worker.
  const execFile = relayingExecFile(real);
  startRelay();
  let next = 0;
  let thread: { worker: Worker; port: MessagePort; flag: Int32Array } | null = null;
  const threaded = () => {
    if (!thread) {
      const { port1, port2 } = new MessageChannel();
      const flag = new Int32Array(new SharedArrayBuffer(4));
      const child = fileURLToPath(new URL("./exec-relay-child-testing.mjs", import.meta.url));
      const worker = new Worker(new URL("./exec-relay-thread-testing.mjs", import.meta.url), { workerData: { port: port2, flag, child }, transferList: [port2], stdout: false, stderr: false });
      worker.unref();
      thread = { worker, port: port1, flag };
    }
    return thread;
  };
  // One call through the thread, waited on: what the relay's process returned, or the fields of what it threw.
  const synced = (sync: "execFileSync" | "spawnSync", file: string, args: string[], given: Record<string, unknown>) => {
    const t = threaded();
    const options = { ...given, cwd: given.cwd ?? process.cwd(), env: { ...((given.env ?? process.env) as Record<string, string>) } };
    Atomics.store(t.flag, 0, 0);
    t.port.postMessage({ id: next++, sync, file, args, options });
    Atomics.wait(t.flag, 0, 0);
    return receiveMessageOnPort(t.port)!.message as { returned?: unknown; error?: Record<string, unknown> };
  };
  // A structured clone hands a Buffer back as a Uint8Array, in an array too.
  const bytes = (u: Uint8Array) => (Buffer.isBuffer(u) ? u : Buffer.from(u.buffer, u.byteOffset, u.byteLength));
  const unclone = (v: unknown): unknown => (v instanceof Uint8Array ? bytes(v) : Array.isArray(v) ? v.map(unclone) : v);
  // A field that held the error itself, as execFileSync's `error` does, comes as exec-relay-child-testing.mjs's SELF.
  const errorOf = (fields: Record<string, unknown>) => {
    const error = new Error(fields.message as string);
    return Object.assign(error, Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, v === "\0the error itself" ? error : unclone(v)])));
  };
  const argsOf = (rest: unknown[]) => [(Array.isArray(rest[0]) ? rest.shift() : []) as string[], (rest[0] ?? {}) as Record<string, unknown>] as const;
  function execFileSync(file: string, ...rest: unknown[]) {
    const [args, given] = argsOf(rest);
    // An AbortSignal can't cross to the relay.
    if (given.signal) return real.execFileSync(file, args, given);
    const m = synced("execFileSync", file, args, given);
    if (m.error) throw errorOf(m.error);
    return unclone(m.returned);
  }
  function spawnSync(file: string, ...rest: unknown[]) {
    const [args, given] = argsOf(rest);
    if (given.signal) return real.spawnSync(file, args, given);
    const m = synced("spawnSync", file, args, given);
    if (m.error) throw errorOf(m.error);
    const r = m.returned as Record<string, unknown>;
    return Object.fromEntries(Object.entries(r).map(([k, v]) => [k, k === "error" && v ? errorOf(v as Record<string, unknown>) : unclone(v)]));
  }
  const mocked = {
    ...real,
    execFile: execFile as unknown as typeof real.execFile,
    execFileSync: execFileSync as unknown as typeof real.execFileSync,
    spawnSync: spawnSync as unknown as typeof real.spawnSync,
  };
  return { ...mocked, default: mocked };
}

/**
 * What `read` starts of `file` once the relay answers: how many it forked
 * from this thread with a real spawn, and how many the relay ran
 * (AFK-13152). Until the relay answers, a call takes the real execFile, so
 * this waits for it first.
 */
export async function startsOf<T>(file: string, read: () => Promise<T>): Promise<{ result: T; forked: number; relayed: number }> {
  const by = Date.now() + 5_000;
  while (!relayStatus().ready && Date.now() < by) await new Promise((r) => setTimeout(r, 10));
  let forked = 0;
  let relayed = 0;
  const started = (m: unknown) => {
    if ((m as { process?: { spawnfile?: string } }).process?.spawnfile === file) forked++;
  };
  subscribe("tracing:child_process.spawn:start", started);
  onRelayed((f) => {
    if (f === file) relayed++;
    return { done: () => {} };
  });
  try {
    return { result: await read(), forked, relayed };
  } finally {
    onRelayed(null);
    unsubscribe("tracing:child_process.spawn:start", started);
  }
}
