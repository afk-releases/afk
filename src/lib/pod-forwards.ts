/**
 * A Mac's connections to a session's own ports in its pod (AFK-1157), made
 * by its runner. On a Mac afk connects a lease's or a test job's `reach` to
 * its own loopback, where the session runs (`mac-service/forwards.ts`); in a
 * cell's pod nothing of afk's can, so for each connection the hub asks the
 * runner over its inbox, and the runner connects to `127.0.0.1:<port>` in its
 * pod and joins it to a websocket it dials to the hub's side port with the
 * session's token, through its cell agent's runner forwarder and the door's
 * `/ws`, the way `pod-sockets.ts` pipes a simulator socket. The host is
 * always the pod's loopback: the hub names only the port, and only one the
 * session named. Node's own modules only, and only erasable TypeScript: the
 * runner imports it with node's type stripping.
 */
import net from "node:net";
import { forwardPipePath, type RunnerForward } from "./runner-protocol.ts";

/** How long the port's socket may take to open. */
const CONNECT_TIMEOUT_MS = 5_000;

/** A stream's name, as afk mints them. */
const STREAM = /^[A-Za-z0-9_-]{8,64}$/;

export class PodForwards {
  /** Open pipes, by stream, so a stream is piped once. */
  private readonly pipes = new Map<string, () => void>();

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

  /** How many pipes are open now. */
  open(): number {
    return this.pipes.size;
  }

  /**
   * Join one connection to a port in the pod to the hub: the port's socket
   * first, so a port nothing listens on is said in the answer, then the
   * hub's, with whatever the port said meanwhile held for it. Either side
   * closing closes both.
   */
  async pipe({ stream, port }: RunnerForward): Promise<object> {
    if (typeof stream !== "string" || !STREAM.test(stream)) return { error: "that is not a stream's name" };
    if (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535) return { error: "that is not a port" };
    if (this.pipes.has(stream)) return {};
    const local = net.connect({ host: "127.0.0.1", port });
    const opened = await new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(false), CONNECT_TIMEOUT_MS);
      local.once("connect", () => {
        clearTimeout(timer);
        resolve(true);
      });
      local.once("error", () => {
        clearTimeout(timer);
        resolve(false);
      });
    });
    if (!opened) {
      local.destroy();
      return { error: `nothing answers on port ${port} in the pod` };
    }
    const url = new URL(forwardPipePath(this.sessionId, stream), this.server);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    // Node's WebSocket takes headers beside its protocols (undici's own init).
    const hub = new WebSocket(url, { headers: { authorization: this.auth } } as unknown as string[]);
    hub.binaryType = "arraybuffer";
    const early: Buffer[] = [];
    let closed = false;
    const close = () => {
      if (closed) return;
      closed = true;
      this.pipes.delete(stream);
      local.destroy();
      try {
        hub.close();
      } catch {
        // Closed already.
      }
    };
    this.pipes.set(stream, close);
    local.on("data", (d: Buffer) => {
      // A Buffer here sits on an ArrayBuffer, never a SharedArrayBuffer, which TypeScript 7's lib.dom has a WebSocket's send ask for (AFK-8638).
      if (hub.readyState === WebSocket.OPEN) hub.send(d as Uint8Array<ArrayBuffer>);
      else early.push(d);
    });
    hub.onopen = () => {
      for (const d of early.splice(0)) hub.send(d as Uint8Array<ArrayBuffer>);
    };
    hub.onmessage = (m: MessageEvent) => {
      local.write(Buffer.from(m.data as ArrayBuffer));
    };
    hub.onclose = close;
    hub.onerror = () => {
      this.log(`a Mac's connection to port ${port} lost its pipe to the hub`);
      close();
    };
    local.on("close", close);
    local.on("error", close);
    return {};
  }
}
