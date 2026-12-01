import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { macJobsOfSession } from "../store/bound/macs";
import { askMac } from "./coordinator";
import { leaseUp, SIM_OPS, type MacJob, type MacTasks, type SimOp } from "./types";

/**
 * What a session does to its own simulator lease without `xcrun` (AFK-996):
 * boot it, open a URL, take a screenshot, read or write its clipboard, add a
 * root certificate, grant a privacy permission. Each goes to the lease's Mac
 * as a `sim` task, which runs `simctl --set` on that lease's device alone:
 * afk names the lease by its job, never a set, a udid or a path. Creating
 * one is the lease itself (`open_simulator`, `POST /api/macs/jobs`), deleting
 * one is giving it back with `discard`, and a recording is `/recordings`.
 */

export { SIM_OPS, type SimOp } from "./types";

export interface SimOpRequest {
  op: SimOp;
  url?: string;
  text?: string;
  /** A PEM or DER certificate, as base64. */
  certificate?: string;
  action?: "grant" | "revoke" | "reset";
  service?: string;
  bundleId?: string;
}

/** One of the session's leased simulators, by lease or udid; unnamed, its newest. */
export async function simLeaseOf(sessionId: string, leaseOrUdid?: string): Promise<MacJob> {
  const mine = (await macJobsOfSession(sessionId)).filter((j) => j.kind === "simulator" && leaseUp(j));
  const lease = leaseOrUdid ? mine.find((j) => j.id === leaseOrUdid || j.result?.udid === leaseOrUdid) : mine.at(-1);
  if (!lease || !lease.macId) throw new Error(leaseOrUdid ? `no simulator lease ${leaseOrUdid} of yours is up` : "you have no simulator up: open_simulator first");
  return lease;
}

/** Run one operation on a leased simulator, through its Mac. */
export async function onSimulator(sessionId: string, leaseOrUdid: string | undefined, r: SimOpRequest): Promise<Record<string, unknown>> {
  if (!SIM_OPS.includes(r.op)) throw new Error(`op is ${SIM_OPS.join(", ")}`);
  const lease = await simLeaseOf(sessionId, leaseOrUdid);
  const args: MacTasks["sim"]["args"] = { jobId: lease.id, op: r.op };
  for (const key of ["url", "text", "certificate", "action", "service", "bundleId"] as const) if (r[key] !== undefined) args[key] = r[key];
  const said = await askMac(lease.macId!, "sim", args, r.op === "boot" ? 330_000 : 90_000);
  return { lease: lease.id, udid: lease.result?.udid ?? null, ...said };
}

/** A leased simulator's screen now, as a PNG. */
export async function simScreenshot(sessionId: string, leaseOrUdid?: string): Promise<{ lease: string; png: Buffer; taken: string }> {
  const said = await onSimulator(sessionId, leaseOrUdid, { op: "screenshot" });
  const png = Buffer.from(String(said.png ?? ""), "base64");
  if (png.length === 0) throw new Error("the simulator's Mac sent no picture");
  return { lease: String(said.lease), png, taken: typeof said.at === "string" ? said.at : new Date().toISOString() };
}

/** A screenshot written where the session's tools read it, as the till's is. */
export async function simScreenshotFile(sessionId: string, leaseOrUdid?: string): Promise<Record<string, unknown>> {
  const shot = await simScreenshot(sessionId, leaseOrUdid);
  const dir = path.join(/*turbopackIgnore: true*/ tmpdir(), "afk-sims", sessionId);
  mkdirSync(dir, { recursive: true });
  const file = path.join(/*turbopackIgnore: true*/ dir, `${shot.lease}-${Date.now()}.png`);
  writeFileSync(file, shot.png);
  return { lease: shot.lease, path: file, taken: shot.taken };
}
