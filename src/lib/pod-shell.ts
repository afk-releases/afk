/**
 * A person's shell in a cell session's pod (AFK-964), started by its runner.
 * On a hub nothing of afk's reaches into a cell's pod, and the cell agent's
 * connection is a long poll that can't stream, so the hub asks the runner
 * over its inbox (`/shell`) and the runner starts a login shell on a pty in
 * its pod and joins it to a websocket it dials to the hub's side port with
 * the session's token, through its cell agent's runner forwarder and the
 * door's `/ws`, the way `pod-forwards.ts` pipes a port. The hub keeps the
 * scrollback, reattach and resize (`session-shells.ts`); here the shell lives
 * exactly as long as its pipe.
 *
 * The shell opens in the session's working directory, with the environment
 * the session's own tools get, so a person sees the pod as the session does.
 * It is the session's pod, not the person's: nothing of theirs is here, and
 * nothing is placed here (command cards go to their own shell pod, ADR 0083).
 *
 * Node's own modules only, and only erasable TypeScript: the runner imports
 * it with node's type stripping. node-pty is loaded when a shell is first
 * asked for, from the runner image's own `node_modules`.
 */
import { existsSync } from "node:fs";
import { shellPipePath, type RunnerShell } from "./runner-protocol.ts";

/** A stream's name, as afk mints them. */
const STREAM = /^[A-Za-z0-9_-]{8,64}$/;

/** What this needs of a pty: node-pty's `IPty`, as far as it is used here. */
export interface PodPty {
  onData(cb: (data: string | Buffer) => void): unknown;
  onExit(cb: (e: { exitCode: number; signal?: number }) => void): unknown;
  write(data: string | Buffer): void;
  resize(cols: number, rows: number): void;
  kill(): void;
}

export type SpawnPty = (file: string, args: string[], opts: { cwd: string; env: Record<string, string>; cols: number; rows: number }) => Promise<PodPty>;

/** node-pty, as the runner image carries it; bytes rather than strings, so a multi-byte character split across reads survives. */
async function nodePtySpawn(file: string, args: string[], opts: { cwd: string; env: Record<string, string>; cols: number; rows: number }): Promise<PodPty> {
  const pty = (await import("node-pty")) as unknown as { spawn: (f: string, a: string[], o: object) => PodPty };
  return pty.spawn(file, args, { name: "xterm-256color", encoding: null, ...opts });
}

/** The pod's login shell: bash where the product's image has it, else sh, which every image has. */
export function podShell(exists: (p: string) => boolean = existsSync): string {
  return ["/bin/bash", "/usr/bin/bash"].find(exists) ?? "/bin/sh";
}

function size(n: unknown, fallback: number): number {
  return typeof n === "number" && Number.isFinite(n) && n >= 2 ? Math.min(1000, Math.floor(n)) : fallback;
}

export class PodShells {
  /** Open shells, by stream, so a stream is started once. */
  private readonly pipes = new Map<string, () => void>();

  /** The hub as this pod reaches it: its cell agent's runner forwarder. */
  private readonly server: URL;
  private readonly sessionId: string;
  /** `Bearer <the session's token>`. */
  private readonly auth: string;
  private readonly cwd: () => string;
  private readonly env: () => Record<string, string>;
  private readonly spawnPty: SpawnPty;
  private readonly log: (...args: unknown[]) => void;

  // No parameter properties: the runner loads this with node's type stripping.
  constructor(
    server: URL,
    sessionId: string,
    auth: string,
    where: { cwd: () => string; env: () => Record<string, string> },
    log: (...args: unknown[]) => void = () => {},
    spawnPty: SpawnPty = nodePtySpawn,
  ) {
    this.server = server;
    this.sessionId = sessionId;
    this.auth = auth;
    this.cwd = where.cwd;
    this.env = where.env;
    this.log = log;
    this.spawnPty = spawnPty;
  }

  /** How many shells are open now. */
  open(): number {
    return this.pipes.size;
  }

  /**
   * Start one shell and join it to the hub: the pty first, so a shell that
   * won't start is said in the answer, then the hub's websocket, with
   * whatever the shell printed meanwhile held for it. Either side ending
   * ends both.
   */
  async pipe({ stream, cols, rows }: RunnerShell): Promise<object> {
    if (typeof stream !== "string" || !STREAM.test(stream)) return { error: "that is not a stream's name" };
    if (this.pipes.has(stream)) return {};
    const cwd = this.cwd();
    let pty: PodPty;
    try {
      pty = await this.spawnPty(podShell(), ["-l"], {
        cwd: existsSync(/*turbopackIgnore: true*/ cwd) ? cwd : "/",
        env: { ...this.env(), TERM: "xterm-256color" },
        cols: size(cols, 80),
        rows: size(rows, 24),
      });
    } catch (e) {
      return { error: `the shell would not start: ${e instanceof Error ? e.message : String(e)}` };
    }
    const url = new URL(shellPipePath(this.sessionId, stream), this.server);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    // Node's WebSocket takes headers beside its protocols (undici's own init).
    const hub = new WebSocket(url, { headers: { authorization: this.auth } } as unknown as string[]);
    hub.binaryType = "arraybuffer";
    const early: (Buffer | string)[] = [];
    let closed = false;
    let exited = false;
    const send = (d: Buffer | string) => {
      // A Buffer here sits on an ArrayBuffer, never a SharedArrayBuffer, which TypeScript 7's lib.dom has a WebSocket's send ask for (AFK-8638).
      if (hub.readyState === WebSocket.OPEN) hub.send(d as string | Uint8Array<ArrayBuffer>);
      else early.push(d);
    };
    const close = () => {
      if (closed) return;
      closed = true;
      this.pipes.delete(stream);
      try {
        pty.kill();
      } catch {
        // Exited already.
      }
      try {
        hub.close();
      } catch {
        // Closed already.
      }
    };
    this.pipes.set(stream, close);
    pty.onData((d) => send(Buffer.isBuffer(d) ? d : Buffer.from(d, "utf8")));
    pty.onExit(({ exitCode, signal }) => {
      exited = true;
      send(JSON.stringify({ type: "exit", code: exitCode, signal: signal ?? 0 }));
      // Let the exit reach the hub before the socket goes; a socket still
      // opening sends it from `onopen`.
      if (hub.readyState === WebSocket.OPEN) setTimeout(close, 100);
      else if (hub.readyState !== WebSocket.CONNECTING) close();
    });
    hub.onopen = () => {
      for (const d of early.splice(0)) hub.send(d as string | Uint8Array<ArrayBuffer>);
      if (closed) hub.close();
      else if (exited) setTimeout(close, 100);
    };
    hub.onmessage = (m: MessageEvent) => {
      if (typeof m.data === "string") {
        try {
          const message = JSON.parse(m.data);
          if (message?.type === "resize") pty.resize(size(message.cols, 80), size(message.rows, 24));
        } catch {
          // A text frame that is not our JSON is not a keystroke either.
        }
        return;
      }
      pty.write(Buffer.from(m.data as ArrayBuffer));
    };
    hub.onclose = close;
    hub.onerror = () => {
      this.log(`a person's shell lost its pipe to the hub`);
      close();
    };
    return {};
  }

  /** End every shell: the runner is going. */
  closeAll(): void {
    for (const close of [...this.pipes.values()]) close();
  }
}
