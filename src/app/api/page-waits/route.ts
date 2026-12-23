import { NextResponse } from "next/server";
import { isAutomated } from "@/lib/automated";
import { readCappedText } from "@/lib/capped-body";
import { PAGE_WAIT_BODY_MAX, parsePageWaitReport } from "@/lib/domain/page-waits";
import { pageWaitFigures, recordPageWaits } from "@/lib/store/bound/page-waits";
import { readRoute } from "@/lib/read-memo";

export const dynamic = "force-dynamic";

/**
 * How long a session's page keeps people waiting in their own browsers
 * (AFK-14906). `POST` is the browser's write — `usePageWaits` sends an
 * opening's time and its keys' times, at most one report every 10 s — and
 * `GET` answers each measure's p50, p95 and count by UTC day, engine and band
 * over `?from=&to=` (ISO instants): `to` unbounded where it is left out, and
 * `from` 7 days before `to`, or before now, where it is (AFK-14930). No screen
 * reads it; a session reads the `page_waits` table with `query_history`.
 *
 * - **Bounded before it is parsed**, as `/api/browser-errors` is: the body is
 *   read up to 16 KB and refused with 413 past that.
 * - **Each field validated** (`parsePageWaitReport`), and the time stamped
 *   here, never taken from the browser.
 * - **Nothing of the person.** A report from software (`isAutomated`,
 *   AFK-2470) is answered as any other and kept nowhere, as `/api/usage`
 *   keeps none.
 */
/** The window's bound `name` names, or the name where it isn't an instant. */
function bound(url: URL, name: "from" | "to"): string | undefined | { bad: string } {
  const v = url.searchParams.get(name) ?? undefined;
  return v === undefined || !Number.isNaN(Date.parse(v)) ? v : { bad: name };
}

/**
 * The window `GET` reads where `from` is left out: the week 'The page-wait
 * reading' document's query takes, so the table is never read whole
 * (AFK-14930).
 */
const PAGE_WAITS_DEFAULT_WINDOW_MS = 7 * 24 * 3600_000;

export const GET = readRoute(async (req: Request) => {
  const url = new URL(req.url);
  const [from, to] = [bound(url, "from"), bound(url, "to")];
  for (const b of [from, to]) {
    if (typeof b === "object") return NextResponse.json({ error: `${b.bad} is an ISO instant` }, { status: 400 });
  }
  const end = to === undefined ? Date.now() : Date.parse(to as string);
  const start = (from as string | undefined) ?? new Date(end - PAGE_WAITS_DEFAULT_WINDOW_MS).toISOString();
  return NextResponse.json({ waits: await pageWaitFigures({ from: start, to: to as string | undefined }) });
});

/** The body as JSON, or null where it isn't, which the report's parse refuses. */
function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

export async function POST(req: Request) {
  const read = await readCappedText(req, PAGE_WAIT_BODY_MAX);
  if ("tooLarge" in read) {
    return NextResponse.json({ error: `a report is at most ${PAGE_WAIT_BODY_MAX} bytes` }, { status: 413 });
  }
  const parsed = parsePageWaitReport(parseJson(read.text));
  if ("error" in parsed) return NextResponse.json({ error: parsed.error }, { status: 400 });
  if (isAutomated(req.headers.get("user-agent"))) return new NextResponse(null, { status: 204 });
  await recordPageWaits(parsed.report);
  return new NextResponse(null, { status: 204 });
}
