import { randomBytes, randomUUID } from "node:crypto";
import { connect, type Socket } from "node:net";
import type { WebSocket } from "ws";
import { log } from "../log";
import { readReachPort, reachOf, SESSION_SERVICE } from "./job-reach";

/**
 * Services beside a Mac check (AFK-910): AFK-681's tunnel turned round. The
 * lander runs a `where: mac` check's services on afk's side and registers
 * where each port is published here. The job's spec carries the forward's
 * id and what it may reach, by service and port. The Mac's agent listens on
 * its own loopback, on ports it picks for that job alone. For each
 * connection to one, it dials afk's side port at
 * `/mac-forward/<id>/<service>/<port>` with its Mac's token, and afk connects
 * the socket to the published port.
 *
 * Only a registered port is reached, only by the Mac running the job, and
 * only until the lander closes the forward, so nothing holding a Mac's token
 * can name an address on afk's side.
 *
 * A session's own job reaches the session's machine the same way (AFK-896):
 * the forward's id is the job's, its service is `session`, and its ports are
 * the ones the session named, a test's `reach` or a lease's (`reachFromLease`).
 * Nothing is held in memory for it, so it outlives afk restarting while a
 * lease is up.
 *
 * A session in a cell's pod (AFK-1157) is not on afk's machine: for each
 * connection afk asks the pod's runner over its inbox to connect to the
 * port on its pod's loopback and dial a websocket back to the side port
 * (`/ws/runner/<session>/fwd/<stream>`), and joins it to the Mac's. On a hub
 * a session's port is never afk's own loopback.
 *
 * A Mac check's services on a hub (AFK-3650) run in a held pod in the cell
 * serving the product's client, so their targets name that pod rather than
 * an address: for each connection afk asks the cell to connect to the pod
 * on that port and dial a pipe back (`check-service`, `openCellPipe` in
 * `env-agent.ts`).
 */

/** Where a service's port is published on afk's side, as `docker port` says. */
export interface ForwardTarget {
  service: string;
  port: number;
  host: string;
  hostPort: number;
  /** The session whose own port it is (AFK-896), where its machine may be a pod's. */
  sessionId?: string;
  /** The held pod in a cell that serves it (AFK-3650), whose agent pipes each connection. */
  cell?: { cellId: string; clientId: string; pod: string };
}

interface Forward {
  /** The Mac job it serves, once submitted: only its Mac is let through. */
  jobId: string | null;
  targets: ForwardTarget[];
  sockets: Set<{ destroy(): void }>;
}

export { readReachPort, reachOf, SESSION_SERVICE };

const g = globalThis as unknown as { __afkMacForwards?: Map<string, Forward> };
const forwards = (g.__afkMacForwards ??= new Map<string, Forward>());

/**
 * Where a session's machine is, as afk reaches it, for a session on afk's
 * own machine: its loopback. A session in a pod is reached through its
 * runner instead ({@link openPodForward}).
 */
const SESSION_HOST = "127.0.0.1";

/** How long afk keeps trying a published port: Colima's port forward can lag a new container by a few seconds. */
const CONNECT_TRIES = 10;

/** Open a forward for a check's services; the lander closes it when the job ends. */
export function openForward(targets: ForwardTarget[]): string {
  const id = randomUUID();
  forwards.set(id, { jobId: null, targets, sockets: new Set() });
  return id;
}

/** Name the job a forward serves, once it is submitted. */
export function bindForward(id: string, jobId: string): void {
  const f = forwards.get(id);
  if (f) f.jobId = jobId;
}

/** Close a forward and every connection through it. */
export function closeForward(id: string): void {
  const f = forwards.get(id);
  if (!f) return;
  forwards.delete(id);
  for (const s of f.sockets) s.destroy();
}

/** What the job's spec carries: each service and its ports, never where they are. */
export function forwardSpec(id: string, targets: ForwardTarget[]): { id: string; services: { name: string; ports: number[] }[] } {
  const services = new Map<string, number[]>();
  for (const t of targets) services.set(t.service, [...(services.get(t.service) ?? []), t.port]);
  return { id, services: [...services].map(([name, ports]) => ({ name, ports })) };
}

/**
 * The target a Mac may reach through a forward, or why not. `jobOf` reads
 * the job from the store: the Mac must be the one running it.
 */
export async function forwardTarget(
  id: string,
  service: string,
  port: number,
  macId: string,
  jobOf: (jobId: string) => Promise<{ macId: string | null; state: string; sessionId?: string | null; spec?: Record<string, unknown>; result?: Record<string, unknown> | null } | null>,
): Promise<ForwardTarget | string> {
  const f = forwards.get(id);
  if (!f && service === SESSION_SERVICE) return sessionTarget(id, port, macId, jobOf);
  if (!f || !f.jobId) return "no such forward";
  const job = await jobOf(f.jobId);
  if (!job || job.macId !== macId || job.state !== "running") return "the forward's job is not running on this Mac";
  const t = f.targets.find((x) => x.service === service && x.port === port);
  return t ?? `the forward reaches no ${service}:${port}`;
}

/** A port on the session's machine, for a job of that session's running or leased on this Mac (AFK-896). */
async function sessionTarget(
  jobId: string,
  port: number,
  macId: string,
  jobOf: Parameters<typeof forwardTarget>[4],
): Promise<ForwardTarget | string> {
  const job = await jobOf(jobId);
  if (!job || !job.sessionId) return "no such forward";
  if (job.macId !== macId || (job.state !== "running" && job.state !== "leased")) return "the forward's job is not running on this Mac";
  if (!reachOf(job).includes(port)) return `the job reaches no ${SESSION_SERVICE}:${port}: name it in reach`;
  return { service: SESSION_SERVICE, port, host: SESSION_HOST, hostPort: port, sessionId: job.sessionId };
}

/** How long a pod's runner has to dial a connection's pipe back. */
const PIPE_WAIT_MS = 15_000;

/** Pipes asked of pods' runners and not yet arrived, by stream (AFK-1157). */
const gp = globalThis as unknown as { __afkPodForwardPipes?: Map<string, { sessionId: string; arrive: (ws: WebSocket | null) => void }> };
const pipes = (gp.__afkPodForwardPipes ??= new Map());

/**
 * Where a session's port is (AFK-1157): `pod` where its runner is a live
 * pod's, or why not. Every session that reaches a Mac is in a cell
 * (AFK-2282), so one with no live pod is unreachable, never afk's own
 * loopback.
 */
async function sessionMachine(sessionId: string): Promise<"pod" | string> {
  const { liveLink } = await import("../runner-link");
  return liveLink(sessionId)?.pull ? "pod" : "the session's runner is not up";
}

/**
 * One connection to a port of a pod's session (AFK-1157): its runner is
 * asked through its inbox, and the pipe it dials to the side port is handed
 * back by {@link acceptPodForward}. Null, with why, where the runner isn't a
 * live pod's, nothing answered on the port, or no pipe came in time.
 */
export async function openPodForward(sessionId: string, port: number, waitMs = PIPE_WAIT_MS): Promise<WebSocket | string> {
  const { liveLink } = await import("../runner-link");
  const link = liveLink(sessionId);
  if (!link?.pull) return "the session's runner is not a pod's";
  const stream = randomBytes(18).toString("base64url");
  let timer: ReturnType<typeof setTimeout> | undefined;
  const arrived = new Promise<WebSocket | null>((resolve) => {
    pipes.set(stream, { sessionId, arrive: resolve });
    timer = setTimeout(() => resolve(null), waitMs);
    timer.unref?.();
  });
  const asked = await link.openForward(stream, port).catch((e: unknown) => ({ error: e instanceof Error ? e.message : String(e) }));
  if (asked.error) pipes.get(stream)?.arrive(null);
  const ws = await arrived;
  clearTimeout(timer);
  pipes.delete(stream);
  return ws ?? asked.error ?? "the pod's pipe did not come";
}

/**
 * A pod's runner's pipe for one connection, arrived at the side port
 * (AFK-1157): handed to the Mac connection waiting on its stream, where the
 * stream is this session's. Anything else is closed: a pipe nobody asked
 * for, or one that came too late.
 */
export function acceptPodForward(sessionId: string, stream: string, ws: WebSocket): boolean {
  const waiting = pipes.get(stream);
  if (!waiting || waiting.sessionId !== sessionId) {
    ws.close(4404, "no connection is waiting on that stream");
    return false;
  }
  pipes.delete(stream);
  waiting.arrive(ws);
  return true;
}

function dial(t: ForwardTarget): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const s = connect({ host: t.host, port: t.hostPort });
    s.once("connect", () => resolve(s));
    s.once("error", reject);
  });
}

/** Take a Mac's socket for one connection through a forward, and pass bytes both ways. */
export async function acceptForward(id: string, service: string, port: number, macId: string, ws: WebSocket): Promise<void> {
  // What the Mac's side says before the service's socket is up waits. Held
  // from the first moment: the agent sends what its client said as soon as
  // the socket opens, and a message with no listener is lost.
  const early: Buffer[] = [];
  const toBuffer = (data: Buffer | ArrayBuffer | Buffer[]) => (Buffer.isBuffer(data) ? data : Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data));
  const hold = (data: Buffer | ArrayBuffer | Buffer[]) => early.push(toBuffer(data));
  ws.on("message", hold);
  // A Do's environment's agent (AFK-1683) reaches its environment's door, which the hub picks from its job.
  const envAgent = await import("./env-agent");
  if (service === envAgent.ENV_DOOR_SERVICE) return envAgent.joinEnvironmentDoor(id, port, macId, ws, early, hold, toBuffer);
  const { getMacJob } = await import("../store/bound/macs");
  const t = await forwardTarget(id, service, port, macId, getMacJob);
  if (typeof t === "string") {
    log.warn("mac-service", `forward ${id.slice(0, 8)} refused ${service}:${port} to Mac ${macId}: ${t}`);
    ws.close(4004, t);
    return;
  }
  if (t.cell) return joinHeldService(id, t, ws, early, hold, toBuffer);
  const machine = t.sessionId ? await sessionMachine(t.sessionId) : "loopback";
  if (machine === "pod") return joinPod(t.sessionId!, port, ws, early, hold, toBuffer);
  if (machine !== "loopback") {
    log.warn("mac-service", `session ${t.sessionId}'s port ${port} refused to Mac ${macId}: ${machine}`);
    ws.close(4005, machine);
    return;
  }
  let sock: Socket | null = null;
  for (let i = 0; i < CONNECT_TRIES && !sock; i++) {
    sock = await dial(t).catch(() => null);
    if (!sock) await new Promise((r) => setTimeout(r, 500));
  }
  // A session's job holds nothing here (AFK-896): its sockets close with their ends.
  const f = forwards.get(id) ?? (service === SESSION_SERVICE ? { jobId: id, targets: [], sockets: new Set<{ destroy(): void }>() } : undefined);
  if (!sock || !f) {
    sock?.destroy();
    log.warn("mac-service", `forward ${id.slice(0, 8)}: ${sock ? "closed while connecting" : `${service}:${port} did not answer on ${t.host}:${t.hostPort}`}`);
    ws.close(4005, sock ? "the forward closed" : `${service}:${port} did not answer on ${t.host}:${t.hostPort}`);
    return;
  }
  f.sockets.add(sock);
  ws.off("message", hold);
  for (const d of early.splice(0)) sock.write(d);
  ws.on("message", (data: Buffer | ArrayBuffer | Buffer[]) => sock.write(toBuffer(data)));
  sock.on("data", (d: Buffer) => ws.send(d, { binary: true }));
  const end = () => {
    f.sockets.delete(sock);
    sock.destroy();
    try {
      ws.close();
    } catch {
      // Gone already.
    }
  };
  ws.on("close", end);
  ws.on("error", end);
  sock.on("close", end);
  sock.on("error", end);
}

/**
 * Join a Mac's connection to a service of a Mac check's held pod (AFK-3650):
 * the cell is asked to connect to the pod on that port and pipe it back.
 * The pipe is the forward's, so it closes with it.
 */
async function joinHeldService(
  id: string,
  t: ForwardTarget,
  ws: WebSocket,
  early: Buffer[],
  hold: (data: Buffer | ArrayBuffer | Buffer[]) => void,
  toBuffer: (data: Buffer | ArrayBuffer | Buffer[]) => Buffer,
): Promise<void> {
  const { joinCellPipe, openCellPipe } = await import("./env-agent");
  const cell = t.cell!;
  const sock = await openCellPipe(cell.cellId, (stream) => ({ action: "check-service", args: { clientId: cell.clientId, name: cell.pod, port: t.port, stream } }));
  const f = forwards.get(id);
  if (typeof sock === "string" || !f) {
    if (typeof sock !== "string") sock.destroy();
    const why = typeof sock === "string" ? `${t.service}:${t.port} did not answer in its cell: ${sock}` : "the forward closed";
    log.warn("mac-service", `forward ${id.slice(0, 8)}: ${why}`);
    ws.close(4005, why.slice(0, 120));
    return;
  }
  if (!joinCellPipe(ws, sock, early, hold, toBuffer)) return;
  f.sockets.add(sock);
  sock.on("close", () => f.sockets.delete(sock));
}

/** Join a Mac's connection to the pipe a pod's runner dials for it (AFK-1157), message for message. */
async function joinPod(
  sessionId: string,
  port: number,
  ws: WebSocket,
  early: Buffer[],
  hold: (data: Buffer | ArrayBuffer | Buffer[]) => void,
  toBuffer: (data: Buffer | ArrayBuffer | Buffer[]) => Buffer,
): Promise<void> {
  const pod = await openPodForward(sessionId, port);
  if (typeof pod === "string") {
    log.warn("mac-service", `session ${sessionId}'s port ${port} did not answer in its pod: ${pod}`);
    ws.close(4005, pod.slice(0, 120));
    return;
  }
  // The Mac's side may have gone while the pod's pipe came.
  if (ws.readyState !== ws.OPEN) return void pod.close();
  ws.off("message", hold);
  for (const d of early.splice(0)) pod.send(d, { binary: true });
  ws.on("message", (data: Buffer | ArrayBuffer | Buffer[]) => pod.send(toBuffer(data), { binary: true }));
  pod.on("message", (data: Buffer | ArrayBuffer | Buffer[]) => ws.send(toBuffer(data), { binary: true }));
  const end = () => {
    for (const s of [ws, pod]) {
      try {
        s.close();
      } catch {
        // Gone already.
      }
    }
  };
  ws.on("close", end);
  ws.on("error", end);
  pod.on("close", end);
  pod.on("error", end);
}
