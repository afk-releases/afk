import { spawn as spawnChild } from "node:child_process";
import type http from "node:http";
import { createInterface } from "node:readline";
import { stripInlineFilename } from "./playwright-inline.ts";

/**
 * A Kiro session's browser, started by its runner rather than by kiro-cli
 * (AFK-10252). A Kiro organisation may allow MCP servers only from its own
 * registry, and kiro-cli then drops the Playwright server afk hands it, so
 * the session is offered tools that never appear. The runner starts the
 * session's Playwright MCP server itself, as its child over stdio, and
 * serves it on its loopback as `/mcp/playwright`: to `afk-tool` where the
 * session reaches afk's tools by command, and to kiro-cli as an http server,
 * as the harness is, otherwise. Either way the runner knows whether it
 * started, and a session whose browser didn't is told why in its steering
 * (`kiroBrowserNote`), with no browser tools offered.
 *
 * The host answers `initialize` itself, from its own handshake with the
 * server, so each client that connects gets the same server and browser.
 * Every other request goes to the server under an id of the host's own, a
 * call to one of `INLINE_ONLY_TOOLS` with its `filename` taken out as the
 * stdio proxy takes it (`playwright-inline.ts`), and its answer comes back
 * under the client's id. A server that has ended is started again at the
 * next request.
 *
 * Only erasable TypeScript here: the runner loads it under node's type
 * stripping.
 */

type Json = Record<string, unknown>;

/** The session's `playwright` server as its spec names it: a stdio command. */
export interface BrowserServer {
  command: string;
  args?: string[];
  env?: Record<string, string>;
  /** Milliseconds a call may take (`PLAYWRIGHT_CALL_TIMEOUT_MS`). */
  timeout?: number;
}

/** Whether the browser is up, or why it isn't. */
export type BrowserState = { up: true } | { up: false; why: string };

/** What a spawned server is, as the host drives it. */
export interface HostedProcess {
  stdin: NodeJS.WritableStream;
  stdout: NodeJS.ReadableStream;
  stderr?: NodeJS.ReadableStream | null;
  kill(signal?: NodeJS.Signals): boolean;
  on(event: "exit", listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
  on(event: "error", listener: (e: Error) => void): unknown;
}

export interface BrowserHostOptions {
  server: BrowserServer;
  cwd: string;
  /** The env the session's CLI runs in, which the server's own `env` goes over. */
  env: Record<string, string>;
  spawn?: (command: string, args: string[], opts: { cwd: string; env: Record<string, string> }) => HostedProcess;
  /** How long the server has to answer `initialize`. */
  startMs?: number;
  log?: (...args: unknown[]) => void;
}

/**
 * How often a held SSE answer says it is still alive with a comment, so
 * nothing between its server and its client calls the call idle: the
 * runner's, for every call it holds, and a research turn's browser's
 * (AFK-10525).
 */
export const KEEPALIVE_MS = 15_000;

/** The MCP revision the host speaks to the server. */
const PROTOCOL = "2025-06-18";
/** Long enough for npx to fetch the package on a machine that has never run it. */
export const BROWSER_START_MS = 120_000;
/** `PLAYWRIGHT_CALL_TIMEOUT_MS` in `session-specs.ts`, where a server names none. */
const CALL_MS = 5 * 60_000;
/** How much of the server's stderr a failure quotes: the last few lines of a crash, short enough to sit in a steering line. */
const STDERR_KEEP = 600;

/** Whether a spec's `playwright` server is one the host can start: a stdio command. */
export function hostable(server: unknown): server is BrowserServer {
  const s = server as { type?: unknown; command?: unknown; url?: unknown } | undefined;
  return !!s && typeof s.command === "string" && !!s.command && (s.type === undefined || s.type === "stdio");
}

function defaultSpawn(command: string, args: string[], opts: { cwd: string; env: Record<string, string> }): HostedProcess {
  return spawnChild(command, args, { cwd: opts.cwd, env: opts.env as NodeJS.ProcessEnv, stdio: "pipe" }) as HostedProcess;
}

/** The words a browser call is answered with where the browser isn't up, has ended, or didn't answer in time. */
export const browserNotRunning = (why: string) => `this session's browser isn't running: ${why}`;
export const browserEnded = (why: string) => `this session's browser ended: ${why}`;
export const browserNoAnswer = (ms: number) => `this session's browser didn't answer within ${ms >= 1000 ? `${Math.round(ms / 1000)} s` : `${ms} ms`}`;

/** A JSON-RPC error answer to `id`. */
export function rpcError(id: unknown, message: string): Json {
  return { jsonrpc: "2.0", id: id ?? null, error: { code: -32603, message } };
}

export class BrowserHost {
  private readonly o: BrowserHostOptions;
  private readonly log: (...args: unknown[]) => void;
  private child: HostedProcess | null = null;
  private starting: Promise<BrowserState> | null = null;
  private current: BrowserState = { up: false, why: "it has not been started" };
  private initResult: unknown = null;
  private nextId = 1;
  private readonly pending = new Map<number, { resolve: (m: Json) => void; timer: ReturnType<typeof setTimeout> }>();
  private stderr = "";
  private closed = false;

  constructor(o: BrowserHostOptions) {
    this.o = o;
    this.log = o.log ?? (() => {});
  }

  /** Whether the browser is up now, or why not. */
  get state(): BrowserState {
    return this.current;
  }

  /** Starts the server, once at a time, and says how it went. */
  start(): Promise<BrowserState> {
    if (this.closed) return Promise.resolve({ up: false, why: "the session has ended" });
    if (this.current.up) return Promise.resolve(this.current);
    this.starting ??= this.startOnce().finally(() => {
      this.starting = null;
    });
    return this.starting;
  }

  /**
   * One JSON-RPC message from a client: its answer, or null for a
   * notification, which needs none.
   */
  async request(message: unknown): Promise<Json | null> {
    if (!message || typeof message !== "object" || Array.isArray(message)) return rpcError(null, "not one JSON-RPC message");
    const m = message as Json;
    if (m.id === undefined || m.id === null) return null;
    if (m.method === "initialize") return this.initResult ? { jsonrpc: "2.0", id: m.id, result: this.initResult } : this.down(m.id, await this.start());
    const state = await this.start();
    if (!state.up) return this.down(m.id, state);
    return this.send(m);
  }

  /** The server stopped, and every call still waiting answered. */
  close(): void {
    this.closed = true;
    this.current = { up: false, why: "the session has ended" };
    this.child?.kill("SIGTERM");
    this.child = null;
    this.failAll("the session has ended");
  }

  private down(id: unknown, state: BrowserState): Json {
    return rpcError(id, browserNotRunning(state.up ? "" : state.why));
  }

  private async startOnce(): Promise<BrowserState> {
    const { server, cwd } = this.o;
    const spawn = this.o.spawn ?? defaultSpawn;
    this.stderr = "";
    let child: HostedProcess;
    try {
      child = spawn(server.command, server.args ?? [], { cwd, env: { ...this.o.env, ...(server.env ?? {}) } });
    } catch (e) {
      return this.fail(`${server.command} could not start: ${e instanceof Error ? e.message : String(e)}`);
    }
    this.child = child;
    const ended = new Promise<string>((resolve) => {
      child.on("error", (e) => resolve(`${server.command} could not start: ${e.message}`));
      child.on("exit", (code, signal) => resolve(`its server ended${signal ? ` on ${signal}` : ` with code ${code}`}${this.stderrTail()}`));
    });
    void ended.then((why) => {
      if (this.child !== child) return;
      this.child = null;
      if (this.current.up) this.log(`the browser's server ended: ${why}`);
      this.current = { up: false, why };
      this.failAll(browserEnded(why));
    });
    child.stdin.on("error", () => {});
    child.stderr?.on("data", (chunk: Buffer | string) => {
      this.stderr = (this.stderr + String(chunk)).slice(-STDERR_KEEP);
    });
    createInterface({ input: child.stdout, crlfDelay: Infinity }).on("line", (line) => this.heard(line));
    const startMs = this.o.startMs ?? BROWSER_START_MS;
    const init = this.send({ jsonrpc: "2.0", id: 0, method: "initialize", params: { protocolVersion: PROTOCOL, capabilities: {}, clientInfo: { name: "afk-runner", version: "1" } } }, startMs);
    const outcome = await Promise.race([init.then((a) => ({ answer: a })), ended.then((why) => ({ why }))]);
    if ("why" in outcome) return this.fail(outcome.why);
    if (outcome.answer.error || !outcome.answer.result) {
      child.kill("SIGTERM");
      const said = (outcome.answer.error as { message?: string } | undefined)?.message ?? "no result";
      return this.fail(`its server didn't answer initialize: ${said}${this.stderrTail()}`);
    }
    this.initResult = outcome.answer.result;
    this.write({ jsonrpc: "2.0", method: "notifications/initialized" });
    this.current = { up: true };
    this.log(`the browser's server is up (${server.command})`);
    return this.current;
  }

  private fail(why: string): BrowserState {
    this.child?.kill("SIGTERM");
    this.child = null;
    this.current = { up: false, why };
    this.log(`the browser's server isn't up: ${why}`);
    return this.current;
  }

  private stderrTail(): string {
    const tail = this.stderr.trim().split("\n").slice(-4).join(" / ");
    return tail ? `; its last words: ${tail}` : "";
  }

  /** One request to the server under an id of the host's own, answered under the caller's. */
  private send(m: Json, ms: number = this.o.server.timeout ?? CALL_MS): Promise<Json> {
    const id = this.nextId++;
    return new Promise<Json>((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        resolve(rpcError(m.id, browserNoAnswer(ms)));
      }, ms);
      timer.unref?.();
      this.pending.set(id, { resolve: (answer) => resolve({ ...answer, id: m.id }), timer });
      this.write({ ...m, id });
    });
  }

  private write(m: Json): void {
    this.child?.stdin.write(`${stripInlineFilename(JSON.stringify(m))}\n`);
  }

  /** A line from the server: an answer to a waiting request; anything else, its own requests and notifications, goes unanswered. */
  private heard(line: string): void {
    let m: Json;
    try {
      m = JSON.parse(line) as Json;
    } catch {
      return;
    }
    if (typeof m.id !== "number" || m.method !== undefined) return;
    const waiting = this.pending.get(m.id);
    if (!waiting) return;
    this.pending.delete(m.id);
    clearTimeout(waiting.timer);
    waiting.resolve(m);
  }

  private failAll(why: string): void {
    for (const [id, waiting] of this.pending) {
      clearTimeout(waiting.timer);
      waiting.resolve(rpcError(id, why));
    }
    this.pending.clear();
  }
}

/**
 * One request to the hosted browser on the runner's loopback, from kiro-cli
 * as an http MCP server or from `afk-tool`: answered by the host, a
 * `tools/call` as an event stream with a comment every `keepaliveMs`, as
 * the runner holds a harness call open, and a notification with 202.
 */
export async function serveBrowser(host: BrowserHost, req: http.IncomingMessage, res: http.ServerResponse, keepaliveMs: number): Promise<void> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    parsed = null;
  }
  if ((parsed as { method?: unknown } | null)?.method !== "tools/call") {
    const answer = await host.request(parsed);
    if (!answer) {
      res.writeHead(202);
      res.end();
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(answer));
    return;
  }
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
  const keepalive = setInterval(() => res.write(": held\n\n"), keepaliveMs);
  try {
    res.end(`event: message\ndata: ${JSON.stringify(await host.request(parsed))}\n\n`);
  } finally {
    clearInterval(keepalive);
  }
}
