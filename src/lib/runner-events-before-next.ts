import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { boardCsp, boardHeaders, newNonce } from "./board-headers";
import { log } from "./log";
import { beforeNext, PROXY_SAYS } from "./runner-events-gate";
import { threadPart } from "./thread-share";

/**
 * Runners' outbox posts, answered by the board's server before Next
 * (AFK-13190): Next's own handling of a request was about 85% of a post's
 * thread (AFK-11118). `body-caps.ts` hands each request on through here
 * once its cap holds, inside `route-timings.ts`'s timing, so a post
 * answered here is held to its cap, timed, counted and charged to its
 * route as before.
 *
 * Which posts are taken is `runner-events-gate.ts`'s, and anything it
 * doesn't take goes on to Next as before, as does anything that throws
 * before the post's body is read. Once it is being read, a throw answers
 * 500 and never goes on, since Next would find the body spent. What is
 * answered is the route's own answer (`answerEvents`), with the headers the
 * proxy puts on every response.
 */
export function answerBeforeNext(req: IncomingMessage, res: ServerResponse, next: () => boolean): boolean {
  if (req.method !== "POST" || !req.url?.startsWith("/api/runner/")) return next();
  void taken(req).then((id) => (id ? answer(req, res, id) : void next()));
  return true;
}

const g = globalThis as unknown as { __afkEventsBeforeNext?: boolean };

/** The session the gate takes the post for, or null where it goes on to Next. */
async function taken(req: IncomingMessage): Promise<string | null> {
  try {
    return await threadPart("gate", () => beforeNext(req.method, req.url, req.headers));
  } catch (e) {
    log.warn("runner-events", `a post to ${req.url} goes on to Next: its gate threw: ${(e as Error).message}`);
    return null;
  }
}

/** The post as the route reads it: its body streamed, without the headers only the proxy says. */
function requestOf(req: IncomingMessage): Request {
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    if (value === undefined || (PROXY_SAYS as readonly string[]).includes(name)) continue;
    for (const one of Array.isArray(value) ? value : [value]) headers.append(name, one);
  }
  const body = Readable.toWeb(req) as ReadableStream<Uint8Array>;
  return new Request(`http://board${req.url}`, { method: "POST", headers, body, duplex: "half" } as RequestInit);
}

/** The route's answer written to the post, with the headers the proxy puts on every response. */
async function written(res: ServerResponse, response: Response, path: string): Promise<void> {
  const out: Record<string, string> = {};
  response.headers.forEach((value, name) => void (out[name] = value));
  Object.assign(out, boardHeaders(path, boardCsp(newNonce())));
  res.writeHead(response.status, out);
  res.end(Buffer.from(await response.arrayBuffer()));
}

/** The route's answer to a post the gate took, as a request without the headers only the proxy says. */
async function answer(req: IncomingMessage, res: ServerResponse, id: string): Promise<void> {
  try {
    const { answerEvents } = await import("./runner-events");
    const response = await answerEvents(requestOf(req), id);
    // Once a process, so its log says the posts go this way (AFK-13190).
    if (!g.__afkEventsBeforeNext) {
      g.__afkEventsBeforeNext = true;
      log.info("runner-events", `runners' outbox posts are answered before Next, the first ${id}'s with ${response.status}`);
    }
    await threadPart("answer", () => written(res, response, req.url!));
  } catch (e) {
    log.error("runner-events", `a post to ${req.url} failed before Next`, e);
    // A body past its cap was answered 413 already (`holdToCap`).
    if (res.headersSent) return void (res.writableEnded || res.end());
    res.writeHead(500, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "the server could not take this batch" }));
  }
}
