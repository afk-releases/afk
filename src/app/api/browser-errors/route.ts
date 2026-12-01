import { NextResponse } from "next/server";
import { isAutomated } from "@/lib/automated";
import { readCappedText } from "@/lib/capped-body";
import {
  BROWSER_ERROR_BODY_MAX,
  BROWSER_ERROR_KINDS,
  BROWSER_ERROR_MESSAGE_MAX,
  BROWSER_ERROR_NAME_MAX,
  BROWSER_ERROR_ROUTE_MAX,
  BROWSER_ERROR_STACK_MAX,
  BROWSER_ERROR_TOKEN,
  type BrowserErrorKind,
} from "@/lib/browser-errors";
import { recordBrowserError } from "@/lib/store/bound/browser-errors";
import { redactText } from "@/lib/redaction";
import { currentRules } from "@/lib/redaction-rules";
import { routePattern } from "@/lib/usage";

export const dynamic = "force-dynamic";

/**
 * An error thrown in a person's browser (AFK-2872): `BrowserErrorRecorder`
 * sends one per fault per page load, at most five a load, and afk's error
 * pages send what they caught through it. Modelled on `/api/usage`.
 *
 * - **Bounded before it is parsed.** The body is read up to 16 KB and
 *   refused with 413 past that, never buffered whole first (`capped-body.ts`).
 * - **Each field validated,** the message cut at 1,000 characters and the
 *   stack at 8,000, and the route written again as `routePattern` writes it,
 *   so no id reaches a row whatever the caller sent.
 * - **Redacted before anything is stored,** message and stack alike, with
 *   the current rules.
 * - **Nothing of the person.** No user, agent or address is kept: only
 *   whether the browser was automated (`isAutomated`), so a Do can read
 *   what its own Playwright hit and the Q5 reading can leave it out.
 */

const bad = (error: string) => NextResponse.json({ error }, { status: 400 });

const isToken = (v: unknown): v is string => typeof v === "string" && BROWSER_ERROR_TOKEN.test(v);

export async function POST(req: Request) {
  const read = await readCappedText(req, BROWSER_ERROR_BODY_MAX);
  if ("tooLarge" in read) {
    return NextResponse.json({ error: `a report is at most ${BROWSER_ERROR_BODY_MAX} bytes` }, { status: 413 });
  }
  let body: unknown;
  try {
    body = JSON.parse(read.text);
  } catch {
    return bad("a JSON body is required");
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) return bad("a JSON body is required");
  const { kind, name, message, stack, digest, route, build, serverBuild, viewport, hidden } = body as Record<string, unknown>;

  if (!BROWSER_ERROR_KINDS.includes(kind as BrowserErrorKind)) {
    return bad(`kind is one of ${BROWSER_ERROR_KINDS.join(", ")}`);
  }
  if (name !== undefined && typeof name !== "string") return bad("name is a string");
  if (typeof message !== "string") return bad("message is a string");
  if (stack !== undefined && typeof stack !== "string") return bad("stack is a string");
  if (digest != null && !isToken(digest)) return bad("digest is a short token");
  if (typeof route !== "string" || !route.startsWith("/") || route.length > BROWSER_ERROR_ROUTE_MAX) {
    return bad(`route is a path of at most ${BROWSER_ERROR_ROUTE_MAX} characters`);
  }
  if (!isToken(build)) return bad("build is a short token");
  if (serverBuild != null && !isToken(serverBuild)) return bad("serverBuild is a short token");
  if (viewport !== "phone" && viewport !== "desktop") return bad("viewport is phone or desktop");
  if (typeof hidden !== "boolean") return bad("hidden is true or false");

  const rules = await currentRules();
  const red = (s: string, max: number) => redactText(s.slice(0, max), rules).text.slice(0, max);
  const q = route.indexOf("?");
  await recordBrowserError({
    kind: kind as BrowserErrorKind,
    name: red((name as string | undefined)?.trim() || "Error", BROWSER_ERROR_NAME_MAX),
    message: red(message, BROWSER_ERROR_MESSAGE_MAX),
    stack: red((stack as string | undefined) ?? "", BROWSER_ERROR_STACK_MAX),
    digest: (digest as string | null | undefined) ?? null,
    route: routePattern(q < 0 ? route : route.slice(0, q), q < 0 ? "" : route.slice(q + 1)).slice(0, BROWSER_ERROR_ROUTE_MAX),
    build,
    serverBuild: (serverBuild as string | null | undefined) ?? null,
    viewport,
    hidden,
    automated: isAutomated(req.headers.get("user-agent")),
  });
  return new NextResponse(null, { status: 204 });
}
