import { NextResponse } from "next/server";
import { isMetricsUnread } from "@/lib/domain/chrome-status";
import { METRICS_COLD_WAIT_MS, metricsLook } from "@/lib/metrics-kept";
import { readMetrics } from "@/lib/metrics-read";
import { readRoute } from "@/lib/read-memo";
import { FAILED_HEADER } from "@/lib/route-timings";
import { readScope, unmatchedScope } from "@/lib/scope-server";

export const dynamic = "force-dynamic";

/**
 * The Metrics screen's one read (AFK-500): a calendar week, Monday to Monday
 * in local time, and the five before it. `?week=` names it by its Monday (any
 * day in it will do), and absent it is the week now running. `?product=`
 * scopes every figure to one product, and `?client=` to a client's live
 * products together (AFK-830), with its own client-wide sessions in Unit
 * cost's overhead (AFK-914). The stepper's previous and next are
 * links the payload itself supplies, as Spend's are.
 *
 * *Without you* seeks `session_events` by type and time window (AFK-505), a few
 * thousand rows for six weeks; *Flow* reads `todos` and `sessions`
 * (AFK-501), and *Unit cost* `todos` and one rollup of the spend ledger
 * (AFK-502). *Verify* reads `verifications` and one more rollup, by todo
 * and job (AFK-1748). *Speed* reads `line-speed.ts`'s landing, check, Start
 * to close, parts and installs reads (AFK-2373), and keeps each finished
 * week's and day's figures whole (`metrics-speed.ts`), since a median can't
 * be merged.
 *
 * What falls before today's midnight is kept (AFK-1989, AFK-8511,
 * `metrics-kept.ts`): each range read's finished part is read behind the
 * visit, and only today is read on every visit, of the session events and
 * the check runs only the hour now running (AFK-12250). The todos a wait
 * is on, as they stand now, are one read. The fill reads every scope behind
 * each start and each day's turn (`metrics-fill.ts`, AFK-3862). A look waits
 * on a part still being read for `METRICS_COLD_WAIT_MS` at most, then
 * answers that the finished weeks are still being read, and the page asks
 * again (rule 2.33). A part whose read failed, with nothing good kept,
 * answers `{ unread: true, retryAt }`, and the page says so and when afk
 * reads it again, asking again then (AFK-8041). That answer carries
 * `FAILED_HEADER`, so route timings count it toward Q5 as they would a
 * 5xx, and the failure stays seen. Each section, and each read a look
 * makes itself, is a part of the look (`timePart`), so a slow look's line
 * names what held it (AFK-12250).
 */
export const GET = readRoute(async (req: Request) => {
  const params = new URL(req.url).searchParams;
  const read = await readScope(params);
  if ("unmatched" in read) return unmatchedScope(read);
  const answer = await metricsLook(METRICS_COLD_WAIT_MS, () => readMetrics({ week: params.get("week"), scope: read.scope }));
  return NextResponse.json(answer, isMetricsUnread(answer) ? { headers: { [FAILED_HEADER]: "unread" } } : undefined);
});
