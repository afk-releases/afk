import { NextResponse } from "next/server";

/**
 * A request's body read under a cap (Security standard, The fence › Routes,
 * AFK-4081, AFK-4077): a route reached by no credential, or only by a
 * runner's, a cell's or a Mac's token, refuses a body over its cap before
 * buffering it whole or parsing it. A declared `content-length` past the cap
 * is refused unread; otherwise the stream is counted as it arrives and
 * abandoned once past the cap.
 *
 * Next copies every body through the sign-in gate (`proxy.ts`) before a
 * route runs, up to `experimental.proxyClientMaxBodySize` in next.config.ts,
 * so that setting is the one cap no route can raise: {@link PROXY_BODY_MAX}.
 * On a hub, the door caps the join routes and the machines' small routes in
 * Envoy first (deploy/hub/chart/templates/door.yaml, `requestBuffer`), and
 * the board's server holds every machine route to its own cap before Next
 * copies a byte (`body-caps.ts`, AFK-8119), the streamed ones among them,
 * and one route a person calls: an ask's tick, which carries what a command
 * printed ({@link ASK_TICK_BODY_MAX}, AFK-10868).
 */

/** next.config.ts's `proxyClientMaxBodySize` ("300mb"): no body past it reaches a route whole. */
export const PROXY_BODY_MAX = 300 * 1024 ** 2;

/** A cell's or a Mac's join: a token or code, a certificate request and a name. */
export const JOIN_BODY_MAX = 64 * 1024;

/**
 * A person's tick of an ask's step, with its answers (AFK-10868): what a
 * command printed among them, so the body is that output's cap, the
 * Security lead's term (a). `body-caps.ts` holds the route to it before
 * Next copies the body, the route reads under it, and the pane counts
 * against it before it sends. Written in `domain/ask-ticks.ts`, which the
 * pane can import where this module, bringing `next/server`, can't.
 */
export { ASK_TICK_BODY_MAX } from "./domain/ask-ticks";

/** Any other machine route that takes JSON: a cell's or a Mac's agent, a runner's hello, call, inbox, memory or usage. */
export const MACHINE_BODY_MAX = 16 * 1024 ** 2;

/** A runner's events, up to 200 a batch (`runner-channel.ts`), each a CLI event that may carry an image. */
export const RUNNER_EVENTS_MAX = 64 * 1024 ** 2;

/** A runner's MCP message, which may carry an upload of `UPLOAD_MAX_BYTES` (64 MiB) as base64. */
export const RUNNER_MCP_MAX = 96 * 1024 ** 2;

/** What a session's script sends on to Appium on a Mac, a file it pushes as base64 among it. */
export const APPIUM_BODY_MAX = 64 * 1024 ** 2;

/** The body as bytes, or `tooLarge` where it runs past `cap` bytes. */
export async function readCappedBytes(req: Request, cap: number): Promise<{ bytes: Uint8Array } | { tooLarge: true }> {
  const declared = Number(req.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > cap) return { tooLarge: true };
  if (!req.body) return { bytes: new Uint8Array(0) };
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > cap) {
      await reader.cancel().catch(() => {});
      return { tooLarge: true };
    }
    chunks.push(value);
  }
  const all = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) (all.set(c, at), (at += c.byteLength));
  return { bytes: all };
}

/** The body as text, or `tooLarge` where it runs past `cap` bytes. */
export async function readCappedText(req: Request, cap: number): Promise<{ text: string } | { tooLarge: true }> {
  const read = await readCappedBytes(req, cap);
  return "tooLarge" in read ? read : { text: new TextDecoder().decode(read.bytes) };
}

/** The body parsed as JSON under a cap: null where it isn't JSON, `tooLarge` past the cap. */
export async function readCappedJson(req: Request, cap: number): Promise<{ json: unknown } | { tooLarge: true }> {
  const read = await readCappedText(req, cap);
  if ("tooLarge" in read) return read;
  try {
    return { json: JSON.parse(read.text) as unknown };
  } catch {
    return { json: null };
  }
}

/** The 413 a route answers a body past its cap with. */
export function bodyTooLarge(cap: number): NextResponse {
  return NextResponse.json({ error: `a body here is at most ${cap} bytes` }, { status: 413 });
}

/** The body parsed as JSON under a cap (null where it isn't JSON), or the 413 to answer with. */
export async function jsonOrRefusal(req: Request, cap: number): Promise<{ json: unknown } | NextResponse> {
  const read = await readCappedJson(req, cap);
  return "tooLarge" in read ? bodyTooLarge(cap) : read;
}
