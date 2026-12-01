import { NextResponse } from "next/server";
import { isLoopbackAddress, nearestHop } from "@/lib/sign-in";
import { hello } from "@/lib/mac-service/coordinator";
import { agentMac, body, refused } from "@/lib/mac-service/http";
import { readNetwork, readRoles, readUnready, type MacHello, type MacHelloAnswer, type MacReport } from "@/lib/mac-service/types";
import { leaseSessionsGone } from "@/lib/simulator-sweep";
import { readFields, type Fields } from "@/lib/wire-read";

export const dynamic = "force-dynamic";

const list = (v: unknown) => (Array.isArray(v) ? v : []);
const str = (v: unknown) => (typeof v === "string" && v ? v : null);
const num = (v: unknown, d: number) => (typeof v === "number" && Number.isFinite(v) ? v : d);
const ids = (v: unknown) => list(v).filter((j): j is string => typeof j === "string");

/** A Mac's hello, read through a table of every key it declares (AFK-2014). */
const HELLO = {
  version: str,
  name: (v) => str(v) ?? "Mac",
  model: str,
  memoryGb: (v) => (typeof v === "number" ? v : null),
  host: str,
  buildSlots: (v) => num(v, 1),
  simSlots: (v) => num(v, 1),
  xcodes: list,
  runtimes: list,
  deviceTypes: ids,
  devices: list,
  network: readNetwork,
  roles: readRoles,
  leaseUsers: (v) => v === true,
  unready: readUnready,
  leaseSessions: (v) =>
    list(v)
      .filter((s): s is { sessionId: string; usedAt: number } => !!s && typeof s.sessionId === "string" && typeof s.usedAt === "number"),
  running: ids,
  kept: ids,
} satisfies Fields<MacHello>;

/**
 * An agent's hello (AFK-646): what its Mac has, the printers and tills on
 * its network (AFK-644), and what it is still running. A Mac whose agent
 * reaches afk over loopback is the one afk runs on. `kept` is the builds and
 * tests whose files it holds, answered with those nobody can name (AFK-872).
 * `leaseSessions` is the sessions it holds a lease user for, answered with
 * those that can never come back (`gone`), whose users it deletes (AFK-1005).
 * Each list is read whole: the body's own bound (`MACHINE_BODY_MAX`) holds
 * them, and an item cut from one would never be answered, so its files or
 * its user would stay on the Mac (AFK-8995).
 */
export async function POST(req: Request) {
  const who = await agentMac(req);
  if (who instanceof NextResponse) return who;
  const read = await body(req);
  if (read instanceof NextResponse) return read;
  const { version, running, kept, leaseSessions, ...b } = readFields(HELLO, read);
  const hop = nearestHop(req.headers.get("x-forwarded-for"), null);
  const local = !!hop && isLoopbackAddress(hop);
  const report: MacReport = { ...b, host: local ? "127.0.0.1" : b.host, local, agentVersion: version };
  try {
    const said = await hello(who.macId, report, running, kept);
    return NextResponse.json({ ...said, gone: await leaseSessionsGone(leaseSessions) } satisfies MacHelloAnswer);
  } catch (e) {
    return refused(403, (e as Error).message);
  }
}
