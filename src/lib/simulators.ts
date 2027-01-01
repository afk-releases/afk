import { randomUUID } from "node:crypto";
import { mkdirSync, rmSync } from "node:fs";
import { commandHold, outsideCall } from "./call-via";
import { createServer, type Server, type Socket } from "node:net";
import type { Duplex } from "node:stream";
import type { WebSocket } from "ws";
import path from "node:path";
import { getMac, getMacJob, macJobsOfSession, updateMacJob } from "./store/bound/macs";
import { IDB_PROTO } from "./idb-proto";
import { awaitJob, askMac, lineOf, onEnded, onLeased, stopJob, submit } from "./mac-service/coordinator";
import { expectMacStream } from "./mac-service/streams";
import { leaseUp, type LeaseSpec, type MacJob, type MacJobNeeds } from "./mac-service/types";
import { relayOf } from "./mac-service/job-reach";
import { runtimeMatches } from "./mac-service/placement";
import { ptyPort } from "./pty-state";
import { appiumSocketPath, appiumUrl, deviceSocketPath, idbSocketDir, inspectorSocketPath, leaseEndpoints, leaseSocketPath, simEnv, simSetPath, simSocketPath } from "./sim-sockets";
import { log } from "./log";

export { appiumSocketPath, appiumUrl, deviceSocketPath, idbSocketDir, inspectorSocketPath, leaseEndpoints, leaseSocketPath, simEnv, simSetPath, simSocketPath };

/**
 * A session's simulators (AFK-611), leased from the Mac service (AFK-646).
 *
 * **A lease.** `open_simulator` asks the Mac service for a simulator: a job
 * the coordinator places on a Mac with a free simulator slot, whose agent
 * clones the device the session names (or makes one of a type) into a
 * private device set, boots it with no Simulator.app, and starts an
 * idb-companion for it on a Unix socket on that Mac. The lease is the
 * session's until it gives it back, or its process ends, or its Mac ends it,
 * which the session is told on its next simulator call (AFK-681). A session
 * may hold several, each one its own screen in the strip. While no slot is free the call holds, and the Macs
 * card shows it waiting with its place in line.
 *
 * **Knowing whose.** Every session is spawned with `IDB_COMPANION=<a socket
 * named for it>` and `AFK_SIM_SET=<a set named for it>`. afk relays that
 * socket to the companion of the session's newest lease, wherever its Mac
 * is, so a plain `idb` call reaches it. Each lease also has a socket of its
 * own here, which the tool's answer names as its `companion`, for `idb
 * --companion <socket>`, and one named for its device's udid
 * (`deviceSocketPath`), for a script that holds a udid: `idb --udid` alone
 * reaches the newest whatever it names, so a typed one that would tap
 * another device is refused (AFK-627). On the Mac afk runs on, a lease's device set *is*
 * `AFK_SIM_SET`, so `simctl --set
 * "$AFK_SIM_SET"` keeps working there until a product's scripts move onto the
 * service (settled with AFK-630).
 *
 * **Kept across a rest.** A session that rests, waits or parks ends its
 * process, which gives its leases back: each device is shut down and kept on
 * its Mac. The session's first `idb` or `simctl` call after a revive, or
 * `open_simulator` again, leases it again on the same Mac. A set is deleted
 * by its Mac's agent once its session cannot come back (`leaseSessionsGone`)
 * or after a week unused.
 *
 * **The picture and the input.** The agent streams `sim-video`'s MJPEG to
 * afk over the websocket side port (`mac-stream`), one stream per watcher
 * and only while watched; afk passes the frames on to the viewer. Taps,
 * swipes, text and Home go to the lease's companion over its gRPC.
 *
 * **The tunnel (AFK-681).** A companion listens on its Mac's Unix socket
 * only, since on TCP idb-companion binds every interface with no
 * authentication. Every connection afk makes to one, the relay's, a lease
 * socket's and afk's own gRPC client's, is a tunnel: afk asks the lease's
 * agent, which dials afk's side port with its Mac's token, as a picture
 * does, and passes the bytes to the companion's socket. The Mac afk runs on
 * goes the same way, so the one Mac in the pool proves the path every Mac
 * takes.
 */

/** A simulator's udid, as `simctl` writes it. */
const UDID = /^[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}$/i;

/** One leased simulator, as afk shows and drives it. */
interface SimState {
  leaseId: string;
  sessionId: string;
  macId: string | null;
  udid: string;
  /** What the strip calls it: its device type's name, "iPhone 16". */
  name: string;
  /** The iOS it is on, "iOS 26.5", where its Mac's agent said. */
  runtime?: string;
  /** In points, portrait, as taps are sent: 393×852 for an iPhone 16. */
  size: { w: number; h: number };
  /** The socket afk listens on for its companion (`leaseSocketPath`); null where afk cannot reach one (the suite). */
  companion: string | null;
  /** The socket afk listens on for its web inspector (`inspectorSocketPath`), where it has a companion. */
  inspector: string | null;
  /** The socket afk proxies its Appium through (`appiumSocketPath`), where it was leased with one. */
  appium: string | null;
  /** Its device set on its Mac. */
  set: string | null;
  /** The quarter turns the view shows it at (Rotate), shared by every viewer. */
  rotation: 0 | 90 | 180 | 270;
  /** The app the session last launched, by bundle id. */
  app: string | null;
  lastAction: { verb: string; at: string } | null;
  /** Watchers' sockets, told where the session taps so the view can ring it. */
  taps: Set<(at: { x: number; y: number }) => void>;
  /** Watchers' streams, closed when the lease ends. */
  streams: Set<() => void>;
  openedAt: number;
}

const g = globalThis as unknown as {
  __afkLeases?: Map<string, SimState>;
  __afkSimRelays?: Map<string, Server>;
  __afkLeaseSockets?: Map<string, Server>;
  __afkLostLeases?: Map<string, string[]>;
};
const sims = (g.__afkLeases ??= new Map<string, SimState>());
const relays = (g.__afkSimRelays ??= new Map<string, Server>());
const leaseSockets = (g.__afkLeaseSockets ??= new Map<string, Server>());
/** Per session, what it has not yet been told of the leases its Macs ended (AFK-681). */
const lost = (g.__afkLostLeases ??= new Map<string, string[]>());

/** A session's leases, oldest first. */
function leasesOf(sessionId: string): SimState[] {
  return [...sims.values()].filter((s) => s.sessionId === sessionId).sort((a, b) => a.openedAt - b.openedAt);
}

/** The screen id a lease is shown under: its picture's address, as a CDP page id is a browser page's. */
export function simScreenId(leaseId: string): string {
  return `sim-${leaseId}`;
}

function leaseOfScreen(sessionId: string, screenId: string | undefined): SimState | null {
  const all = leasesOf(sessionId);
  if (!screenId || screenId === "simulator") return all.at(-1) ?? null;
  return all.find((s) => simScreenId(s.leaseId) === screenId) ?? null;
}

/** What `openSimulator` hands the session. */
export interface OpenedSimulator {
  lease: string;
  udid: string;
  name: string;
  /** The iOS it is on, "iOS 26.5", where its Mac's agent said. */
  runtime?: string;
  mac: string | null;
  /** A socket tunnelled to the lease's companion, for `idb --companion`. */
  companion: string | null;
  /** A socket tunnelled to the simulator's web inspector (AFK-695). */
  inspector: string | null;
  /** Its Appium endpoint, where it was leased with one (AFK-695). */
  appium: string | null;
  /** The device set, where it is on this Mac and so reachable with `simctl --set`. */
  set: string | null;
  /** Booted from the device the session already had: a revive. */
  kept: boolean;
}

/** How long a call holds while its lease waits for a slot (AFK-630, 9 Oct). */
export const LEASE_HOLD_MS = 20 * 60_000;

const LEASE_ENDED = new Set(["released", "failed", "cancelled", "done"]);

/**
 * The device a session last had and gave back at a rest: the newest lease
 * of its that ended released with a device, not thrown away.
 */
export function keptDevice(jobs: MacJob[]): MacJob | null {
  const ended = jobs.filter((j) => j.kind === "simulator" && j.state === "released" && j.result?.udid && !j.spec.discard && !j.result.discarded);
  return ended.at(-1) ?? null;
}

/**
 * Every device the session's last give-back kept (AFK-2072): the leases
 * `stopSimulator` stamped together, oldest first, less any a later lease has
 * already booted again. A session holding four simulators when its process
 * ended or its usage window held it gets all four back, each with its
 * Appium. Where none is stamped (a give-back from before the stamp), or every
 * one was booted again, the newest device it gave back, as `keptDevice`.
 */
export function keptDevices(jobs: MacJob[]): MacJob[] {
  const kept = (j: MacJob) => j.kind === "simulator" && j.state === "released" && j.result?.udid && !j.spec.discard && !j.result.discarded;
  const stamp = jobs.reduce<string | null>((at, j) => (kept(j) && typeof j.result?.keptAt === "string" && (!at || j.result.keptAt > at) ? j.result.keptAt : at), null);
  const batch = jobs.filter((j, i) => kept(j) && j.result?.keptAt === stamp && !jobs.slice(i + 1).some((later) => later.spec.resume === j.result?.udid));
  if (stamp && batch.length) return batch;
  const newest = keptDevice(jobs);
  return newest ? [newest] : [];
}

/** Refuse a device that isn't on the iOS a call names, in words (AFK-15312). */
function refuseOtherRuntime(name: string, runtime: unknown, want: string | undefined): void {
  if (!want) return;
  const [platform = "", version = ""] = typeof runtime === "string" ? runtime.split(" ") : [];
  if (platform && runtimeMatches({ platform, version }, want)) return;
  const on = platform ? `is on ${String(runtime)}, not ${want}` : `may not be on ${want}: its Mac didn't say which iOS it is on`;
  throw new Error(`your simulator ${name} ${on}. Pass another: true for one beside it on ${want}, or fresh: true to start over with it, naming a device_type`);
}

/** What a session asks of `openSimulator`. */
interface SimulatorAsk {
  from?: string;
  deviceType?: string;
  /** The iOS its device must be on, "iOS 27" (AFK-15312). */
  runtime?: string;
  fresh?: boolean;
  another?: boolean;
  appium?: boolean;
}
type Opened = OpenedSimulator | { queued: true; job: string; line: string };

/** The lease the session has, up or on its way, refused where it isn't what the call names; null where it has none. */
async function leaseHeld(sessionId: string, opts: SimulatorAsk): Promise<Opened | null> {
  const up = leasesOf(sessionId).at(-1);
  if (up) {
    if (opts.appium && !up.appium) throw new Error("your simulator was leased without Appium: pass another: true for one beside it with Appium, or fresh: true to start over with it");
    refuseOtherRuntime(up.name, up.runtime, opts.runtime);
    return opened(up, true);
  }
  // A device given back is its Mac's until it is shut down: leased again once it is (AFK-5199).
  const jobs = await afterStops(sessionId, await macJobsOfSession(sessionId));
  const waiting = jobs.filter((j) => j.kind === "simulator" && !LEASE_ENDED.has(j.state) && !j.stopRequestedAt).at(-1);
  return waiting ? settle(sessionId, waiting.id, false, opts.runtime) : null;
}

/**
 * Give the session a simulator, booted and in its screens. With nothing
 * named, or a device kept from before a rest, it is that one again;
 * otherwise `from` is cloned (a shut-down device on the Mac, by udid or name)
 * or a fresh `deviceType` is made. `another` takes a second lease beside the
 * first; `fresh` throws the newest away and makes a new one. Holds while no
 * slot is free; refused at once where no Mac could ever take it.
 */
export async function openSimulator(sessionId: string, opts: SimulatorAsk): Promise<Opened> {
  await hydrate(sessionId);
  refuseBesideRelay(await macJobsOfSession(sessionId), opts.another);
  let kept: MacJob | null = null;
  if (opts.fresh) {
    const newest = leasesOf(sessionId).at(-1);
    if (newest) await closeSimulator(sessionId, newest.leaseId, { discard: true });
  } else if (!opts.another) {
    const held = await leaseHeld(sessionId, opts);
    if (held) return held;
    kept = keptDevice(await macJobsOfSession(sessionId));
    if (kept) refuseOtherRuntime(String(kept.result?.name ?? "kept from before"), kept.result?.runtime, opts.runtime);
  }
  const job = await requestLease(sessionId, { from: opts.from, deviceType: opts.deviceType, runtime: opts.runtime, kept, appium: opts.appium });
  return settle(sessionId, job.id, !!kept, opts.runtime);
}

/**
 * A lease user on a Mac is its session's, so a relayed lease is the
 * session's only device, which keeps the Mac's fence to that lease
 * (AFK-11888): another beside it is refused.
 */
function refuseBesideRelay(jobs: MacJob[], another: boolean | undefined): void {
  if (!another) return;
  if (jobs.some((j) => j.kind === "simulator" && leaseUp(j) && relayOf(j))) {
    throw new Error("your simulator has a page relay open, which only it may reach: close_simulator it first, then lease another");
  }
}

/** Which device a lease is for: what its Mac needs, what its agent makes, and what the Macs card calls it. */
function deviceAsked(sessionId: string, opts: SimulatorAsk, kept: MacJob | null): { spec: LeaseSpec; needs: MacJobNeeds; name: string } {
  const own = { sessionId, localSet: simSetPath(sessionId) };
  if (kept) {
    const r = kept.result!;
    return { spec: { ...own, resume: r.udid as string, set: (r.set as string | undefined) ?? null }, needs: { mac: kept.macId ?? undefined }, name: String(r.name ?? "device") };
  }
  if (opts.from) return { spec: { ...own, from: opts.from }, needs: { device: opts.from }, name: opts.from };
  if (opts.deviceType) return { spec: { ...own, deviceType: opts.deviceType }, needs: { deviceType: opts.deviceType }, name: opts.deviceType };
  throw new Error("name a device to clone (from) or a device type for a fresh one (device_type)");
}

/**
 * Queue a lease for a session and return its job at once: a kept device
 * again, a clone of `from`, or a fresh `deviceType`. `open_simulator` holds
 * on it; a script (`/api/macs/jobs`) waits on it itself. Either way, once it
 * is leased it is the session's, in its screens and behind its relay.
 */
export async function requestLease(sessionId: string, opts: SimulatorAsk & { kept?: MacJob | null }): Promise<MacJob> {
  const kept = opts.kept ?? null;
  const { spec, needs, name } = deviceAsked(sessionId, opts, kept);
  // A device kept from before keeps its Appium, as it keeps its apps.
  if (opts.appium || kept?.spec.appium === true) spec.appium = true;
  if (opts.runtime) spec.runtime = needs.runtime = opts.runtime;
  const jobs = await macJobsOfSession(sessionId);
  const prefer = leasesOf(sessionId).at(-1)?.macId ?? jobs.filter((j) => j.kind === "simulator" && j.macId).at(-1)?.macId;
  if (prefer && !needs.mac) needs.preferMac = prefer;
  const label = ["Simulator", name, opts.runtime, spec.appium ? "Appium" : undefined].filter(Boolean).join(" · ");
  // The service's work, never a calling session's (AFK-7504).
  return outsideCall(() => submit({ kind: "simulator", sessionId, label, needs, spec }));
}

/** Wait for a lease to boot, or to give up holding, and say which. */
async function settle(sessionId: string, jobId: string, kept: boolean, runtime?: string): Promise<Opened> {
  // No longer than a shell call may, for a call through afk-tool (AFK-7504).
  const job = await awaitJob(jobId, (j) => j.state === "leased" || LEASE_ENDED.has(j.state), commandHold(LEASE_HOLD_MS));
  if (!job) throw new Error("the lease vanished");
  if (job.state === "queued" || job.state === "running") {
    return { queued: true, job: job.id, line: job.state === "queued" ? await lineOf(job) : "booting" };
  }
  if (job.state !== "leased") throw new Error(job.error ?? `the lease ended ${job.state}`);
  if (!leaseUp(job)) throw new Error("the lease was given back as it came up");
  const view = await register(sessionId, job);
  // One that was already on its way, or that an agent from before `runtime` made on its own default.
  refuseOtherRuntime(view.name, view.runtime, runtime);
  return opened(view, kept);
}

function opened(s: SimState, kept: boolean): OpenedSimulator {
  return {
    lease: s.leaseId,
    udid: s.udid,
    name: s.name,
    runtime: s.runtime,
    mac: s.macId,
    companion: s.companion,
    inspector: s.inspector,
    appium: s.appium ? appiumUrl(s.leaseId) : null,
    set: s.set,
    kept,
  };
}

/**
 * How long a call waits for a lease given back to end on its Mac, which
 * shuts its device down first (AFK-5199). That stop, the companion killed
 * and `simctl shutdown`, took 1 to 7 s on 29 Nov 2026, so a minute is
 * several times the slowest seen and still a wait an idb call or
 * open_simulator can hold; one past it is a Mac in trouble, said in words.
 */
const STOP_HOLD_MS = 60_000;

/**
 * Wait for each of the session's leases given back and not yet ended on
 * their Macs (AFK-5199): a device being shut down is not leased again, nor
 * is the one kept before it put in its place. The session's jobs as they
 * stand once none is left, read again where there were any; refused in
 * words where one has not ended within the hold.
 */
async function afterStops(sessionId: string, jobs: MacJob[]): Promise<MacJob[]> {
  const stopping = jobs.filter((j) => j.kind === "simulator" && !LEASE_ENDED.has(j.state) && j.stopRequestedAt);
  if (stopping.length === 0) return jobs;
  const ends = await Promise.all(stopping.map((j) => awaitJob(j.id, (x) => LEASE_ENDED.has(x.state), commandHold(STOP_HOLD_MS))));
  const still = ends.find((j) => j && !LEASE_ENDED.has(j.state));
  if (still) {
    const name = String(still.result?.name ?? still.label.replace(/^Simulator · /, ""));
    throw new Error(`your simulator ${name} was given back and its Mac is still shutting it down: call again once it has, in a minute or so`);
  }
  log.info("simulators", `session ${sessionId}: waited for ${stopping.length} lease(s) given back to end on their Macs`);
  return macJobsOfSession(sessionId);
}

/** Bring this process's view of a session's leases into line with the store: after a restart, or a lease that ended elsewhere. */
async function hydrate(sessionId: string): Promise<void> {
  // A lease given back is gone from here at once, though its Mac has yet to end it (AFK-5199).
  const leased = (await macJobsOfSession(sessionId)).filter((j) => j.kind === "simulator" && leaseUp(j));
  const ids = new Set(leased.map((j) => j.id));
  for (const s of leasesOf(sessionId)) if (!ids.has(s.leaseId) && s.macId) loseLease(s.leaseId, await getMacJob(s.leaseId));
  for (const job of leased) if (!sims.has(job.id)) await register(sessionId, job);
}

/**
 * A lease is the session's the moment it comes up, however it was asked for:
 * in its screens and behind its relay before anyone lists them. Called at
 * boot (`instrumentation.ts`), not at module load, which an import cycle
 * through the side port would reach before the coordinator is ready.
 */
export function listenForLeases(): void {
  onLeased("simulators", (job) => {
    if (job.sessionId) void register(job.sessionId, job).catch((e) => log.error("simulators", `lease ${job.id}`, e));
  });
  // A lease its Mac ended, which the session did not give back (AFK-681).
  onEnded("simulators", (job) => {
    if (job.kind === "simulator") loseLease(job.id, job);
  });
}

/**
 * How long a lease's size is asked for as it is registered (AFK-5199): a
 * pod's pipe whose read registers a lease waits on it. A describe is one
 * gRPC round trip through a tunnel, whose own setup is bounded at 30 s
 * (TUNNEL_UP_MS) and answered within 2 s from a cell pod on 29 Nov 2026,
 * so 10 s gives it five times that. With offerPodSockets' 15 s, a pipe
 * whose read registers a lease waits at most about 25 s before its own
 * tunnel is asked, under the 30 s a tunnel itself may take to come up.
 * One unanswered leaves the size 0 by 0, as a failed describe always has.
 */
const DESCRIBE_MS = 10_000;

/** When a lease registered here was asked for: as its caller says, or now. */
function openedOf(device: { openedAt?: number }): number {
  return device.openedAt ?? Date.now();
}

/** When a lease's job was asked for, which orders a session's leases (AFK-5199). */
function askedAt(job: MacJob): number {
  const at = Date.parse(job.createdAt);
  return Number.isFinite(at) ? at : Date.now();
}

/** A leased job, as afk shows and drives it. */
async function register(sessionId: string, job: MacJob): Promise<SimState> {
  const held = sims.get(job.id);
  if (held) return held;
  const r = job.result ?? {};
  const mac = job.macId ? await getMac(job.macId) : null;
  const companion = mac ? listenForLease(job.id) : null;
  const inspector = mac ? listenFor(job.id, "inspector") : null;
  const appium = mac && r.appium ? listenFor(job.id, "appium") : null;
  // Registered before its size is asked, since the lease's socket tunnels
  // only to a lease afk holds.
  registerSimulator(sessionId, {
    leaseId: job.id,
    macId: job.macId,
    udid: String(r.udid ?? ""),
    name: String(r.name ?? job.label.replace(/^Simulator · /, "")),
    runtime: r.runtime as string | undefined,
    size: sims.get(job.id)?.size ?? { w: 0, h: 0 },
    companion,
    inspector,
    appium,
    set: mac?.local && typeof r.set === "string" ? r.set : null,
    // Newest as the session asked, not as this process heard (AFK-5199).
    openedAt: askedAt(job),
  });
  ensureRelay(sessionId);
  const state = sims.get(job.id)!;
  // A session in a cell reaches it only once its pod offers its sockets too.
  if (companion) await offerPodSockets(sessionId);
  if (companion && !state.size.w) state.size = await describeSize(companion, DESCRIBE_MS).catch(() => ({ w: 0, h: 0 }));
  return state;
}

/**
 * The in-memory half of a lease: what the strip shows and the view drives,
 * keeping what was known of it (its turn, its app, its watchers) where it was
 * registered before.
 */
export function registerSimulator(
  sessionId: string,
  device: {
    leaseId?: string;
    macId?: string | null;
    udid: string;
    name: string;
    runtime?: string;
    size: { w: number; h: number };
    companion?: string | null;
    inspector?: string | null;
    appium?: string | null;
    set?: string | null;
    /** When it was asked for, which orders a session's leases; now, where unsaid. */
    openedAt?: number;
  },
): string {
  const leaseId = device.leaseId ?? `local-${sessionId}`;
  const prior = sims.get(leaseId);
  sims.set(leaseId, {
    leaseId,
    sessionId,
    macId: device.macId ?? null,
    udid: device.udid,
    name: device.name,
    runtime: device.runtime,
    size: device.size,
    companion: device.companion ?? null,
    inspector: device.inspector ?? null,
    appium: device.appium ?? null,
    set: device.set ?? null,
    rotation: prior?.rotation ?? 0,
    app: prior?.app ?? null,
    lastAction: prior?.lastAction ?? null,
    taps: prior?.taps ?? new Set(),
    streams: prior?.streams ?? new Set(),
    openedAt: prior?.openedAt ?? openedOf(device),
  });
  listenForDevice(device.udid);
  return leaseId;
}

/**
 * A lease the session still held has ended without it (its Mac's agent
 * restarted or went quiet, the device failed): it leaves the session's
 * screens and relay, and the session is told on its next simulator call. A
 * lease the session gave back is already gone from here, so nothing is said.
 */
function loseLease(leaseId: string, job: MacJob | null): void {
  if (job) eraseIfRelayed(job);
  const s = sims.get(leaseId);
  if (!s) return;
  forgetLease(leaseId);
  const told = lost.get(s.sessionId) ?? [];
  if (job?.stopRequestedAt && !job.error) {
    // Given back through its job (mac_job with stop), not here (AFK-5199).
    told.push(`Your simulator lease ${s.name} (${s.udid}) was given back. It is no longer yours, and idb no longer reaches it.`);
  } else {
    const why = job?.error ?? (job ? `it ended ${job.state}` : "its job is gone");
    told.push(`Your simulator lease ${s.name} (${s.udid}) ended on its Mac: ${why}. It is no longer yours, and idb no longer reaches it.`);
  }
  lost.set(s.sessionId, told);
}

/**
 * What the session has not yet been told of leases it lost, said once: its
 * next `idb` or `simctl` call, or `open_simulator`, carries it.
 */
export function takeLostLeases(sessionId: string): string | null {
  const told = lost.get(sessionId);
  if (!told?.length) return null;
  lost.delete(sessionId);
  // A device given back released is leased again on the call that hears this (`resumeSimulator`).
  const next = hasSimulator(sessionId)
    ? "You have a lease again now, leased for this call: idb reaches it."
    : "Call open_simulator for another.";
  return [...told, next].join("\n");
}

function forgetLease(leaseId: string): void {
  const s = sims.get(leaseId);
  if (!s) return;
  sims.delete(leaseId);
  for (const close of s.streams) close();
  closeLeaseSocket(leaseId);
  closeDeviceSocket(s.udid);
  void endPageRelay(s.sessionId, leaseId);
  if (leasesOf(s.sessionId).length === 0) closeRelay(s.sessionId);
  void offerPodSockets(s.sessionId, { evenNone: true });
}

/**
 * Give a lease back: its device is shut down and kept on its Mac, or with
 * `discard` deleted. Without a lease named, the newest.
 */
export async function closeSimulator(sessionId: string, leaseId?: string, opts: { discard?: boolean } = {}): Promise<boolean> {
  await hydrate(sessionId);
  const s = leaseId ? sims.get(leaseId) : leasesOf(sessionId).at(-1);
  if (!s || s.sessionId !== sessionId) return false;
  forgetLease(s.leaseId);
  if (s.macId) {
    const job = await getMacJob(s.leaseId);
    // A lease a page relay reached is erased however it is given back (AFK-11888).
    if (job) await discardLease(job, opts.discard === true);
    await stopJob(s.leaseId);
  }
  return true;
}

/** A lease a page relay reached is erased however it ends, its Mac's own end included (AFK-11888). */
function eraseIfRelayed(job: MacJob): void {
  if (relayOf(job)) void discardLease(job).catch((e) => log.warn("simulators", `could not erase lease ${job.id}'s device: ${(e as Error).message}`));
}

/**
 * Delete a lease's device on its Mac, rather than keep it, where `discard`
 * says so or a page relay reached it. Marked first, so
 * a revive never leases the deleted device again as the one it kept
 * (AFK-996). A Mac that doesn't answer leaves it to its sweep of sets.
 */
async function discardLease(job: MacJob, discard = true): Promise<void> {
  if (!discard && !relayOf(job)) return;
  const udid = job.result?.udid;
  if (!job.macId || job.result?.discarded) return;
  if (typeof udid !== "string") return;
  await updateMacJob(job.id, { result: { ...(job.result ?? {}), discarded: true } }, "live");
  await askMac(job.macId, "discard", { jobId: job.id, udid, set: (job.result?.set as string | undefined) ?? null }, 60_000).catch(() => {});
}

const resuming = new Map<string, Promise<void>>();

/**
 * A revived session's kept devices, every one its last give-back kept
 * (`keptDevices`), leased again on its first `idb` or `simctl` call, before
 * the call goes: the session need not remember that a rest, or its usage
 * window, gave them back. Nothing happens for a session with a lease up, or
 * with no device kept; one that cannot be leased leaves the call to fail as
 * it would have, saying why in the platform's log.
 */
export async function resumeSimulator(sessionId: string): Promise<void> {
  if (leasesOf(sessionId).length > 0) return;
  const going = resuming.get(sessionId);
  if (going) return going;
  const run = (async () => {
    const jobs = await afterStops(sessionId, await macJobsOfSession(sessionId));
    if (jobs.some((j) => j.kind === "simulator" && !LEASE_ENDED.has(j.state) && !j.stopRequestedAt)) {
      await hydrate(sessionId);
      return;
    }
    // Asked for together, oldest first, so the newest is again the one the
    // session's acts reach and none waits behind another's boot.
    const asked = [];
    for (const kept of keptDevices(jobs)) asked.push(await requestLease(sessionId, { kept }));
    for (const job of asked) {
      await settle(sessionId, job.id, true).catch((e) => log.error("simulators", `could not lease session ${sessionId}'s kept simulator again (${job.id})`, e));
    }
  })()
    .catch((e) => log.error("simulators", `could not lease session ${sessionId}'s kept simulator again`, e))
    .finally(() => resuming.delete(sessionId));
  resuming.set(sessionId, run);
  return run;
}

/**
 * The session's process ended, or its usage window holds it (AFK-2072):
 * every lease it holds is given back (its device shut down and kept on its
 * Mac, stamped as one give-back so `resumeSimulator` brings them all back),
 * anything it was waiting for is given up, and its relay closes.
 */
export async function stopSimulator(sessionId: string): Promise<void> {
  for (const s of leasesOf(sessionId)) forgetLease(s.leaseId);
  closeRelay(sessionId);
  lost.delete(sessionId);
  const keptAt = new Date().toISOString();
  for (const job of await macJobsOfSession(sessionId)) {
    if (job.kind !== "simulator" || LEASE_ENDED.has(job.state)) continue;
    // A lease a page relay reached is erased, never kept for the revive (AFK-11888).
    if (relayOf(job)) await discardLease(job, false);
    // One already given back is not kept for the revive (AFK-5199).
    else if (leaseUp(job)) await updateMacJob(job.id, { result: { ...(job.result ?? {}), keptAt } }, "live");
    await stopJob(job.id);
  }
}

/** Whether the session has a simulator up. */
export function hasSimulator(sessionId: string): boolean {
  return leasesOf(sessionId).length > 0;
}

/** The session's simulators as the strip and the view are given them, oldest first. */
export async function simulatorScreens(sessionId: string): Promise<
  {
    id: string;
    name: string;
    app: string | null;
    size: { w: number; h: number };
    rotation: 0 | 90 | 180 | 270;
    lastAction: { verb: string; at: string } | null;
  }[]
> {
  await hydrate(sessionId).catch(() => {});
  return leasesOf(sessionId).map((s) => ({
    id: simScreenId(s.leaseId),
    name: s.name,
    app: s.app,
    size: s.size,
    rotation: s.rotation,
    lastAction: s.lastAction,
  }));
}

/** Rotate: a quarter turn more, for every viewer. False where there is no such simulator. */
export function rotateSimulator(sessionId: string, screenId?: string): boolean {
  const s = leaseOfScreen(sessionId, screenId);
  if (!s) return false;
  s.rotation = ((s.rotation + 90) % 360) as SimState["rotation"];
  return true;
}

// ---------------------------------------------------------------------------
// The relay: the session's `IDB_COMPANION` socket, to its newest lease.

/**
 * Listen on the session's socket, and tunnel each connection to the
 * companion of its newest lease, chosen as the connection opens. gRPC over
 * HTTP/2 goes through as bytes.
 */
function ensureRelay(sessionId: string): void {
  if (relays.has(sessionId)) return;
  relays.set(
    sessionId,
    listenOn(simSocketPath(sessionId), `session ${sessionId}'s idb relay`, (client) => {
      client.pause();
      // A lease its Mac ended since is dropped here, not tunnelled to.
      void hydrate(sessionId)
        .catch(() => {})
        .then(() => {
          const lease = leasesOf(sessionId).filter((s) => s.companion).at(-1);
          if (!lease) client.destroy();
          else void tunnel(lease, client);
        });
    }),
  );
}

function closeRelay(sessionId: string): void {
  const server = relays.get(sessionId);
  if (!server) return;
  relays.delete(sessionId);
  server.close();
  rmSync(simSocketPath(sessionId), { force: true });
}

/** What afk tunnels to on a lease's Mac (AFK-681, AFK-695): the agent resolves each for the lease, never afk. */
type TunnelTo = "companion" | "inspector" | "appium";

const SOCKET_OF: Record<TunnelTo, (leaseId: string) => string> = {
  companion: leaseSocketPath,
  inspector: inspectorSocketPath,
  appium: appiumSocketPath,
};

/** Listen on one lease's own socket, each connection tunnelled to its companion; the socket's path. */
function listenForLease(leaseId: string): string {
  return listenFor(leaseId, "companion");
}

/** Listen on a lease's socket for one thing on its Mac, each connection tunnelled there; the socket's path. */
function listenFor(leaseId: string, to: TunnelTo): string {
  const socket = SOCKET_OF[to](leaseId);
  if (!leaseSockets.has(socket)) {
    leaseSockets.set(
      socket,
      listenOn(socket, `lease ${leaseId}'s ${to} socket`, (client) => {
        const lease = sims.get(leaseId);
        if (!lease) client.destroy();
        else void tunnel(lease, client, to);
      }),
    );
  }
  return socket;
}

function closeLeaseSocket(leaseId: string): void {
  for (const socketOf of Object.values(SOCKET_OF)) {
    const socket = socketOf(leaseId);
    dropClient(socket);
    const server = leaseSockets.get(socket);
    if (!server) continue;
    leaseSockets.delete(socket);
    server.close();
    rmSync(socket, { force: true });
  }
}

/** The lease that holds a device now, the newest where a revive briefly holds two. */
function leaseOfDevice(udid: string): SimState | undefined {
  return [...sims.values()].filter((s) => s.udid === udid && s.companion).sort((a, b) => a.openedAt - b.openedAt).at(-1);
}

/** Listen on a device's own socket, each connection tunnelled to the companion of whichever lease holds it. */
function listenForDevice(udid: string): void {
  if (!UDID.test(udid) || !leaseOfDevice(udid)) return;
  const socket = deviceSocketPath(udid);
  if (leaseSockets.has(socket)) return;
  leaseSockets.set(
    socket,
    listenOn(socket, `device ${udid}'s companion socket`, (client) => {
      const lease = leaseOfDevice(udid);
      if (!lease) client.destroy();
      else void tunnel(lease, client);
    }),
  );
}

/** Close a device's socket once no lease holds it. */
function closeDeviceSocket(udid: string): void {
  if (leaseOfDevice(udid)) return;
  const socket = deviceSocketPath(udid);
  const server = leaseSockets.get(socket);
  if (!server) return;
  leaseSockets.delete(socket);
  server.close();
  rmSync(socket, { force: true });
}

/** The socket a session's lease's Appium is proxied through, or why not (AFK-695). */
export async function appiumSocketFor(sessionId: string, leaseId: string): Promise<string> {
  await hydrate(sessionId);
  const lease = sims.get(leaseId);
  if (!lease || lease.sessionId !== sessionId) throw new Error(`no lease ${leaseId} of this session's is up`);
  if (!lease.appium) throw new Error(`lease ${leaseId} was leased without Appium: lease one with appium`);
  return lease.appium;
}

function listenOn(socket: string, what: string, onConnection: (client: Socket) => void): Server {
  mkdirSync(path.dirname(socket), { recursive: true });
  rmSync(socket, { force: true });
  const server = createServer(onConnection);
  server.on("error", (e) => log.error("simulators", what, e));
  server.listen(socket);
  server.unref();
  return server;
}

/** How long a tunnel may take to come up: a poll's round trip, and the agent's dial back. */
const TUNNEL_UP_MS = 30_000;

/**
 * One connection to a lease's companion, through its Mac's agent (AFK-681):
 * the agent is asked to dial afk's side port for this connection alone and
 * connect it to the companion's socket, and the bytes pass both ways until
 * either side closes. What the client says while the tunnel comes up waits.
 */
async function tunnel(lease: SimState, client: Socket | Duplex, to: TunnelTo = "companion"): Promise<void> {
  if (!lease.macId) {
    client.destroy();
    return;
  }
  client.pause();
  const id = randomUUID();
  const coming = expectMacStream(id, lease.macId, TUNNEL_UP_MS);
  coming.catch(() => {});
  const asked = askMac(lease.macId, "tunnel", { jobId: lease.leaseId, to, path: `/mac-stream/${id}`, port: ptyPort() }, TUNNEL_UP_MS);
  asked.catch(() => {});
  let ws: Awaited<typeof coming>;
  try {
    // Taken as soon as it arrives, not when the agent answers: the companion
    // speaks first (HTTP/2's SETTINGS), and a message with no listener yet
    // is lost.
    ws = await Promise.race([coming, asked.then(() => coming)]);
  } catch (e) {
    log.error("simulators", `could not reach lease ${lease.leaseId}'s ${to}`, e);
    client.destroy();
    return;
  }
  ws.on("message", (data: Buffer | ArrayBuffer | Buffer[]) => {
    client.write(Buffer.isBuffer(data) ? data : Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data));
  });
  client.on("data", (d: Buffer) => ws.send(d, { binary: true }));
  const end = () => {
    client.destroy();
    try {
      ws.close();
    } catch {
      // Gone already.
    }
  };
  ws.on("close", end);
  ws.on("error", end);
  client.on("close", end);
  client.on("error", end);
  client.resume();
}

/** Every lease afk holds, picked up again after a restart: their relays come back before a session's next `idb` call. */
export async function hydrateLeases(sessionIds: string[]): Promise<void> {
  for (const id of sessionIds) await hydrate(id).catch((e) => log.error("simulators", `session ${id}'s leases`, e));
}

// ---------------------------------------------------------------------------
// A session in a cell (AFK-965): the same sockets, in its pod.

/**
 * The sockets a session's pod offers: `IDB_COMPANION`'s, and each lease's
 * companion, web inspector and device socket, at the very paths afk names
 * them by here, so a tool's answer means the same thing in the pod. Appium's
 * is not one: a session reaches it over HTTP.
 */
export function podSockets(sessionId: string): string[] {
  const out = [simSocketPath(sessionId)];
  for (const s of leasesOf(sessionId)) {
    if (!s.companion) continue;
    out.push(s.companion);
    if (s.inspector) out.push(s.inspector);
    if (UDID.test(s.udid)) out.push(deviceSocketPath(s.udid));
  }
  return [...new Set(out)];
}

/** How long a lease waits for a pod's runner to offer its sockets before its answer goes anyway. */
const OFFER_MS = 15_000;

/**
 * Have a session's pod offer its sockets as they are now, and wait until it
 * does (bounded): a session on afk's own machine, or one with no runner up,
 * is told nothing, and nor is one with no lease, unless one was just given
 * back. A pod's runner that says hello holding leases hears it then.
 */
export async function offerPodSockets(sessionId: string, opts: { evenNone?: boolean } = {}): Promise<void> {
  // A runner with none to offer has none open: only a lease given back closes them.
  if (!opts.evenNone && !leasesOf(sessionId).some((s) => s.companion)) return;
  const { liveLink } = await import("./runner-link");
  const link = liveLink(sessionId);
  if (!link?.pull) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    link.offerSockets(podSockets(sessionId)),
    new Promise<void>((r) => {
      timer = setTimeout(r, OFFER_MS);
      timer.unref?.();
    }),
  ])
    .catch((e) => log.error("simulators", `session ${sessionId}'s pod did not offer its simulator sockets`, e))
    .finally(() => clearTimeout(timer));
}

/**
 * What a socket of a session's, named by its file's name, tunnels to: the
 * newest lease's companion for `IDB_COMPANION`'s, a lease's companion or web
 * inspector, or a device's companion, each only where the lease is this
 * session's. Null for anything else.
 */
export function pipeTarget(sessionId: string, name: string): { lease: SimState; to: TunnelTo } | null {
  const named = (p: string | null) => p !== null && path.basename(p) === name;
  if (named(simSocketPath(sessionId))) {
    const lease = leasesOf(sessionId).filter((s) => s.companion).at(-1);
    return lease ? { lease, to: "companion" } : null;
  }
  for (const lease of leasesOf(sessionId)) {
    if (named(lease.companion)) return { lease, to: "companion" };
    if (named(lease.inspector)) return { lease, to: "inspector" };
    if (UDID.test(lease.udid) && named(deviceSocketPath(lease.udid))) {
      const holder = leaseOfDevice(lease.udid);
      return holder && holder.sessionId === sessionId ? { lease: holder, to: "companion" } : null;
    }
  }
  return null;
}

/**
 * One connection to a session's socket from its pod (AFK-965), arriving as a
 * websocket on the side port: tunnelled exactly as a connection to the same
 * socket here would be. The lease is chosen as it opens, as the relay's is.
 */
export async function acceptSimPipe(sessionId: string, name: string, ws: WebSocket): Promise<void> {
  // Held, before anything is awaited: the pod sends what idb said the moment
  // the socket opens, and a message with no listener yet is lost, which
  // leaves idb waiting on an answer that never comes (AFK-5199). The relay
  // here pauses its client the same way.
  ws.pause();
  await hydrate(sessionId).catch(() => {});
  const target = pipeTarget(sessionId, name);
  if (!target) {
    ws.resume();
    ws.close(4404, "no such socket of this session's");
    return;
  }
  const { createWebSocketStream } = await import("ws");
  const stream = createWebSocketStream(ws);
  stream.on("error", () => stream.destroy());
  await tunnel(target.lease, stream, target.to);
}

// ---------------------------------------------------------------------------
// What the session does to its device, read from its Bash commands.

/**
 * A Bash command that reaches a simulator: any `idb` call (every one reaches
 * the session's device through `IDB_COMPANION`) or `simctl`. While the user
 * has control these wait in the hold, as the browser's calls do (Decided 9).
 */
export function isSimulatorCommand(command: string): boolean {
  return /(^|[\s;&|(`$])(idb|simctl)(\s|$)/.test(command);
}

/**
 * Why a Bash command is refused for opening Simulator.app (AFK-628), or null.
 * Its window comes to the front over whatever the user is typing in, and no
 * session needs it: its device is its own clone, shown in its screens
 * (Decided 5). `open -a Simulator`, `open … Simulator.app` and `open -b
 * com.apple.iphonesimulator`, anywhere in a compound command. Only the
 * command as typed: a script that opens it inside itself is its owner's.
 */
export function simulatorAppRefusal(command: string): string | null {
  // `open` where a command starts: not a word in a commit message.
  const opens = /(?:^|[;&|(`\n]|\b(?:then|do|else)\s)\s*(?:(?:sudo|exec|command|nohup|env(?:\s+\w+=\S*)*)\s+)*open\s+([^;&|\n`]*)/g;
  for (const m of command.matchAll(opens)) {
    const args = m[1];
    const app =
      /(?:^|\s)-[A-Za-z]*a\s+["']?Simulator(?:\.app)?(?:[\s)"']|$)/.test(args) ||
      /Simulator\.app\b/.test(args) ||
      /(?:^|\s)-[A-Za-z]*b\s+["']?com\.apple\.iphonesimulator(?:[\s)"']|$)/i.test(args);
    if (app) return SIMULATOR_APP_REFUSAL;
  }
  return null;
}

const SIMULATOR_APP_REFUSAL =
  "afk refuses opening Simulator.app: its window comes to the front over whatever the user is typing in, " +
  "and nothing a session does needs it. Your simulator is your own, from the harness tool open_simulator, " +
  "which boots it headless and shows it in your session's screens, where the user can watch it and take control. " +
  'Drive it with `idb` and `xcrun simctl --set "$AFK_SIM_SET" …`, and look at it with `idb` screenshots, not a window.';

/**
 * Refuse an `idb` call that names one of the session's devices by `--udid`
 * but would reach another (AFK-627): the session's `IDB_COMPANION` wins over
 * `--udid`, so with two leases the tap lands on the newest, silently. A part
 * that names a socket with `--companion` is left alone, as is a udid that is
 * the device reached anyway, or no lease of the session's.
 */
export function simulatorUdidRefusal(sessionId: string, command: string): string | null {
  const leases = leasesOf(sessionId);
  if (leases.length < 2) return null;
  for (const part of command.split(/&&|\|\||[;|\n]/)) {
    if (!/\bidb\b/.test(part) || /--companion\b/.test(part)) continue;
    const named = /--udid[\s=]+["']?([0-9A-F-]{36})/i.exec(part)?.[1];
    if (!named) continue;
    const meant = leases.find((s) => s.udid.toUpperCase() === named.toUpperCase());
    const reached = leaseReached(leases, part);
    if (!meant || meant === reached) continue;
    return (
      `afk refuses this idb call: it names ${meant.name} (${meant.udid}) by --udid, but your IDB_COMPANION wins over --udid ` +
      `and it would reach your newest device, ${reached?.name ?? "another"}, instead. ` +
      `Reach a device by its udid with \`idb --companion ${deviceSocketPath(meant.udid)} …\`` +
      (meant.companion ? `, or by the socket of its lease, \`idb --companion ${meant.companion} …\`.` : ".")
    );
  }
  return null;
}

/** What one command did to the device, in the strip's words, with where it tapped. */
export function simulatorAct(command: string): { verb: string; tap?: { x: number; y: number }; app?: string } | null {
  const acts: { verb: string; tap?: { x: number; y: number }; app?: string; at: number }[] = [];
  const find = (re: RegExp, make: (m: RegExpExecArray) => (typeof acts)[number]) => {
    for (const m of command.matchAll(new RegExp(re, "g"))) acts.push(make(m as RegExpExecArray));
  };
  find(/\bidb\s+(?:[^|;&]*?\s)?ui\s+tap\b([^|;&]*)/, (m) => ({ verb: "tapped", tap: tapPoint(m[1]), at: m.index }));
  find(/\bidb\s+(?:[^|;&]*?\s)?ui\s+swipe\b/, (m) => ({ verb: "swiped", at: m.index }));
  find(/\bidb\s+(?:[^|;&]*?\s)?ui\s+(?:text|key|key-sequence)\b/, (m) => ({ verb: "typed", at: m.index }));
  find(/\bidb\s+(?:[^|;&]*?\s)?ui\s+button\b/, (m) => ({ verb: "pressed a button", at: m.index }));
  find(/\bidb\s+(?:[^|;&]*?\s)?launch\s+(?:-\S+\s+)*([A-Za-z0-9.-]+\.[A-Za-z0-9.-]+)/, (m) => ({ verb: "opened", app: m[1], at: m.index }));
  find(/\bsimctl\s+(?:--set\s+\S+\s+)?launch\s+(?:-\S+\s+)*\S+\s+([A-Za-z0-9.-]+\.[A-Za-z0-9.-]+)/, (m) => ({
    verb: "opened",
    app: m[1],
    at: m.index,
  }));
  if (acts.length === 0) return null;
  const last = acts.sort((a, b) => a.at - b.at)[acts.length - 1];
  return { verb: last.verb, ...(last.tap ? { tap: last.tap } : {}), ...(last.app ? { app: last.app } : {}) };
}

/** The options of `idb ui tap` that take a value, which is not a coordinate. */
const TAP_VALUE_OPTIONS = new Set(["--duration", "--udid", "--companion", "--companion-path", "--log"]);

/** The point an `idb ui tap`'s arguments name: its first two bare numbers, past its options and their values. */
function tapPoint(args: string): { x: number; y: number } | undefined {
  const tokens = args.trim().split(/\s+/);
  const numbers: number[] = [];
  for (let i = 0; i < tokens.length && numbers.length < 2; i++) {
    const t = tokens[i];
    if (t.startsWith("--")) {
      if (TAP_VALUE_OPTIONS.has(t)) i++;
      continue;
    }
    if (/^-?\d+(\.\d+)?$/.test(t)) numbers.push(Number(t));
  }
  return numbers.length === 2 ? { x: numbers[0], y: numbers[1] } : undefined;
}

/** The lease a part of a command reaches: the one whose socket it names, else the newest, as `IDB_COMPANION` does. */
function leaseReached(leases: SimState[], part: string): SimState | undefined {
  return (
    leases.find((s) => (s.companion && part.includes(s.companion)) || (UDID.test(s.udid) && part.includes(deviceSocketPath(s.udid)))) ??
    leases.at(-1)
  );
}

/**
 * Record a Bash call as the session's last act on the device it reached,
 * and ring a tap for whoever watches. Each part of a compound command goes
 * to the lease whose socket it names, else to the newest, which a bare
 * `idb` reaches whatever `--udid` it names (AFK-627: two tills in one command).
 */
export function noteSimulatorCommand(sessionId: string, command: string, at = new Date()): void {
  const leases = leasesOf(sessionId);
  const newest = leases.at(-1);
  if (!newest) return;
  const acted = new Map<SimState, NonNullable<ReturnType<typeof simulatorAct>>>();
  for (const part of command.split(/&&|\|\||[;|\n]/)) {
    const act = simulatorAct(part);
    if (!act) continue;
    acted.set(leaseReached(leases, part) ?? newest, act);
  }
  for (const [s, act] of acted) {
    if (act.app) s.app = act.app;
    s.lastAction = { verb: act.verb, at: at.toISOString() };
    if (act.tap) for (const tell of s.taps) tell(act.tap);
  }
}

/** "till" for `com.acme.shop.till`: the strip's name for an app. */
export function appLabel(bundleId: string | null): string | null {
  if (!bundleId) return null;
  const last = bundleId.split(".").pop();
  return last || bundleId;
}

// ---------------------------------------------------------------------------
// The companion's gRPC, through its lease's socket: the device's size, and the user's input.

type Grpc = typeof import("@grpc/grpc-js");
interface CompanionClient {
  describe(
    req: object,
    options: { deadline: number },
    cb: (err: Error | null, res?: { targetDescription?: { screenDimensions?: { widthPoints?: number; heightPoints?: number } } }) => void,
  ): void;
  hid(cb: (err: Error | null) => void): { write(event: object): void; end(): void };
  close(): void;
}

/**
 * Each lease socket's gRPC client. On globalThis, since the pty server's stream (instrumentation) makes one and the
 * simulator tool's and the Mac jobs route's closeSimulator drops it, bundled apart (AFK-3100, Verification standard 2.15).
 */
const clients = ((globalThis as unknown as { __afkSimClients?: Map<string, CompanionClient> }).__afkSimClients ??= new Map<string, CompanionClient>());

/** A gRPC client of a lease's companion, by the socket afk listens on for it. */
async function client(socket: string): Promise<CompanionClient> {
  const cached = clients.get(socket);
  if (cached) return cached;
  const grpc: Grpc = await import("@grpc/grpc-js");
  const loader = await import("@grpc/proto-loader");
  const def = loader.fromJSON(IDB_PROTO as unknown as Record<string, unknown>, { enums: String, longs: Number, defaults: true, oneofs: true });
  const idb = grpc.loadPackageDefinition(def).idb as unknown as {
    CompanionService: new (address: string, creds: ReturnType<Grpc["credentials"]["createInsecure"]>) => CompanionClient;
  };
  const made = new idb.CompanionService(`unix:${socket}`, grpc.credentials.createInsecure());
  clients.set(socket, made);
  return made;
}

function dropClient(socket: string): void {
  clients.get(socket)?.close();
  clients.delete(socket);
}

async function describeSize(address: string, ms: number): Promise<{ w: number; h: number }> {
  const c = await client(address);
  return new Promise((resolve, reject) =>
    c.describe({}, { deadline: Date.now() + ms }, (err, res) => {
      if (err) return reject(err);
      const dims = res?.targetDescription?.screenDimensions;
      resolve({ w: Number(dims?.widthPoints ?? 0), h: Number(dims?.heightPoints ?? 0) });
    }),
  );
}

/** HID keycodes for the keys that are not text (USB HID usage page 7, as idb uses). */
const SPECIAL_KEYCODES: Record<string, number> = {
  Enter: 40,
  Escape: 41,
  Backspace: 42,
  Tab: 43,
  ArrowRight: 79,
  ArrowLeft: 80,
  ArrowDown: 81,
  ArrowUp: 82,
  Delete: 76,
};

/** idb's own text map (`idb/common/hid.py`'s KEY_MAP): a character as a keycode, and whether it is shifted. */
export function charKey(ch: string): { code: number; shift: boolean } | null {
  if (ch >= "a" && ch <= "z") return { code: 4 + ch.charCodeAt(0) - 97, shift: false };
  if (ch >= "A" && ch <= "Z") return { code: 4 + ch.charCodeAt(0) - 65, shift: true };
  if (ch >= "1" && ch <= "9") return { code: 30 + ch.charCodeAt(0) - 49, shift: false };
  const plain: Record<string, number> = {
    "0": 39, "\n": 40, " ": 44, "-": 45, "=": 46, "[": 47, "]": 48, "\\": 49, ";": 51, "'": 52, "`": 53, ",": 54, ".": 55, "/": 56,
  };
  if (ch in plain) return { code: plain[ch], shift: false };
  const shifted: Record<string, number> = {
    "!": 30, "@": 31, "#": 32, $: 33, "%": 34, "^": 35, "&": 36, "*": 37, "(": 38, ")": 39,
    _: 45, "+": 46, "{": 47, "}": 48, "|": 49, ":": 51, '"': 52, "~": 53, "<": 54, ">": 55, "?": 56,
  };
  if (ch in shifted) return { code: shifted[ch], shift: true };
  return null;
}

const SHIFT = 225;
const press = (action: object, direction: "DOWN" | "UP") => ({ press: { action, direction } });
const key = (code: number, direction: "DOWN" | "UP") => press({ key: { keycode: code } }, direction);

/** The HID events one character becomes; none for a character the map lacks. */
function charEvents(ch: string): object[] {
  const k = charKey(ch);
  if (!k) return [];
  const tap = [key(k.code, "DOWN"), key(k.code, "UP")];
  return k.shift ? [key(SHIFT, "DOWN"), ...tap, key(SHIFT, "UP")] : tap;
}

/**
 * What a viewer sends a simulator, as the HID events it becomes, or null for
 * one that is not ours. Points are the device's, portrait: the view maps a
 * press on a turned picture back before it sends. Keys come as the browser's
 * screen sends them (`keyPress` in `screens-client.ts`): a key-down with text
 * types it, a special key presses its keycode, and every key-up is dropped.
 */
export function simInputEvents(input: unknown, size: { w: number; h: number }): object[] | null {
  if (!input || typeof input !== "object") return null;
  const m = input as Record<string, unknown>;
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);
  const inside = (x: number | null, y: number | null) =>
    x !== null && y !== null && x >= 0 && y >= 0 && (!size.w || x <= size.w) && (!size.h || y <= size.h);
  if (m.t === "tap") {
    const x = num(m.x);
    const y = num(m.y);
    if (!inside(x, y)) return null;
    const touch = { touch: { point: { x, y } } };
    return [press(touch, "DOWN"), press(touch, "UP")];
  }
  if (m.t === "swipe") {
    const [x1, y1, x2, y2] = [num(m.x1), num(m.y1), num(m.x2), num(m.y2)];
    if (!inside(x1, y1) || !inside(x2, y2)) return null;
    const duration = Math.min(2, Math.max(0.05, num(m.duration) ?? 0.3));
    return [{ swipe: { start: { x: x1, y: y1 }, end: { x: x2, y: y2 }, duration, delta: 10 } }];
  }
  if (m.t === "button") {
    if (m.button !== "HOME") return null;
    return [press({ button: { button: "HOME" } }, "DOWN"), press({ button: { button: "HOME" } }, "UP")];
  }
  if (m.t === "text") {
    if (typeof m.text !== "string" || m.text.length === 0 || m.text.length > 10_000) return null;
    return [...m.text].flatMap(charEvents);
  }
  if (m.t === "key") {
    if (m.type === "keyUp") return [];
    if (typeof m.key !== "string") return null;
    const special = SPECIAL_KEYCODES[m.key];
    if (special !== undefined) return [key(special, "DOWN"), key(special, "UP")];
    if (typeof m.text === "string" && m.text.length > 0 && m.text.length <= 4) return [...m.text].flatMap(charEvents);
    return [];
  }
  return null;
}

async function sendHid(address: string, events: object[]): Promise<void> {
  if (events.length === 0) return;
  const c = await client(address);
  await new Promise<void>((resolve, reject) => {
    const stream = c.hid((err) => (err ? reject(err) : resolve()));
    for (const e of events) stream.write(e);
    stream.end();
  });
}

// ---------------------------------------------------------------------------
// The picture.

/**
 * Split a byte stream of concatenated JPEGs into whole frames. A JPEG runs
 * from its SOI (FF D8) through its segments, each with a length, to its scan
 * (FF DA), whose entropy-coded data never holds FF D9 except as its end
 * (any FF there is stuffed as FF 00, or is a restart marker), so an EXIF
 * thumbnail before the scan cannot end the frame early.
 */
export class JpegSplitter {
  private buf: Buffer = Buffer.alloc(0);

  push(chunk: Buffer): Buffer[] {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    const frames: Buffer[] = [];
    for (;;) {
      const start = this.buf.indexOf(Buffer.from([0xff, 0xd8]));
      if (start < 0) {
        this.buf = Buffer.alloc(0);
        break;
      }
      const end = this.frameEnd(start);
      if (end < 0) {
        if (start > 0) this.buf = this.buf.subarray(start);
        break;
      }
      frames.push(Buffer.from(this.buf.subarray(start, end)));
      this.buf = this.buf.subarray(end);
    }
    return frames;
  }

  /** Where the frame starting at `start` ends (just past its EOI), or -1 while it is still arriving. */
  private frameEnd(start: number): number {
    const b = this.buf;
    let i = start + 2;
    while (i + 4 <= b.length) {
      if (b[i] !== 0xff) return -1;
      const marker = b[i + 1];
      if (marker === 0xd9) return i + 2;
      if (marker === 0xff) {
        i++;
        continue;
      }
      const len = b.readUInt16BE(i + 2);
      if (marker === 0xda) {
        const eoi = b.indexOf(Buffer.from([0xff, 0xd9]), i + 2 + len);
        return eoi < 0 ? -1 : eoi + 2;
      }
      i += 2 + len;
    }
    return -1;
  }
}

/** The socket a viewer holds, as far as the stream needs one: `screens.ts`'s `ViewerSocket`. */
export interface SimViewer {
  send(data: string | Buffer, opts?: { binary?: boolean }): void;
  close(): void;
  on(event: "message", listener: (data: Buffer | ArrayBuffer | Buffer[], isBinary: boolean) => void): void;
  on(event: "close" | "error", listener: () => void): void;
}

/** The socket a viewer holds, as far as the stream needs one: `screens.ts`'s `ViewerSocket`. */
export interface SimViewer {
  send(data: string | Buffer, opts?: { binary?: boolean }): void;
  close(): void;
  on(event: "message", listener: (data: Buffer | ArrayBuffer | Buffer[], isBinary: boolean) => void): void;
  on(event: "close" | "error", listener: () => void): void;
}

/** The frame scale: half the device's pixels, which AFK-612 measured at 15–30 fps on ~7 % of a core. */
const FRAME_SCALE = 0.5;

/**
 * Stream one of the session's simulators to a viewer for as long as its
 * socket is open, and its input back while `canDrive()` says the user has
 * control. The lease's Mac runs one `sim-video` per viewer and sends its
 * MJPEG to afk's side port; each frame goes on as binary JPEG after
 * `{type:"frame", w, h}` naming the device's size in points, portrait, so the
 * view can map a press back.
 */
export async function streamSimulator(sessionId: string, screenId: string, viewer: SimViewer, canDrive: () => boolean): Promise<void> {
  await hydrate(sessionId).catch(() => {});
  const state = leaseOfScreen(sessionId, screenId);
  const say = (message: object) => {
    try {
      viewer.send(JSON.stringify(message));
    } catch {
      // The viewer went between the frame and the write.
    }
  };
  if (!state || !state.macId) {
    say({ type: "gone" });
    viewer.close();
    return;
  }
  const viewerId = randomUUID();
  const coming = expectMacStream(viewerId, state.macId);
  const job = await getMacJob(state.leaseId);
  try {
    await askMac(
      state.macId,
      "stream",
      { viewerId, path: `/mac-stream/${viewerId}`, port: ptyPort(), udid: state.udid, set: (job?.result?.set as string | undefined) ?? null, scale: FRAME_SCALE },
      30_000,
    );
  } catch (e) {
    log.error("simulators", `could not stream session ${sessionId}'s simulator`, e);
    say({ type: "gone" });
    viewer.close();
    return;
  }
  let source: Awaited<typeof coming>;
  try {
    source = await coming;
  } catch {
    say({ type: "gone" });
    viewer.close();
    return;
  }
  const splitter = new JpegSplitter();
  source.on("message", (data: Buffer | ArrayBuffer | Buffer[], isBinary: boolean) => {
    if (!isBinary) return;
    const chunk = Buffer.isBuffer(data) ? data : Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data);
    for (const frame of splitter.push(chunk)) {
      say({ type: "frame", w: state.size.w, h: state.size.h });
      try {
        viewer.send(frame, { binary: true });
      } catch {
        // Same.
      }
    }
  });
  const tap = (at: { x: number; y: number }) => {
    // The user's own taps need no ring: they know where they tapped.
    if (!canDrive()) say({ type: "click", x: at.x, y: at.y });
  };
  state.taps.add(tap);
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    state.taps.delete(tap);
    state.streams.delete(close);
    try {
      source.close();
    } catch {
      // Gone already.
    }
    viewer.close();
  };
  state.streams.add(close);
  source.on("close", close);
  source.on("error", close);
  say({ type: "ready" });
  viewer.on("message", (data, isBinary) => {
    if (isBinary) return;
    // Watching is the default (Decided 2): input reaches the device only
    // while the user has control, checked here, not in the browser.
    if (!canDrive() || !state.companion) return;
    let input: unknown;
    try {
      input = JSON.parse(data.toString());
    } catch {
      return;
    }
    const events = simInputEvents(input, state.size);
    if (events) void sendHid(state.companion, events).catch((e) => log.error("simulators", `simulator input for ${sessionId}`, e));
  });
  viewer.on("close", close);
  viewer.on("error", close);
}

// ---------------------------------------------------------------------------
// A set's lifetime on its Mac.

/** How long a set may sit unused before it is deleted, where its session might still come back. */
export const SIM_SET_UNUSED_MS = 7 * 24 * 60 * 60_000;

/** Ask the session's runner to open or end a lease's page relay (AFK-11888, `sim-relay.ts`), where its runner is a live pod's. */
export async function askRunner(sessionId: string, ask: { lease: string; origin?: string; close?: boolean }): Promise<{ port?: number; error?: string }> {
  const { liveLink } = await import("./runner-link");
  const link = liveLink(sessionId);
  if (!link?.pull) return { error: "your runner is not a pod's, so nothing can relay a page to your simulator" };
  return link.pageRelay(ask);
}

/**
 * End the lease's relay in the session's pod, where it has one; nothing
 * where its runner has gone. Its callers don't await it, so it catches
 * everything and logs it.
 */
export async function endPageRelay(sessionId: string, leaseId: string, runner = askRunner): Promise<void> {
  try {
    const job = await getMacJob(leaseId);
    if (job && relayOf(job)) await runner(sessionId, { lease: leaseId, close: true });
  } catch (e) {
    log.warn("simulators", `lease ${leaseId}'s page relay: ${(e as Error).message}`);
  }
}
