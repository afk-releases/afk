import { createHash } from "node:crypto";
import path from "node:path";
import type { MacJob } from "./mac-service/types";
import { isRealBoard, SIMS_ROOT } from "./repo-path";

/**
 * Where a session's idb sockets are (AFK-611, AFK-681): the paths afk names
 * to its sessions, the same on afk's own machine, where afk listens on them,
 * and in a session's pod in a cell, where its runner does (AFK-965). Kept
 * apart from `simulators.ts` so a cell's pod launch can name them without
 * loading the Mac service, and so can a session's launch and its jobs'
 * endpoints, with what its environment names (AFK-2380).
 */

/**
 * Where this instance's idb sockets are (AFK-1016). A unix socket path must
 * fit in 104 bytes, which one under `AFK_HOME` or a scratchpad does not
 * always (AFK-612 hit `AF_UNIX path too long`), so they are short and in
 * `/tmp/idb`, where idb keeps its own — and so machine-wide, outside any
 * home. The real board's are `/tmp/idb` itself. Any other store's are in a
 * directory there named for the store, so a copy of the real board, whose
 * restored leases bind sockets named for the real board's leases, sessions
 * and devices, binds them apart from the real board's rather than unlinking
 * them; and the same store finds the same directory again after a restart,
 * where its runners' `IDB_COMPANION` still points. The suite's stores
 * (`instanceScope` names them) bind none, and keep the plain names.
 */
export function idbSocketDir(db: string | undefined = process.env.HARNESS_DB, cwd: string = process.cwd()): string {
  if (isRealBoard(db) || db === "pglite:" || /search_path=[^&]*\*/.test(db ?? "")) return "/tmp/idb";
  const store = !db
    ? `pglite:${cwd}`
    : db.startsWith("pglite:")
      ? `pglite:${path.resolve(/*turbopackIgnore: true*/ cwd, db.slice("pglite:".length))}`
      : db;
  return path.join("/tmp/idb", createHash("sha256").update(store).digest("hex").slice(0, 8));
}

/** The socket a session's `idb` reaches its newest lease through. */
export function simSocketPath(sessionId: string): string {
  return path.join(/*turbopackIgnore: true*/ idbSocketDir(), `afk-${sessionId.replace(/[^0-9a-z]/gi, "").slice(0, 12)}.sock`);
}

/** The socket afk listens on for one lease, tunnelled to its companion: what the tool names as its `companion`. */
export function leaseSocketPath(leaseId: string): string {
  return path.join(/*turbopackIgnore: true*/ idbSocketDir(), `afkl-${leaseId.replace(/[^0-9a-z]/gi, "").slice(0, 12)}.sock`);
}

/**
 * The socket a lease's companion is also reached by, named for its device's
 * udid (AFK-627), so a script that holds only a udid reaches that device:
 * `idb --udid` cannot, since the session's `IDB_COMPANION` wins over it and
 * reaches the newest lease whatever udid is named.
 */
export function deviceSocketPath(udid: string): string {
  return path.join(/*turbopackIgnore: true*/ idbSocketDir(), `afkd-${udid}.sock`);
}

/** The socket afk listens on for one lease's web inspector, tunnelled to its simulator's webinspectord (AFK-695). */
export function inspectorSocketPath(leaseId: string): string {
  return path.join(/*turbopackIgnore: true*/ idbSocketDir(), `afkw-${leaseId.replace(/[^0-9a-z]/gi, "").slice(0, 12)}.sock`);
}

/** The socket afk proxies a lease's Appium endpoint through, tunnelled to its Appium on its Mac (AFK-695). Not a session's: it reaches Appium over HTTP. */
export function appiumSocketPath(leaseId: string): string {
  return path.join(/*turbopackIgnore: true*/ idbSocketDir(), `afka-${leaseId.replace(/[^0-9a-z]/gi, "").slice(0, 12)}.sock`);
}

/** A session's device set on the Mac afk runs on: one directory. */
export function simSetPath(sessionId: string): string {
  return path.join(/*turbopackIgnore: true*/ SIMS_ROOT, sessionId);
}

/** A lease's Appium endpoint, behind the session's runner token. */
export function appiumUrl(leaseId: string): string {
  // A session is in a cell's pod (AFK-965, AFK-2282), which reaches the hub
  // only through its cell agent, at its own $AFK_URL: never afk's origin.
  return `/api/macs/jobs/${leaseId}/appium`;
}

/** What a session reaches a leased job through: its companion, its web inspector, and its Appium where it was leased with one. */
export function leaseEndpoints(job: Pick<MacJob, "id" | "result">): { companion: string; inspector: string; appium?: string } {
  return {
    companion: leaseSocketPath(job.id),
    inspector: inspectorSocketPath(job.id),
    ...(job.result?.appium ? { appium: appiumUrl(job.id) } : {}),
  };
}

/** What every session is spawned with, so `idb` and `simctl` reach its own device. */
export function simEnv(sessionId: string): Record<string, string> {
  return { IDB_COMPANION: simSocketPath(sessionId), AFK_SIM_SET: simSetPath(sessionId) };
}
