import { AsyncLocalStorage, AsyncResource } from "node:async_hooks";
import type * as ChildProcessModule from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { syncBuiltinESMExports } from "node:module";
import { finished, Readable, Writable } from "node:stream";
import { getSystemErrorName, promisify } from "node:util";
import { lowerChild } from "./child-nice";
import { log } from "./log";

/**
 * Every `execFile` the hub's server makes, run by a small process of its own
 * (AFK-7713). On Linux a spawn holds the calling thread while libuv's fork
 * copies the page tables of the whole process, so the hold grows with the
 * server's memory: 37 ms a spawn on the leader's day at 1.84 GB, 282 s of
 * held thread an hour (`spawn_readings`, 24 to 25 Nov 2026), against under
 * a millisecond from a bare node. The relay is a bare node, forked at boot
 * before the heap grows, and forks each command for the server.
 *
 * `relayExecFile()` runs first in `register()`, from a static import, before
 * anything holds a `promisify(execFile)` of its own (outside-count.ts names
 * the trap): it replaces `child_process.execFile` and its `promisify.custom`
 * in the one builtin module both bundles share, and syncs the ESM bindings.
 * A call goes to the relay while the relay answers its pings, and to the
 * real `execFile` otherwise, as does a call this can't carry: an
 * AbortSignal, a `shell`, a `stdio` of its own. `spawn` stays real: what
 * streams for long (git's http-backend, `cat-file --batch`, a session's
 * engine) forks from the server as before, and `spawn_readings` reads it.
 *
 * Across the process boundary, Node's IPC with advanced serialization. The
 * server sends `{ id, file, args, options }` and then the caller's input as
 * it writes it (`{ id, input }`, `{ id, end }`) and any kill (`{ id, kill }`);
 * the relay sends back, as they happen, the child's pid, each chunk of its
 * stdout and stderr, and its error, exit and close. So the relay holds a
 * chunk at a time, never a whole output, and pauses its children's output
 * while the server is behind. The output is gathered here as Node's own
 * `execFile` gathers it, `maxBuffer`, `encoding`, `timeout` and the
 * overrun's kill included: `stand-in execFile` below is Node 24's, run on a
 * child the relay feeds. Each call's callback and its child's events run in
 * an `AsyncResource` made at the call, so a reply runs in its caller's
 * context, as a real child's handle's do. The relay itself is forked from
 * the context this module loaded in, outside every request, tick and
 * transaction (rule 2.44).
 *
 * While the relay is dead or restarting, calls take the real `execFile`. A
 * relay is dead when it exits, its channel closes, or it misses a ping's
 * deadline: the server kills its process group, which holds every command
 * the relay started, and then fails each call in flight as a killed child
 * (`killed`, signal `SIGKILL`), replaying none, since a `git push` is not
 * idempotent. It forks a new one after 1 s, doubling to 60 s while forks
 * fail. A relay whose server goes kills its own children and exits.
 *
 * State on `globalThis`, since both bundles load this module (rule 2.15).
 * exec-relay.test.ts holds each shape of call to the real `execFile`.
 */

type Real = Pick<typeof ChildProcessModule, "execFile" | "spawn">;
type Done = (error: Error | null, stdout: string | Buffer, stderr: string | Buffer) => void;
type Pair = [number | null, NodeJS.Signals | null];

/** What the relay sends back about one call. */
type Reply = {
  id: number;
  pid?: number | null;
  spawned?: true;
  out?: Uint8Array;
  err?: Uint8Array;
  error?: Record<string, unknown>;
  stdinError?: Record<string, unknown>;
  exit?: Pair;
  close?: Pair;
  pong?: number;
  rss?: number;
};

/**
 * The relay, run as `node --input-type=module -e`, so it needs no file of its
 * own in the image. It starts each command with `spawn`, in its own process
 * group (it leads it), and forwards everything as it happens.
 */
export const RELAY_SOURCE = String.raw`
import { spawn } from "node:child_process";
const SELF = "\0the error itself";
const fieldsOf = (e) => Object.fromEntries(Object.getOwnPropertyNames(e).filter((k) => k !== "stack").map((k) => [k, e[k] === e ? SELF : e[k]]));
const running = new Map();
// What has been sent and not yet written to the channel: past the mark, every child's output waits.
// At 4 MB the relay stayed at 0.07 GB of RSS with 32 calls each printing 8 MB at once (AFK-7713),
// four times the most git children the leader ran in a week, so its own forks stay a bare node's.
let behind = 0;
const MARK = 4 * 1024 * 1024;
const pause = () => { for (const c of running.values()) { c.stdout?.pause(); c.stderr?.pause(); } };
const resume = () => { for (const c of running.values()) { c.stdout?.resume(); c.stderr?.resume(); } };
const send = (m, size = 0) => {
  if (!process.connected) return;
  behind += size;
  if (behind > MARK) pause();
  process.send(m, (e) => { behind -= size; if (behind <= MARK) resume(); });
};
process.on("message", (m) => {
  if (m.ping !== undefined) return send({ pong: m.ping, rss: process.memoryUsage.rss() });
  if (m.file === undefined) {
    const c = running.get(m.id);
    if (!c) return;
    if (m.input !== undefined) c.stdin?.write(Buffer.from(m.input.buffer, m.input.byteOffset, m.input.byteLength));
    if (m.end) c.stdin?.end();
    if (m.kill) { try { c.kill(m.kill); } catch {} }
    return;
  }
  const id = m.id;
  let child;
  try {
    child = spawn(m.file, m.args, m.options);
  } catch (e) {
    send({ id, error: fieldsOf(e) });
    send({ id, close: [null, null] });
    return;
  }
  running.set(id, child);
  send({ id, pid: child.pid ?? null });
  child.on("spawn", () => send({ id, spawned: true }));
  child.stdout?.on("data", (d) => send({ id, out: d }, d.length));
  child.stderr?.on("data", (d) => send({ id, err: d }, d.length));
  if (behind > MARK) { child.stdout?.pause(); child.stderr?.pause(); }
  child.stdin?.on("error", (e) => send({ id, stdinError: fieldsOf(e) }));
  // A command that never started (ENOENT) closes straight after its error, so both go in one message.
  let unstarted;
  child.on("error", (e) => (child.pid === undefined ? (unstarted = fieldsOf(e)) : send({ id, error: fieldsOf(e) })));
  child.on("exit", (code, signal) => send({ id, exit: [code, signal] }));
  child.on("close", (code, signal) => { running.delete(id); send({ id, ...(unstarted ? { error: unstarted } : {}), close: [code, signal] }); });
});
// The server has gone: nothing it started outlives it. Each child is killed and reaped, then the group.
process.on("disconnect", () => {
  const left = [...running.values()].filter((c) => c.exitCode === null && c.signalCode === null);
  const done = () => { try { process.kill(-process.pid, "SIGKILL"); } catch {} process.exit(0); };
  if (!left.length) return done();
  let n = left.length;
  for (const c of left) { c.once("exit", () => --n || done()); try { c.kill("SIGKILL"); } catch {} }
  setTimeout(done, 1000).unref();
});
`;

/** One call in flight through the relay. */
interface Call {
  child: RelayedChild;
  resource: AsyncResource;
  /** The server's own time on it so far: the send, and the handling of each reply. */
  ms: number;
  report?: Relayed;
  /** Forgets the starter noted for its pid, once the call has closed. */
  forget?: () => void;
}

/** spawn-holds' hooks on one relayed call: its pid, once the relay sends it, and the server's own time on it, once it closes. */
export interface Relayed {
  started?: (pid: number) => () => void;
  done: (serverMs: number) => void;
}

interface State {
  installed: boolean;
  real: Real | null;
  relay: ChildProcess | null;
  /** True once the relay has answered a ping, and until it dies. */
  ready: boolean;
  /** Every relay forked by this process, so a test can wait on a restart. */
  forks: number;
  deaths: number;
  calls: Map<number, Call>;
  next: number;
  backoff: number;
  restart: NodeJS.Timeout | null;
  ping: NodeJS.Timeout | null;
  /** The second look a missed deadline takes a turn later, after the poll that reads the channel (AFK-14072). */
  look: NodeJS.Immediate | null;
  /** The ping out and when it went, cleared by its pong. */
  awaiting: { n: number; at: number } | null;
  pingMs: number;
  deadlineMs: number;
  lastRss: number | null;
  /** spawn-holds' tally of a relayed call and its starter's note, set by `countSpawnHolds` (AFK-7713, AFK-13692). */
  onRelayed: ((file: string) => Relayed) | null;
}

const g = globalThis as unknown as { __afkExecRelayV1?: State };
const state = (): State =>
  (g.__afkExecRelayV1 ??= {
    installed: false,
    real: null,
    relay: null,
    ready: false,
    forks: 0,
    deaths: 0,
    calls: new Map(),
    next: 0,
    backoff: 1_000,
    restart: null,
    ping: null,
    look: null,
    awaiting: null,
    pingMs: 10_000,
    // The relay's thread only forwards and spawns: its longest turn is a bare node's fork, under 1 ms,
    // so 10 s is no hold of its own but a relay that is wedged or gone. The server's own holds don't
    // count against it: a ping timer that fired late starts the wait again, and one that finds the
    // deadline passed looks again after the next poll, which reads a pong waiting on the channel (`ping`).
    deadlineMs: 10_000,
    lastRss: null,
    onRelayed: null,
  });

// The context this module loaded in: at boot, outside every request, tick and transaction (rule 2.44).
const atLoad = AsyncLocalStorage.snapshot();

/** Set how spawn-holds tallies a relayed call. */
export function onRelayed(tally: State["onRelayed"]): void {
  state().onRelayed = tally;
}

/** The relay's pid, its readiness and its last reported RSS, for a test or a reading. */
export function relayStatus() {
  const s = state();
  return { pid: s.relay?.pid ?? null, ready: s.ready, forks: s.forks, deaths: s.deaths, inFlight: s.calls.size, rss: s.lastRss };
}

/**
 * Put the relay in front of every `execFile` in this process, once, and fork
 * it. Synchronous, so nothing that loads after it holds the real function.
 */
export function relayExecFile(): void {
  const s = state();
  if (s.installed) return;
  s.installed = true;
  // The builtin itself, read at the call: a test's vi.mock of node:child_process imports this module from its factory.
  const childProcess = process.getBuiltinModule("node:child_process");
  const cp = childProcess as unknown as Record<string, unknown>;
  const real: Real = { execFile: childProcess.execFile, spawn: childProcess.spawn };
  s.real = real;
  const wrapped = relayingExecFile(real);
  cp.execFile = wrapped;
  syncBuiltinESMExports();
  startRelay();
}

/** An `execFile` that relays while the relay answers, and calls `real` otherwise. */
export function relayingExecFile(real: Real): typeof ChildProcessModule.execFile {
  const s = state();
  s.real ??= real;
  function execFile(this: unknown, file: string, ...rest: unknown[]) {
    if (!s.ready || !s.relay || !carried(file, rest)) return (real.execFile as (...a: unknown[]) => unknown).call(this, file, ...rest);
    return standInExecFile(file, ...rest);
  }
  Object.defineProperty(execFile, promisify.custom, {
    value: (file: string, args?: unknown, options?: unknown) => {
      let child: unknown;
      const p = new Promise((resolve, reject) => {
        child = (execFile as (...a: unknown[]) => unknown)(file, args, options, (err: Error | null, stdout: unknown, stderr: unknown) => {
          if (err !== null) reject(Object.assign(err, { stdout, stderr }));
          else resolve({ stdout, stderr });
        });
      });
      return Object.assign(p, { child });
    },
  });
  return execFile as unknown as typeof ChildProcessModule.execFile;
}

/** Whether the relay can carry a call with these arguments: what it can't goes to the real execFile. */
function carried(file: unknown, rest: unknown[]): boolean {
  // What the real call validates as it starts, throwing at once, it validates here too: a file or
  // argument holding a null byte, and a cwd that isn't a string (a URL, which it reads, or a mistake).
  if (typeof file !== "string" || file.includes("\0")) return false;
  if (Array.isArray(rest[0]) && rest[0].some((a) => String(a).includes("\0"))) return false;
  const options = rest.find((r, i) => i < 2 && r !== null && typeof r === "object" && !Array.isArray(r)) as Record<string, unknown> | undefined;
  if (!options) return true;
  return !options.signal && !options.shell && options.stdio === undefined && !options.detached && (options.cwd == null || typeof options.cwd === "string");
}

/** Fork the relay, from the context this module loaded in. */
export function startRelay(): void {
  const s = state();
  if (s.relay || s.restart || !s.real) return;
  atLoad(() => fork(s));
}

function fork(s: State) {
  let relay: ChildProcess;
  try {
    relay = s.real!.spawn(process.execPath, ["--input-type=module", "-e", RELAY_SOURCE], {
      stdio: ["ignore", "inherit", "inherit", "ipc"],
      serialization: "advanced",
      detached: true,
      cwd: process.cwd(),
    });
  } catch (e) {
    log.error("exec-relay", "the exec relay could not start, so every execFile forks from the server", e);
    return later(s);
  }
  s.relay = relay;
  // Below the server's thread, and so is every command it starts (child-nice.ts, AFK-13692).
  lowerChild(relay.pid);
  s.forks++;
  s.ready = false;
  const startedAt = performance.now();
  relay.unref();
  relay.channel?.unref();
  relay.on("message", (m: Reply) => heard(s, relay, m, startedAt));
  relay.on("error", (e) => died(s, relay, `failed: ${e.message}`));
  relay.on("exit", (code, signal) => died(s, relay, `exited (${signal ?? code})`));
  relay.on("disconnect", () => died(s, relay, "closed its channel"));
  ping(s, relay);
}

function ping(s: State, relay: ChildProcess, due?: number, looked = false) {
  if (s.relay !== relay) return;
  const now = performance.now();
  // A timer that fired a second late found the server's own thread held, with any pong still unread
  // on the channel: the wait starts again rather than killing a relay that answered.
  if (s.awaiting && due !== undefined && now - due > 1_000) s.awaiting.at = now;
  if (s.awaiting && now - s.awaiting.at > s.deadlineMs) return pastDeadline(s, relay, looked);
  if (!s.awaiting) {
    s.awaiting = { n: s.next++, at: performance.now() };
    try {
      relay.send({ ping: s.awaiting.n });
    } catch (e) {
      return died(s, relay, `took no ping: ${(e as Error).message}`);
    }
  }
  const wait = s.ready ? Math.min(s.pingMs, s.deadlineMs) : Math.min(1_000, s.deadlineMs);
  const at = performance.now() + wait;
  s.ping = setTimeout(() => ping(s, relay, at), wait);
  s.ping.unref();
}

/**
 * A ping's deadline found passed. A turn's timers run ahead of its poll, so a thread held to less
 * than a second past the deadline leaves a pong that came in the hold unread: the relay is dead
 * only once the look a turn later, after the poll, still finds it missing (AFK-14072).
 */
function pastDeadline(s: State, relay: ChildProcess, looked: boolean) {
  if (looked) return died(s, relay, `missed a ping's ${s.deadlineMs} ms deadline`);
  s.look = setImmediate(() => {
    s.look = null;
    ping(s, relay, undefined, true);
  });
  s.look.unref();
}

function heard(s: State, relay: ChildProcess, m: Reply, startedAt: number) {
  if (s.relay !== relay) return;
  if (m.pong !== undefined) {
    if (s.awaiting?.n !== m.pong) return;
    s.awaiting = null;
    s.lastRss = m.rss ?? null;
    if (!s.ready) {
      s.ready = true;
      s.backoff = 1_000;
      log.info("exec-relay", `the exec relay answers (pid ${relay.pid}, ${Math.round(performance.now() - startedAt)} ms after its fork): every execFile runs through it`);
    }
    return;
  }
  const call = s.calls.get(m.id);
  if (!call) return;
  const t0 = performance.now();
  call.resource.runInAsyncScope(() => call.child.hear(m));
  call.ms += performance.now() - t0;
  noteStarted(call, m.pid);
  if (m.close) {
    s.calls.delete(m.id);
    if (s.calls.size === 0) relay.channel?.unref();
    closed(call);
  }
}

/** A relayed call's pid, once the relay sends it, to spawn-holds' note of its starter. */
function noteStarted(call: Call, pid: number | null | undefined) {
  if (pid) call.forget = call.report?.started?.(pid);
}

/** A relayed call closed or lost: its starter forgotten, and its time to the tally. */
function closed(call: Call) {
  call.forget?.();
  call.report?.done(call.ms);
}

function died(s: State, relay: ChildProcess, why: string) {
  if (s.relay !== relay) return;
  s.relay = null;
  s.ready = false;
  s.awaiting = null;
  s.deaths++;
  if (s.ping) clearTimeout(s.ping);
  s.ping = null;
  if (s.look) clearImmediate(s.look);
  s.look = null;
  // Its group first: nothing it started runs on once its call reads as killed.
  if (relay.pid) {
    try {
      process.kill(-relay.pid, "SIGKILL");
    } catch {}
  }
  const calls = [...s.calls.values()];
  s.calls.clear();
  log.warn("exec-relay", `the exec relay ${why}; ${calls.length} call(s) in flight fail as killed, and execFile forks from the server until a new relay answers`);
  for (const call of calls) {
    call.resource.runInAsyncScope(() => call.child.lost());
    closed(call);
  }
  relay.channel?.unref();
  later(s);
}

function later(s: State) {
  const wait = s.backoff;
  s.backoff = Math.min(60_000, s.backoff * 2);
  s.restart = setTimeout(() => {
    s.restart = null;
    startRelay();
  }, wait);
  s.restart.unref();
}

/** Stop the relay and forget it, for a test: the next `startRelay` forks afresh. */
export function stopRelay(): void {
  const s = state();
  if (s.restart) clearTimeout(s.restart);
  s.restart = null;
  const relay = s.relay;
  if (relay) died(s, relay, "was stopped");
  if (s.restart) clearTimeout(s.restart);
  s.restart = null;
  s.backoff = 1_000;
}

/** Set the ping's interval and deadline, for a test, from the next ping on, which goes now. */
export function relayPings(pingMs: number, deadlineMs: number): void {
  const s = Object.assign(state(), { pingMs, deadlineMs });
  if (s.ping) clearTimeout(s.ping);
  if (s.look) clearImmediate(s.look);
  s.look = null;
  if (s.relay) ping(s, s.relay);
}

// Advanced serialization hands a Buffer back as a Uint8Array.
const bytes = (u: Uint8Array) => (Buffer.isBuffer(u) ? u : Buffer.from(u.buffer, u.byteOffset, u.byteLength));
const SELF = "\0the error itself";
const errorOf = (fields: Record<string, unknown>) => {
  const error = new Error(fields.message as string);
  return Object.assign(error, Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, v === SELF ? error : v])));
};

/** The child a relayed `execFile` returns: what callers read of a real one, fed by the relay. */
class RelayedChild extends EventEmitter {
  // Readables each chunk is pushed into as it comes, as a socket's are: a PassThrough held its writes
  // back past its high-water mark and then decoded the backlog in one turn, 37 ms for 100 MB.
  readonly stdout = new Readable({ read() {} });
  readonly stderr = new Readable({ read() {} });
  readonly stdin: Writable;
  pid: number | undefined = undefined;
  killed = false;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  readonly spawnfile: string;
  readonly spawnargs: string[];
  readonly connected = false;
  private closed = false;

  constructor(
    private readonly id: number,
    file: string,
    args: string[],
    private readonly send: (m: object) => boolean,
  ) {
    super();
    this.spawnfile = file;
    this.spawnargs = [file, ...args];
    this.stdin = new Writable({
      write: (chunk: Buffer, _encoding, cb) => {
        if (!this.closed) this.send({ id, input: chunk });
        cb();
      },
      final: (cb) => {
        if (!this.closed) this.send({ id, end: true });
        cb();
      },
    });
  }

  kill(signal: NodeJS.Signals | number = "SIGTERM"): boolean {
    if (this.closed || this.exitCode !== null || this.signalCode !== null) return false;
    this.send({ id: this.id, kill: signal });
    this.killed = true;
    return true;
  }

  ref() {}
  unref() {}

  hear(m: Reply) {
    if (m.pid !== undefined) this.pid = m.pid ?? undefined;
    if (m.spawned) this.emit("spawn");
    if (m.out && !this.stdout.destroyed) this.stdout.push(bytes(m.out));
    if (m.err && !this.stderr.destroyed) this.stderr.push(bytes(m.err));
    if (m.stdinError) this.stdin.destroy(errorOf(m.stdinError));
    if (m.error) this.emit("error", errorOf(m.error));
    if (m.exit) {
      [this.exitCode, this.signalCode] = m.exit;
      this.emit("exit", ...m.exit);
    }
    if (m.close) this.close(m.close);
  }

  /** The relay died under it: it ends as a child killed outright would. */
  lost() {
    if (this.closed) return;
    this.killed = true;
    if (this.exitCode === null && this.signalCode === null) {
      this.signalCode = "SIGKILL";
      this.emit("exit", null, "SIGKILL");
    }
    this.close([null, "SIGKILL"]);
  }

  // As a real child's: its close follows the end of both streams, so every chunk is read first.
  private close(pair: Pair) {
    if (this.closed) return;
    this.closed = true;
    this.stdin.destroy();
    if (!this.stdout.destroyed) this.stdout.push(null);
    if (!this.stderr.destroyed) this.stderr.push(null);
    let n = 2;
    const after = () => --n || this.emit("close", ...pair);
    finished(this.stdout, after);
    finished(this.stderr, after);
  }
}

/** Node's `normalizeExecFileArgs`, for the shapes the server's code calls with. */
function normalize(file: string, rest: unknown[]): { args: string[]; options: Record<string, unknown>; callback?: Done } {
  let [args, options, callback] = rest as [unknown, unknown, unknown];
  if (args == null) args = [];
  else if (typeof args === "object" && !Array.isArray(args)) [callback, options, args] = [options, args, []];
  else if (typeof args === "function") [callback, options, args] = [args, null, []];
  if (typeof options === "function") [callback, options] = [options, null];
  return { args: (args as string[]).map(String), options: (options ?? {}) as Record<string, unknown>, callback: callback as Done | undefined };
}

/**
 * Node 24.22.1's `execFile`, on a child the relay feeds: the same defaults,
 * gathering, `maxBuffer`, `timeout`, kill and error.
 */
function standInExecFile(file: string, ...rest: unknown[]): RelayedChild {
  const s = state();
  const t0 = performance.now();
  const n = normalize(file, rest);
  const args = n.args;
  const resource = new AsyncResource("AFK_EXEC_RELAY");
  const given = n.callback;
  // The callback runs in its caller's context, as a real child's handle runs it.
  const callback: Done | undefined = given && ((e, o, r) => resource.runInAsyncScope(given, null, e, o, r));
  const options = { encoding: "utf8", timeout: 0, maxBuffer: 1024 * 1024, killSignal: "SIGTERM" as NodeJS.Signals | number, cwd: null, env: null, ...n.options } as Record<string, unknown> & {
    encoding: string;
    timeout: number;
    maxBuffer: number;
    killSignal: NodeJS.Signals | number;
  };
  const relay = s.relay!;
  const id = s.next++;
  const send = (m: object) => {
    try {
      return relay.send(m);
    } catch {
      return false;
    }
  };
  const child = new RelayedChild(id, file, args, send);
  const call: Call = { child, resource, ms: 0, report: s.onRelayed?.(file) };
  s.calls.set(id, call);
  relay.channel?.ref();
  const env = (options.env ?? process.env) as Record<string, string | undefined>;
  send({
    id,
    file,
    args,
    options: {
      cwd: options.cwd ?? process.cwd(),
      env: Object.fromEntries(Object.entries(env).filter(([, v]) => v !== undefined)),
      ...(options.uid !== undefined ? { uid: options.uid } : {}),
      ...(options.gid !== undefined ? { gid: options.gid } : {}),
    },
  });

  const encoding = options.encoding !== "buffer" && Buffer.isEncoding(options.encoding) ? options.encoding : null;
  const _stdout: (string | Buffer)[] = [];
  const _stderr: (string | Buffer)[] = [];
  let stdoutLen = 0;
  let stderrLen = 0;
  let killed = false;
  let exited = false;
  let timeoutId: NodeJS.Timeout | null = null;
  let ex: (Error & { cmd?: string }) | null = null;
  let cmd = file;

  function exithandler(code?: number | null, signal?: NodeJS.Signals | null) {
    if (exited) return;
    exited = true;
    if (timeoutId) {
      clearTimeout(timeoutId);
      timeoutId = null;
    }
    if (!callback) return;
    const stdout = encoding || child.stdout.readableEncoding ? _stdout.join("") : Buffer.concat(_stdout as Buffer[]);
    const stderr = encoding || child.stderr.readableEncoding ? _stderr.join("") : Buffer.concat(_stderr as Buffer[]);
    if (!ex && code === 0 && signal === null) {
      callback(null, stdout, stderr);
      return;
    }
    if (args?.length) cmd += ` ${args.join(" ")}`;
    ex ||= Object.assign(new Error(`Command failed: ${cmd}\n${stderr}`), {
      code: code != null && code < 0 ? getSystemErrorName(code) : code,
      killed: child.killed || killed,
      signal: signal,
    });
    ex!.cmd = cmd;
    callback(ex, stdout, stderr);
  }

  function errorhandler(e: Error) {
    ex = e;
    child.stdout.destroy();
    child.stderr.destroy();
    exithandler();
  }

  function kill() {
    child.stdout.destroy();
    child.stderr.destroy();
    killed = true;
    child.kill(options.killSignal);
  }

  if (options.timeout > 0) {
    timeoutId = setTimeout(function delayedKill() {
      kill();
      timeoutId = null;
    }, options.timeout);
  }

  const gather = (stream: Readable, into: (string | Buffer)[], name: "stdout" | "stderr") => {
    if (encoding) stream.setEncoding(encoding);
    stream.on("data", (chunk: string | Buffer) => {
      if (options.maxBuffer === Infinity) {
        into.push(chunk);
        return;
      }
      const enc = stream.readableEncoding;
      const length = enc ? Buffer.byteLength(chunk as string, enc) : chunk.length;
      const before = name === "stdout" ? stdoutLen : stderrLen;
      const total = before + length;
      if (name === "stdout") stdoutLen = total;
      else stderrLen = total;
      if (total > options.maxBuffer) {
        const truncatedLen = options.maxBuffer - before;
        into.push(chunk.slice(0, truncatedLen));
        ex = Object.assign(new RangeError(`${name} maxBuffer length exceeded`), { code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" });
        kill();
      } else {
        into.push(chunk);
      }
    });
  };
  gather(child.stdout, _stdout, "stdout");
  gather(child.stderr, _stderr, "stderr");

  child.addListener("close", exithandler);
  child.addListener("error", errorhandler);
  call.ms += performance.now() - t0;
  return child;
}
