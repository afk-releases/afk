import { request } from "node:https";

/**
 * A fetch that trusts one CA alone, for a hub's own services behind its
 * internal CA (AFK-1063): Node's own fetch takes no CA without undici. Used
 * by the gateway's writer (`gateway/writer.ts`) and, on a hub that is the
 * real board, afk's own way into OpenBao (`openbao.ts`, AFK-2005).
 */

/**
 * A reply as a Response. A status that carries no body (OpenBao's 204 to
 * `revoke-self`) takes none: the Response constructor throws on one that
 * does, and thrown in a stream's `end` it took the whole server down (AFK-1427).
 */
export function responseOf(status: number, body: Buffer): Response {
  return new Response([101, 204, 205, 304].includes(status) ? null : new Uint8Array(body), { status });
}

/** A fetch that trusts only this CA, and honours the caller's abort signal. */
export function caFetch(ca: string): typeof fetch {
  return (input, init) =>
    new Promise<Response>((resolve, reject) => {
      const req = request(
        String(input),
        { method: init?.method ?? "GET", headers: init?.headers as Record<string, string> | undefined, ca, rejectUnauthorized: true },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (c: Buffer) => chunks.push(c));
          res.on("end", () => {
            try {
              resolve(responseOf(res.statusCode ?? 500, Buffer.concat(chunks)));
            } catch (e) {
              reject(e);
            }
          });
          res.on("error", reject);
        },
      );
      req.on("error", reject);
      const signal = init?.signal;
      if (signal) {
        if (signal.aborted) req.destroy(signal.reason as Error);
        else signal.addEventListener("abort", () => req.destroy(signal.reason as Error), { once: true });
      }
      if (init?.body != null) req.write(init.body as string);
      req.end();
    });
}
