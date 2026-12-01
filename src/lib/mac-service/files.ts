import { randomUUID } from "node:crypto";
import path from "node:path";
import type { WebSocket } from "ws";
import { ptyPort } from "../pty-state";
import { quietStream } from "../quiet-stream";
import { askMac } from "./coordinator";
import { expectMacStream, idleBound, STREAM_IDLE_MS } from "./streams";
import { leaseUp, type MacJob } from "./types";

/**
 * What leaves a Mac (AFK-695): a build's app, a test's result bundle, a
 * build's or test's whole log (AFK-8995), a
 * journey run's report (AFK-1858), a recording as its job composed it
 * (AFK-3651), a lease's Xcode's lib_TestingInterop.dylib. Nothing is kept on afk's side.
 * The Mac that holds it is asked to `send` it over the side port, the same
 * `/mac-stream` socket a tunnel takes (AFK-681), and afk passes the bytes on:
 * to the session that fetches it, or to the lease's Mac, which `receive`s an
 * app and installs it. Every Mac goes this way, afk's own included, so the
 * one Mac in the pool proves the path a remote one takes.
 *
 * The agent finds each file from the job and what is asked for, never from a
 * path afk names, so nothing holding afk's side of a Mac's channel can read
 * any other file on it.
 */

export type JobFile = "app" | "xcresult" | "report" | "composed" | "log" | "testing-interop";

export const JOB_FILES: JobFile[] = ["app", "xcresult", "report", "composed", "log", "testing-interop"];

/** How long a Mac may take to start sending: a poll's round trip, and its dial back. */
export const SEND_UP_MS = 60_000;
/** How long an install may take once its app has arrived. */
const INSTALL_MS = 10 * 60_000;

/** What a job has to fetch, and what it is called when it arrives: a directory comes as a gzipped tar. */
export function jobFile(job: MacJob, what: JobFile): { name: string; contentType: string } {
  if (what === "app") {
    if (job.kind !== "build" || typeof job.result?.app !== "string") throw new Error(`job ${job.id} is not a build that made an app`);
    return { name: `${path.basename(job.result.app)}.tar.gz`, contentType: "application/gzip" };
  }
  if (what === "xcresult") {
    if (job.kind !== "test" || !job.result?.xcresult) throw new Error(`job ${job.id} is not a test with a result bundle`);
    return { name: `${job.id}.xcresult.tar.gz`, contentType: "application/gzip" };
  }
  if (what === "report") {
    if (job.kind !== "test" || job.result?.report !== true) throw new Error(`job ${job.id} is not a journey run that kept a report`);
    return { name: `${job.id}.report`, contentType: "application/octet-stream" };
  }
  if (what === "log") {
    // The whole log, kept on its Mac as its result bundle is (AFK-8995): the job's row holds only its tail (`JOB_LOG_TAIL`).
    if (job.kind !== "build" && job.kind !== "test") throw new Error(`job ${job.id} is not a build or a test, which keep a log`);
    return { name: `${job.id}.log`, contentType: "text/plain; charset=utf-8" };
  }
  if (what === "composed") {
    if (job.kind !== "test" || job.result?.composed !== true) throw new Error(`job ${job.id} is not a journey run that composed a recording`);
    return { name: `${job.id}.composed`, contentType: "application/octet-stream" };
  }
  if (job.kind !== "simulator" || !leaseUp(job)) throw new Error(`job ${job.id} is not a simulator lease that is up`);
  return { name: "lib_TestingInterop.dylib", contentType: "application/octet-stream" };
}

/**
 * Ask a Mac to send one of a job's files, and take its socket the moment it
 * arrives: what it sends first must not be lost waiting for the task's
 * answer. The send's own answer is returned too, since a refusal (no such
 * file) comes that way, before any socket.
 */
async function sending(job: MacJob, what: JobFile): Promise<{ ws: WebSocket; sent: Promise<unknown> }> {
  if (!job.macId) throw new Error(`job ${job.id} has no Mac`);
  const id = randomUUID();
  const coming = expectMacStream(id, job.macId, SEND_UP_MS);
  coming.catch(() => {});
  const sent = askMac(job.macId, "send", { jobId: job.id, what, path: `/mac-stream/${id}`, port: ptyPort() }, SEND_UP_MS);
  sent.catch(() => {});
  const ws = await Promise.race([coming, sent.then(() => coming)]);
  return { ws, sent };
}

function bytes(data: Buffer | ArrayBuffer | Buffer[]): Buffer {
  return Buffer.isBuffer(data) ? data : Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data);
}

/**
 * One of a job's files as a stream, from whichever Mac holds it. A send that breaks off errors the
 * stream, so a fetch never reads short as whole, and so does one whose Mac sends nothing for
 * `STREAM_IDLE_MS` (AFK-8181), so a stalled send ends in afk's words before any hop's idle bound.
 */
export async function fetchJobFile(job: MacJob, what: JobFile): Promise<{ name: string; contentType: string; body: ReadableStream<Uint8Array> }> {
  const { name, contentType } = jobFile(job, what);
  const { ws } = await sending(job, what);
  const body = quietStream({
    start(sink) {
      idleBound(ws, STREAM_IDLE_MS, () => {
        sink.error(new Error(`the Mac sent nothing of ${what} for ${STREAM_IDLE_MS / 1000} s`));
        ws.close();
      });
      ws.on("message", (data: Buffer | ArrayBuffer | Buffer[]) => sink.enqueue(new Uint8Array(bytes(data))));
      ws.on("close", (code: number, reason: Buffer) => {
        if (code === 1000) sink.close();
        else sink.error(new Error(`the Mac stopped sending ${what}: ${reason.toString() || code}`));
      });
      ws.on("error", (e: Error) => sink.error(e));
    },
    cancel() {
      ws.close();
    },
  });
  return { name, contentType, body };
}

/**
 * Install a build's app on a lease, wherever each one is: the build's Mac
 * sends it, the lease's Mac receives and installs it, and afk passes it
 * between them. Answers with what the lease's Mac said. A till lease
 * (AFK-645) names its paired device, which its Mac checks is one of its own
 * and installs on with devicectl; its build must be a signed device build.
 */
export async function installOnLease(build: MacJob, lease: MacJob, till?: string): Promise<Record<string, unknown>> {
  jobFile(build, "app");
  const up = leaseUp(lease) && lease.macId && (lease.kind === "simulator" || (lease.kind === "till" && till));
  if (!up) throw new Error(`job ${lease.id} is not a simulator or till lease that is up`);
  const macId = lease.macId!;
  const id = randomUUID();
  const arriving = expectMacStream(id, macId, SEND_UP_MS);
  arriving.catch(() => {});
  const received = askMac(macId, "receive", { jobId: lease.id, path: `/mac-stream/${id}`, port: ptyPort(), ...(till ? { till } : {}) }, SEND_UP_MS + INSTALL_MS);
  received.catch(() => {});
  let to: WebSocket;
  try {
    to = await Promise.race([arriving, received.then(() => arriving)]);
  } catch (e) {
    throw new Error(`the lease's Mac did not take the app: ${(e as Error).message}`);
  }
  let from: Awaited<ReturnType<typeof sending>>;
  try {
    from = await sending(build, "app");
  } catch (e) {
    to.close(4000, "nothing to send");
    throw new Error(`the build's Mac did not send its app: ${(e as Error).message}`);
  }
  from.ws.on("message", (data: Buffer | ArrayBuffer | Buffer[]) => to.send(bytes(data), { binary: true }));
  from.ws.on("close", (code: number) => to.close(code === 1000 ? 1000 : 4000));
  from.ws.on("error", () => to.close(4000));
  to.on("close", () => from.ws.close());
  return received;
}
