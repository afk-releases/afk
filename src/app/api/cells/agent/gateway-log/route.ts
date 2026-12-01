import { NextResponse } from "next/server";
import { recordGatewayRequests, repricePreempted } from "@/lib/store/bound/gateway-log";
import { recordGatewayLimitReadings } from "@/lib/store/bound/limit-readings";
import { limitReadingsOf, readGatewayRequest } from "@/lib/gateway/log";
import { meterRowOf, POD_CUT } from "@/lib/gateway/meter";
import { agentCell, body, refused } from "@/lib/cells/http";
import { GATEWAY_LOG_BATCH_MOST, type GatewayLogBatch } from "@/lib/cells/types";
import { log } from "@/lib/log";

export const dynamic = "force-dynamic";

/**
 * A cell's egress gateway's request log (AFK-1000), shipped by its agent from
 * one gateway pod: each request kept once, by its line's ref. A request the
 * hub can't read is dropped, and counted in the answer. The week a metered
 * response's headers gave is the account's limit reading (AFK-6151).
 */
export async function POST(req: Request) {
  const who = await agentCell(req);
  if (who instanceof NextResponse) return who;
  const read = await body(req);
  if (read instanceof NextResponse) return read;
  const b: { [K in keyof GatewayLogBatch]?: unknown } = read;
  if (typeof b.pod !== "string" || !Array.isArray(b.requests)) return refused(400, "a pod and its requests are needed");
  if (b.requests.length > GATEWAY_LOG_BATCH_MOST) return refused(413, `at most ${GATEWAY_LOG_BATCH_MOST} requests a batch`);
  const rows = b.requests.map((r) => readGatewayRequest(who.cellId, b.pod as string, r));
  const kept = rows.filter((r) => r !== null);
  // What each model request spent, priced from the meter's own counts (AFK-5730).
  const stored = await recordGatewayRequests(kept, kept.map(meterRowOf).filter((m) => m !== null));
  // A cut on the pod's side whose pod was preempted just before is priced again (AFK-7292): the preemption is often in already.
  const cut = new Set(kept.flatMap((r) => (r.meter && !r.meter.complete && r.details === POD_CUT && r.sessionId ? [r.sessionId] : [])));
  // The batch is stored either way, and the next line or the preemption prices it again.
  await repricePreempted([...cut]).catch((e) => log.warn("cells", `${who.cellId}: preempted cuts were not priced again: ${(e as Error).message}`));
  // The account's week as the model's own headers gave it, read outside the pod (AFK-6151).
  await recordGatewayLimitReadings(limitReadingsOf(kept));
  return NextResponse.json({ stored, unreadable: rows.length - kept.length });
}
