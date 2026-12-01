/**
 * A session's simulator sockets in its pod (AFK-965), offered by its
 * runner. On a Mac afk listens on a session's idb sockets itself
 * (`simulators.ts`); in a cell's pod nothing of afk's can, so the runner
 * listens at the very paths afk names them by, and pipes each connection as
 * a websocket to the hub's side port with the session's token, through its
 * cell agent's runner forwarder and the door's `/ws`. afk tunnels it on to
 * the lease's Mac as it would a connection to the same socket on its own
 * machine. Node's own modules only, and only erasable TypeScript: the
 * runner imports it with node's type stripping.
 */
import { mkdirSync, rmSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { simPipePath } from "./runner-protocol.ts";

export class PodSockets {
  /** What is offered now, by path. */
  private readonly offered = new Map<string, net.Server>();

  /** The hub as this pod reaches it: its cell agent's runner forwarder. */
  private readonly server: URL;
  private readonly sessionId: string;
  /** `Bearer <the session's token>`. */
  private readonly auth: string;
  private readonly log: (...args: unknown[]) => void;

  // No parameter properties: the runner loads this with node's type stripping.
  constructor(server: URL, sessionId: string, auth: string, log: (...args: unknown[]) => void = () => {}) {
    this.server = server;
    this.sessionId = sessionId;
    this.auth = auth;
    this.log = log;
  }

  /** The paths offered now. */
  paths(): string[] {
    return [...this.offered.keys()];
  }

  /** Offer exactly these: listen on each new one, and close each no longer named. */
  async offer(sockets: string[]): Promise<void> {
    const wanted = new Set(sockets.filter((p) => path.isAbsolute(p) && p.endsWith(".sock")));
    for (const [p, listener] of this.offered) {
      if (wanted.has(p)) continue;
      this.offered.delete(p);
      listener.close();
      rmSync(p, { force: true });
    }
    for (const p of wanted) {
      if (this.offered.has(p)) continue;
      mkdirSync(path.dirname(p), { recursive: true });
      rmSync(p, { force: true });
      const listener = net.createServer((client) => this.pipe(p, client));
      // One that can't be opened (a path past a Unix socket's 104 bytes) is
      // left out, said once, and the rest are offered.
      const opened = await new Promise<boolean>((resolve) => {
        listener.once("error", (e) => {
          this.log(`could not offer ${p}:`, e);
          resolve(false);
        });
        listener.listen(p, () => resolve(true));
      });
      if (!opened) continue;
      listener.on("error", (e) => this.log(`its socket ${p}:`, e));
      this.offered.set(p, listener);
    }
  }

  /** One connection: a websocket to the hub's side port, bytes both ways until either side closes. */
  private pipe(socket: string, client: net.Socket): void {
    const url = new URL(simPipePath(this.sessionId, socket), this.server);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    // Node's WebSocket takes headers beside its protocols (undici's own init).
    const ws = new WebSocket(url, { headers: { authorization: this.auth } } as unknown as string[]);
    ws.binaryType = "arraybuffer";
    // What the client says before the hub's side is up is held, not lost.
    const early: Buffer[] = [];
    client.on("data", (d: Buffer) => {
      // A Buffer here sits on an ArrayBuffer, never a SharedArrayBuffer, which TypeScript 7's lib.dom has a WebSocket's send ask for (AFK-8638).
      if (ws.readyState === WebSocket.OPEN) ws.send(d as Uint8Array<ArrayBuffer>);
      else early.push(d);
    });
    const end = () => {
      client.destroy();
      try {
        ws.close();
      } catch {
        // Closed already.
      }
    };
    ws.onopen = () => {
      for (const d of early.splice(0)) ws.send(d as Uint8Array<ArrayBuffer>);
    };
    ws.onmessage = (m: MessageEvent) => {
      client.write(Buffer.from(m.data as ArrayBuffer));
    };
    ws.onclose = end;
    ws.onerror = end;
    client.on("close", end);
    client.on("error", end);
  }
}
