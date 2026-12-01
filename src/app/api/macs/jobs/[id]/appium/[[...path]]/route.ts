import { NextResponse } from "next/server";
import { APPIUM_BODY_MAX, bodyTooLarge, readCappedBytes } from "@/lib/capped-body";
import { APPIUM_HOLD_MS, proxyAppium } from "@/lib/mac-service/appium";
import { refused, sessionOfRequest } from "@/lib/mac-service/http";
import { appiumSocketFor } from "@/lib/simulators";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string; path?: string[] }> };

/**
 * A lease's Appium endpoint (AFK-695): every WebDriver call under
 * `/api/macs/jobs/<lease>/appium`, with the session's runner token as the
 * bearer, passed to the Appium the lease's Mac runs for it. Answered by
 * `APPIUM_HOLD_MS` from the request's arrival (AFK-8181), with Appium's own
 * answer or afk's WebDriver error.
 */
async function handle(req: Request, { params }: Params): Promise<Response> {
  const by = Date.now() + APPIUM_HOLD_MS;
  const sessionId = await sessionOfRequest(req);
  if (!sessionId) return refused(401, "send the session's runner token as the bearer");
  const { id, path = [] } = await params;
  let socket: string;
  try {
    socket = await appiumSocketFor(sessionId, id);
  } catch (e) {
    return refused(404, (e as Error).message);
  }
  const url = new URL(req.url);
  let body: Buffer | null = null;
  if (req.method !== "GET" && req.method !== "HEAD") {
    const read = await readCappedBytes(req, APPIUM_BODY_MAX);
    if ("tooLarge" in read) return bodyTooLarge(APPIUM_BODY_MAX);
    body = Buffer.from(read.bytes);
  }
  try {
    const res = await proxyAppium(socket, {
      method: req.method,
      path: `/${path.map(encodeURIComponent).join("/")}${url.search}`,
      headers: req.headers,
      body,
    }, by - Date.now());
    return new Response(new Uint8Array(res.body), { status: res.status, headers: res.headers });
  } catch (e) {
    return NextResponse.json({ value: { error: "unknown error", message: `afk could not reach the lease's Appium: ${(e as Error).message}` } }, { status: 502 });
  }
}

export const GET = handle;
export const POST = handle;
export const DELETE = handle;
