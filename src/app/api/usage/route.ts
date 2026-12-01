import { NextResponse } from "next/server";
import { isAutomated } from "@/lib/automated";
import { recordUsage, usageCounts } from "@/lib/store/bound/usage";
import { readRoute } from "@/lib/read-memo";

export const dynamic = "force-dynamic";

/**
 * Which UI surfaces are used (AFK-660). `POST` is the browser's write —
 * `UsageRecorder` sends one per page view and per UI action — and `GET` is
 * the read TODO-73's Do queries: counts per kind, route, action and
 * viewport over `?from=&to=` (ISO instants, both optional), most used
 * first. No screen reads it.
 *
 * A write from software, a script or a session's browser (`isAutomated`,
 * AFK-2470), is answered as any other and kept nowhere: the table is what
 * people use, and a session's clicks are in its transcript already.
 */
export const GET = readRoute(async (req: Request) => {
  const url = new URL(req.url);
  const from = url.searchParams.get("from") ?? undefined;
  const to = url.searchParams.get("to") ?? undefined;
  return NextResponse.json({ usage: await usageCounts({ from, to }) });
});

export async function POST(req: Request) {
  const body = await req.json().catch(() => null);
  if (!body || typeof body !== "object") {
    return NextResponse.json({ error: "a JSON body is required" }, { status: 400 });
  }
  const { kind, route, action, viewport } = body as Record<string, unknown>;
  if (kind !== "view" && kind !== "action") {
    return NextResponse.json({ error: "kind is view or action" }, { status: 400 });
  }
  if (typeof route !== "string" || !route.startsWith("/")) {
    return NextResponse.json({ error: "route is a path" }, { status: 400 });
  }
  if (kind === "action" && (typeof action !== "string" || !action.trim())) {
    return NextResponse.json({ error: "an action needs its name" }, { status: 400 });
  }
  if (viewport !== "phone" && viewport !== "desktop") {
    return NextResponse.json({ error: "viewport is phone or desktop" }, { status: 400 });
  }
  if (isAutomated(req.headers.get("user-agent"))) return new NextResponse(null, { status: 204 });
  await recordUsage({ kind, route, action: kind === "action" ? (action as string) : null, viewport });
  return new NextResponse(null, { status: 204 });
}
