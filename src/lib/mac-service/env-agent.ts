import { createHash, randomBytes } from "node:crypto";
import type { Duplex } from "node:stream";
import type { WebSocket } from "ws";
import { getEnvironment } from "../store/bound/environments";
import { getMacJob, liveMacJobs } from "../store/bound/macs";
import { listProducts } from "../store/bound/products";
import type { Product } from "../domain/products";
import { DOOR_CA_KEY, DOOR_KEY } from "../environment-report";
import { environmentNames, environmentUrl } from "../environments/declared";
import { environmentReport } from "../environments/deploy";
import type { EnvironmentName } from "../environments/spec";
import { ptyPort } from "../pty-state";
import { stopJob, submit } from "./coordinator";
import { askCell } from "../cells/ask";
import type { CellCommand } from "../cells/types";
import type { EnvAgentSpec, MacJob } from "./types";
import { log } from "../log";

/**
 * A Do's own environment's Mac agent (AFK-1683): the branch's agent in a
 * throwaway VM on a VM host, joined to the Do's own environment and to no
 * other board, until that environment goes.
 *
 * A Do asks for it with `mac: true` on `own_environment`, or on `pinned_copy`
 * (AFK-5508): its environment is a copy of its own, a hub at the branch's head or
 * the commit it pinned, so the agent it serves at
 * `/api/macs/agent-source` is the branch's, and a push redeployed there
 * reaches the VM by the agent's own update. The job is an `agent` on the Do's
 * own board, placed on a Mac holding the VM role and offering a VM image:
 *
 * - **The join code** is minted by this hub as it hands the job over, signed
 *   with its environment key for that environment's host alone, an hour and
 *   one use (`mintEnvironmentJoinCode`, on Laurence's card of 25 Oct 2026).
 *   It is never stored.
 * - **The door** is the environment's machines door, a ClusterIP in its own
 *   cluster that nothing outside reaches. The environment reports its name
 *   and its CA's certificate (`environment-report.ts`), and the VM reaches it
 *   by its host's forward: each connection goes up the Mac's own side-port
 *   channel (`/mac-forward/<job>/environment/8443`), and this hub asks the
 *   cell serving the environment to connect it to that door and dial back
 *   (`env-door`, at {@link ENV_DOOR_PATH}). TLS is the VM's and the door's,
 *   end to end. This hub, never the Mac or the VM, picks the far end, from
 *   the job it holds, and only while that job runs on that Mac: the reach
 *   Laurence's card of 25 Oct 2026 allowed a Mac's token.
 * - **A push** redeploys the copy in place, and the agent in the VM stays
 *   joined: a `do-*` copy's home is an emptyDir, but the key it signs Macs'
 *   tokens with comes from a Secret its chart keeps (AFK-9659,
 *   `afk-integration-home-keys`). Where the copy refuses the agent anyway (made
 *   again, or its Mac forgotten), the newest line of the job's log is that
 *   refusal, which the VM's agent writes again at every poll; the next
 *   `mac: true` stops that job, freeing the host's build slot, and places a
 *   new one ({@link refusedAgent}).
 * - **It ends** with the copy (`endCopy`), or with `remove` or `end`.
 */

/** The service a Do's environment's door is reached as, through the job's forward. */
export const ENV_DOOR_SERVICE = "environment";
/** The door's port, which nginx listens on in the environment (`deploy/integration/chart`). */
export const ENV_DOOR_PORT = 8443;
export { ENV_DOOR_PATH } from "./env-door-path";
/** The roles the agent in the VM names: no VM can nest a VM, so its builds run in its own VM, as itself. */
export const ENV_AGENT_ROLES = ["vm", "simulator"];

/** This environment's agent jobs still queued or running. */
async function liveAgentsOf(product: Pick<Product, "slug">, env: string): Promise<MacJob[]> {
  return (await liveMacJobs()).filter((j) => {
    if (j.kind !== "agent") return false;
    const e = (j.spec as unknown as EnvAgentSpec).environment;
    return e?.product === product.slug && e.name === env;
  });
}

/**
 * The words a board refuses a Mac's token with (`byToken` in `sign-in.ts`),
 * as the proxy wraps them and the agent's `loop` logs them
 * (`coordinator: <route>: 403 afk refused this request: <these>.`).
 * `mac-refusal-words.test.ts` runs all three on a refused token and reads
 * the line with {@link refusedAgent}, so a change to any of them fails there.
 */
export const MAC_REFUSED = "that token is no Mac's in afk's pool";

/**
 * Whether an agent job's copy refuses its agent (AFK-9659): the newest line
 * of its log is the copy's refusal of its token. A refused agent writes it
 * again at every poll, so a refusal with lines after it is one it got past.
 */
export function refusedAgent(job: Pick<MacJob, "log">): boolean {
  const newest = (job.log ?? "").trimEnd().split("\n").at(-1) ?? "";
  return newest.includes(`403 afk refused this request: ${MAC_REFUSED}`);
}

/** A copy's Mac agent, and the job it replaced where its copy refused that one's agent. */
export type EnvironmentAgent = MacJob & { replaced?: { job: string; why: string } };

/**
 * A Do's copy's Mac agent: the newest one queued or running that isn't
 * being stopped, or a new one. One its copy refuses (`refusedAgent`) is
 * stopped and replaced, and the answer names it. Its environment must be
 * deployed, and must report its door, which an environment at a commit
 * before AFK-1683 does not.
 */
export async function openEnvironmentAgent(product: Product, env: EnvironmentName, sessionId: string): Promise<EnvironmentAgent> {
  // Oldest first; one whose stop is asked is going, and is never handed back or stopped again.
  const live = (await liveAgentsOf(product, env)).filter((j) => !j.stopRequestedAt).at(-1);
  let replaced: EnvironmentAgent["replaced"];
  if (live && !refusedAgent(live)) return live;
  if (live) {
    await stopJob(live.id);
    replaced = { job: live.id, why: `${env} refused its agent (${MAC_REFUSED}), so it was stopped and a new one placed` };
    log.warn("mac-service", `${env}'s Mac agent ${live.id.slice(0, 8)} is refused by its copy (${MAC_REFUSED}): stopped, and a new one placed`);
  }
  const row = await getEnvironment(product.id, env);
  if (row?.state !== "deployed") throw new Error(`${env} isn't deployed yet: its Mac agent joins it once it is`);
  const report = await environmentReport(product, env);
  const door = report?.[DOOR_KEY];
  const ca = report?.[DOOR_CA_KEY];
  if (!door || !ca) throw new Error(`${env} reports no machines door yet: it writes one within a minute of booting at a commit that carries AFK-1683, so call own_environment again shortly`);
  const spec: EnvAgentSpec = {
    environment: { product: product.slug, name: env, host: new URL(await environmentUrl(product, env)).hostname, door, ca },
    roles: ENV_AGENT_ROLES,
    port: ptyPort(),
  };
  const job = await submit({ kind: "agent", sessionId, label: `Mac agent · ${env}`, needs: {}, spec });
  return replaced ? { ...job, replaced } : job;
}

/** Stop a copy's Mac agent, whose VM its Mac then deletes. How many were stopped. */
export async function closeEnvironmentAgents(product: Pick<Product, "slug">, env: string): Promise<number> {
  const live = await liveAgentsOf(product, env);
  for (const job of live) await stopJob(job.id);
  return live.length;
}

/** Where a door's pipe goes: the cell serving the environment, and the environment as it names it. */
export interface EnvironmentDoor {
  cellId: string;
  clientId: string;
  product: string;
  env: string;
}

/**
 * The door a Mac may reach through its job's forward, or why not: the job's
 * own environment's, where the job is an `agent` running on that very Mac,
 * and the port is the door's.
 */
export async function environmentDoorOf(jobId: string, port: number, macId: string, jobOf = getMacJob, products = listProducts): Promise<EnvironmentDoor | string> {
  const job = await jobOf(jobId);
  if (!job || job.kind !== "agent") return "no such forward";
  if (job.macId !== macId || job.state !== "running") return "the forward's job is not running on this Mac";
  if (port !== ENV_DOOR_PORT) return `the forward reaches no ${ENV_DOOR_SERVICE}:${port}`;
  const e = (job.spec as unknown as EnvAgentSpec).environment;
  const product = (await products()).find((p) => p.slug === e?.product);
  if (!product) return "the job's product is gone";
  const names = environmentNames(product, e.name);
  if (names?.place.kind !== "cell") return `${e.name} runs in no cell`;
  return { cellId: names.place.cellId, clientId: product.clientId, product: product.slug, env: e.name };
}

/*
 * A cell's agent's pipe for one connection a Mac makes through its job's
 * forward, to something only that cell reaches: a Do's environment's door
 * (AFK-1683) or a service of a Mac check's held pod
 * (AFK-3650). The hub asks the cell a task naming a fresh stream; the agent
 * connects to the far end it picks itself and dials back to the hub's side
 * port at `ENV_DOOR_PATH/<stream>` with its own certificate and token, and
 * the socket that arrives is joined to the Mac's.
 */

/** How long a cell's agent has to dial a pipe back. */
const PIPE_WAIT_MS = 15_000;

/** Pipes asked of cells and not yet arrived, by stream. */
const g = globalThis as unknown as { __afkEnvDoorPipes?: Map<string, { cellId: string; arrive: (s: Duplex | null) => void }> };
const pipes = (g.__afkEnvDoorPipes ??= new Map());

/**
 * One connection piped from a cell: `task` asks it of the cell, on `stream`,
 * and the socket its agent dials is handed back by {@link acceptCellPipe}.
 * Why not, where the cell refused or no pipe came in time.
 */
export async function openCellPipe(cellId: string, task: (stream: string) => Pick<CellCommand, "action" | "args">, waitMs = PIPE_WAIT_MS): Promise<Duplex | string> {
  const stream = randomBytes(18).toString("base64url");
  let timer: ReturnType<typeof setTimeout> | undefined;
  const arrived = new Promise<Duplex | null>((resolve) => {
    pipes.set(stream, { cellId, arrive: resolve });
    timer = setTimeout(() => resolve(null), waitMs);
    timer.unref?.();
  });
  let refused: string | null = null;
  void askCell(cellId, task(stream) as Parameters<typeof askCell>[1], waitMs).catch((e: unknown) => {
    refused = e instanceof Error ? e.message : String(e);
    pipes.get(stream)?.arrive(null);
  });
  const sock = await arrived;
  clearTimeout(timer);
  pipes.delete(stream);
  return sock ?? refused ?? "the cell's pipe did not come";
}

/** The accept key a websocket's 101 answers its key with (RFC 6455). */
export function upgradeAccept(key: string): string {
  return createHash("sha1").update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
}

/**
 * A cell's agent's pipe for one connection, arrived at the side port:
 * handed to the Mac connection waiting on its stream, where that stream was
 * asked of this very cell. Anything else is refused.
 *
 * The cell's agent holds node's modules alone, so it speaks no websocket
 * frames. It asks for a websocket upgrade, which every door between passes,
 * and after the 101 both ends treat the connection as raw bytes: the door's
 * proxies carry an upgraded connection unread.
 */
export function acceptCellPipe(cellId: string, stream: string, key: string, socket: Duplex, head: Buffer): boolean {
  const waiting = pipes.get(stream);
  if (!waiting || waiting.cellId !== cellId || !key) {
    socket.end("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
    return false;
  }
  pipes.delete(stream);
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${upgradeAccept(key)}\r\n\r\n`);
  if (head.length) socket.unshift(head);
  waiting.arrive(socket);
  return true;
}

/**
 * Join a Mac's connection through its job's forward to a cell's pipe, bytes
 * both ways, what the Mac's side said before the pipe came held and sent
 * first. False where the Mac's side had gone meanwhile, and the pipe is
 * closed.
 */
export function joinCellPipe(
  ws: WebSocket,
  sock: Duplex,
  early: Buffer[],
  hold: (data: Buffer | ArrayBuffer | Buffer[]) => void,
  toBuffer: (data: Buffer | ArrayBuffer | Buffer[]) => Buffer,
): boolean {
  if (ws.readyState !== ws.OPEN) {
    sock.destroy();
    return false;
  }
  ws.off("message", hold);
  for (const d of early.splice(0)) sock.write(d);
  ws.on("message", (data: Buffer | ArrayBuffer | Buffer[]) => sock.write(toBuffer(data)));
  sock.on("data", (d: Buffer) => ws.send(d, { binary: true }));
  const end = () => {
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
  return true;
}

/**
 * One connection to an environment's door: its cell is asked to connect to
 * the door and dial back ({@link openCellPipe}). Why not, where the cell refused
 * or no pipe came in time.
 */
export async function openEnvironmentDoor(door: EnvironmentDoor): Promise<Duplex | string> {
  const sock = await openCellPipe(door.cellId, (stream) => ({ action: "env-door", args: { clientId: door.clientId, product: door.product, env: door.env, virtual: true, stream } }));
  return sock === "the cell's pipe did not come" ? "the cell's pipe to the door did not come" : sock;
}

/**
 * Join a Mac's connection through its job's forward to its environment's
 * door: the cell's pipe asked, then bytes both ways, what the Mac's side said
 * before it came held and sent first.
 */
export async function joinEnvironmentDoor(
  jobId: string,
  port: number,
  macId: string,
  ws: WebSocket,
  early: Buffer[],
  hold: (data: Buffer | ArrayBuffer | Buffer[]) => void,
  toBuffer: (data: Buffer | ArrayBuffer | Buffer[]) => Buffer,
): Promise<void> {
  const door = await environmentDoorOf(jobId, port, macId);
  if (typeof door === "string") {
    log.warn("mac-service", `forward ${jobId.slice(0, 8)} refused ${ENV_DOOR_SERVICE}:${port} to Mac ${macId}: ${door}`);
    ws.close(4004, door.slice(0, 120));
    return;
  }
  const sock = await openEnvironmentDoor(door);
  if (typeof sock === "string") {
    log.warn("mac-service", `${door.env}'s machines door did not answer for Mac ${macId}: ${sock}`);
    ws.close(4005, sock.slice(0, 120));
    return;
  }
  joinCellPipe(ws, sock, early, hold, toBuffer);
}
