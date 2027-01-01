import { NextResponse } from "next/server";
import { getTodo } from "@/lib/store/bound/products";
import { getSession } from "@/lib/store/bound/sessions";
import { body, refused, sessionOfRequest } from "@/lib/mac-service/http";
import { jobReport, jobReports, liveJobsOfSession, submitBuild, waitAgainOverHttp, type BuildRequest } from "@/lib/mac-service/session-jobs";
import { ensureScreen } from "@/lib/screens";
import { requestLease } from "@/lib/simulators";
import { requestPrinter } from "@/lib/mac-service/printers";
import { requestTill } from "@/lib/mac-service/tills";

export const dynamic = "force-dynamic";

/** A name a script gave, or nothing where it gave none. */
const named = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);

/**
 * The Mac service's API for a session's scripts (AFK-646): queue a build or
 * a test, as `mac_build` and `mac_test` do, or a simulator lease (`kind:
 * "simulator"` with `deviceType` or `from`, `runtime` for an iOS other than
 * the Mac's default (`"iOS 27"`; AFK-15312), and `appium: true` for an Appium
 * endpoint bound to it; AFK-695), as an Appium run needs one, with
 * the session's own runner token as the bearer, the one its git config
 * already carries, or a printer (`kind: "printer"`, with `printer` where the
 * pool reaches more than one; AFK-644), printed on with `POST
 * /api/macs/jobs/<id>/print`, or a till (`kind: "till"`, with `till` where
 * more than one is paired; AFK-645), installed on with `…/install`, driven
 * with `POST …/till` (`{"op": "launch" | "terminate" | "apps", "bundleId"}`)
 * and seen with `GET …/screenshot`. A build signs for a till with `signing`,
 * naming the working credential that holds the product's development
 * signing. Answers at once with the job; `GET /api/macs/jobs/<id>?wait=1`
 * waits on it, and `DELETE` gives it up or back. A lease is the session's
 * like one from `open_simulator`: in its screens, behind its relay.
 */
export async function POST(req: Request) {
  const sessionId = await sessionOfRequest(req);
  if (!sessionId) return refused(401, "a job is a session's: send the session's runner token as the bearer");
  const session = await getSession(sessionId);
  const productId =
    session?.altitude === "todo" ? (await getTodo(session.attachId))?.productId : session?.altitude === "product" ? session.attachId : null;
  if (!productId) return refused(403, "this session has no product to build for");
  const b = await body(req);
  if (b instanceof NextResponse) return b;
  const kind =
    b.kind === "test" || b.kind === "simulator" || b.kind === "printer" || b.kind === "till"
      ? b.kind
      : b.kind === "build" || b.kind === undefined
        ? "build"
        : null;
  if (!kind) return refused(400, "kind is build, test, simulator, printer or till");
  try {
    if (kind === "till") {
      const lease = await requestTill(sessionId, named(b.till));
      return NextResponse.json(await jobReport(lease, 60, waitAgainOverHttp(lease.id)), { status: 202 });
    }
    if (kind === "printer") {
      const lease = await requestPrinter(sessionId, named(b.printer));
      return NextResponse.json(await jobReport(lease, 60, waitAgainOverHttp(lease.id)), { status: 202 });
    }
    if (kind === "simulator") {
      ensureScreen(sessionId);
      const lease = await requestLease(sessionId, {
        from: named(b.from),
        deviceType: named(b.deviceType),
        runtime: named(b.runtime),
        appium: b.appium === true,
      });
      return NextResponse.json(await jobReport(lease, 60, waitAgainOverHttp(lease.id)), { status: 202 });
    }
    const job = await submitBuild(kind, sessionId, productId, b as unknown as BuildRequest);
    return NextResponse.json(await jobReport(job, 60, waitAgainOverHttp(job.id)), { status: 202 });
  } catch (e) {
    return refused(409, (e as Error).message);
  }
}

/**
 * The session's jobs still queued, running or leased, oldest first: how a
 * script finds its lease by the udid it was given (`simrec.mjs`, AFK-695).
 */
export async function GET(req: Request) {
  const sessionId = await sessionOfRequest(req);
  if (!sessionId) return refused(401, "send the session's runner token as the bearer");
  const jobs = await liveJobsOfSession(sessionId);
  return NextResponse.json({ jobs: await jobReports(jobs, 0) });
}
