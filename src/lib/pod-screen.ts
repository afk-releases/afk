/**
 * A session's browser in its pod (AFK-963), shown by its runner. On a Mac
 * afk reaches a session's Chrome on its own loopback (`screens.ts`); in a
 * cell's pod nothing of afk's can, so the runner does two things for it:
 * it lists the pages its Chrome has on {@link POD_CDP_PORT}, which it reports
 * in its hello, and while someone watches a page it joins that page's CDP
 * websocket to one it dials to the hub's side port with the session's token,
 * through its cell agent's runner forwarder and the door's `/ws`, the way
 * `pod-sockets.ts` pipes a simulator socket. afk's screen code then speaks
 * CDP over it as it would to a Chrome of its own. Node's own modules only,
 * and only erasable TypeScript: the runner imports it with node's type
 * stripping.
 */
import { cdpPipePath, POD_CDP_PORT, type PodPage, type RunnerScreen } from "./runner-protocol.ts";

/** How long the runner waits on its Chrome's `/json/list` before saying there is no browser. */
const LIST_TIMEOUT_MS = 1_000;
/** How long a page's websocket may take to open. */
const OPEN_TIMEOUT_MS = 10_000;

/** A CDP target id, as `screens.ts` holds them: anything else never reaches a URL. */
const TARGET = /^[A-F0-9]{16,64}$/i;
/** A stream's name, as afk mints them. */
const STREAM = /^[A-Za-z0-9_-]{8,64}$/;

/** The pages the pod's Chrome lists, or null while nothing answers on its port (a session that has not used its browser). */
export async function podPages(port = POD_CDP_PORT): Promise<PodPage[] | null> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(LIST_TIMEOUT_MS) });
    if (!res.ok) return null;
    const targets = (await res.json()) as Array<{ id?: unknown; type?: unknown; url?: unknown; title?: unknown }>;
    if (!Array.isArray(targets)) return null;
    return targets
      .filter((t) => typeof t.id === "string" && TARGET.test(t.id))
      .map((t) => ({ id: String(t.id), type: String(t.type ?? ""), url: String(t.url ?? ""), title: String(t.title ?? "") }));
  } catch {
    return null;
  }
}

export class PodScreen {
  /** Open pipes, by stream, so the runner's end closes them. */
  private readonly pipes = new Map<string, () => void>();

  /** The hub as this pod reaches it: its cell agent's runner forwarder. */
  private readonly server: URL;
  private readonly sessionId: string;
  /** `Bearer <the session's token>`. */
  private readonly auth: string;
  private readonly port: number;
  private readonly log: (...args: unknown[]) => void;

  // No parameter properties: the runner loads this with node's type stripping.
  constructor(server: URL, sessionId: string, auth: string, log: (...args: unknown[]) => void = () => {}, port = POD_CDP_PORT) {
    this.server = server;
    this.sessionId = sessionId;
    this.auth = auth;
    this.log = log;
    this.port = port;
  }

  /** How many pipes are open now. */
  open(): number {
    return this.pipes.size;
  }

  /**
   * Join one page's CDP to the hub: the page's websocket first, so a page
   * that is gone is said in the answer, then the hub's, with whatever the
   * page said meanwhile held for it. Either side closing closes both.
   */
  async pipe({ stream, target }: RunnerScreen): Promise<object> {
    if (typeof stream !== "string" || !STREAM.test(stream)) return { error: "that is not a stream's name" };
    if (typeof target !== "string" || !TARGET.test(target)) return { error: "that is not a page's id" };
    if (this.pipes.has(stream)) return {};
    const page = new WebSocket(`ws://127.0.0.1:${this.port}/devtools/page/${target}`);
    const opened = await new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(false), OPEN_TIMEOUT_MS);
      page.onopen = () => {
        clearTimeout(timer);
        resolve(true);
      };
      page.onerror = () => {
        clearTimeout(timer);
        resolve(false);
      };
    });
    if (!opened) {
      try {
        page.close();
      } catch {
        // Never opened.
      }
      return { error: "the page's websocket did not open" };
    }
    const url = new URL(cdpPipePath(this.sessionId, stream), this.server);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    // Node's WebSocket takes headers beside its protocols (undici's own init).
    const hub = new WebSocket(url, { headers: { authorization: this.auth } } as unknown as string[]);
    const early: string[] = [];
    let closed = false;
    const close = () => {
      if (closed) return;
      closed = true;
      this.pipes.delete(stream);
      for (const ws of [page, hub]) {
        try {
          ws.close();
        } catch {
          // Closed already.
        }
      }
    };
    this.pipes.set(stream, close);
    page.onmessage = (m: MessageEvent) => {
      const text = String(m.data);
      if (hub.readyState === WebSocket.OPEN) hub.send(text);
      else early.push(text);
    };
    hub.onopen = () => {
      for (const text of early.splice(0)) hub.send(text);
    };
    hub.onmessage = (m: MessageEvent) => {
      if (page.readyState === WebSocket.OPEN) page.send(typeof m.data === "string" ? m.data : Buffer.from(m.data as ArrayBuffer).toString("utf8"));
    };
    page.onclose = close;
    page.onerror = close;
    hub.onclose = close;
    hub.onerror = (e) => {
      this.log(`the pipe ${stream} of its screen:`, (e as ErrorEvent).message ?? e);
      close();
    };
    return {};
  }

  /** Close every pipe: the runner is going. */
  closeAll(): void {
    for (const close of [...this.pipes.values()]) close();
  }
}
