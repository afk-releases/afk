/**
 * One end of an Agent Client Protocol connection (AFK-6741): JSON-RPC 2.0,
 * one message a line, over a child's stdio. The runner holds the client end
 * to kiro-cli (`kiro-engine.ts`); afk's scripted ACP agent holds the agent
 * end (`runner/scripted-acp.mts`). The same class serves both: what differs
 * is who answers which requests.
 *
 * Only erasable TypeScript here: the runner loads it under node's type
 * stripping, with no build step.
 */

export type Json = Record<string, unknown>;

/** A request the other end sent us, answered with its result, or an error thrown. */
export type RequestHandler = (method: string, params: Json) => Promise<unknown>;
/** A notification the other end sent us. */
export type NotifyHandler = (method: string, params: Json) => void;

/** An error the other end answered a request with. */
export class AcpError extends Error {
  readonly code: number;
  constructor(code: number, message: string) {
    super(message);
    this.code = code;
  }
}

export class AcpConnection {
  private next = 1;
  private readonly waiting = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  private closed: Error | null = null;
  private readonly write: (line: string) => void;
  private readonly onRequest: RequestHandler;
  private readonly onNotify: NotifyHandler;

  constructor(write: (line: string) => void, onRequest: RequestHandler, onNotify: NotifyHandler) {
    this.write = write;
    this.onRequest = onRequest;
    this.onNotify = onNotify;
  }

  /** Ask the other end, and wait for its answer. Rejected once the connection ends. */
  request<T = Json>(method: string, params: Json): Promise<T> {
    if (this.closed) return Promise.reject(this.closed);
    const id = this.next++;
    return new Promise<T>((resolve, reject) => {
      this.waiting.set(id, { resolve: resolve as (v: unknown) => void, reject });
      this.send({ id, method, params });
    });
  }

  /** Tell the other end, expecting no answer. */
  notify(method: string, params: Json): void {
    if (!this.closed) this.send({ method, params });
  }

  /** One line the other end wrote. A line that is not a JSON-RPC message is passed over. */
  feed(line: string): void {
    if (!line.trim()) return;
    let msg: Json;
    try {
      msg = JSON.parse(line) as Json;
    } catch {
      return;
    }
    if (!msg || typeof msg !== "object") return;
    const method = typeof msg.method === "string" ? msg.method : null;
    const params = (msg.params && typeof msg.params === "object" ? msg.params : {}) as Json;
    if (method === null) {
      const w = typeof msg.id === "number" ? this.waiting.get(msg.id) : undefined;
      if (!w) return;
      this.waiting.delete(msg.id as number);
      const error = msg.error as { code?: number; message?: string } | undefined;
      if (error) w.reject(new AcpError(error.code ?? -32603, error.message ?? "the agent refused the request"));
      else w.resolve(msg.result);
      return;
    }
    if (!("id" in msg)) {
      this.onNotify(method, params);
      return;
    }
    const id = msg.id;
    void this.onRequest(method, params).then(
      (result) => this.answer({ id, result: result ?? {} }),
      (e: unknown) =>
        this.answer({ id, error: { code: e instanceof AcpError ? e.code : -32603, message: e instanceof Error ? e.message : String(e) } }),
    );
  }

  /** The other end went away: every request still waiting is rejected with why. */
  end(why: Error): void {
    if (this.closed) return;
    this.closed = why;
    for (const w of this.waiting.values()) w.reject(why);
    this.waiting.clear();
  }

  get ended(): boolean {
    return this.closed !== null;
  }

  private answer(msg: Json): void {
    if (!this.closed) this.send(msg);
  }

  private send(msg: Json): void {
    this.write(`${JSON.stringify({ jsonrpc: "2.0", ...msg })}\n`);
  }
}
