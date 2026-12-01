import { randomUUID } from "node:crypto";
import type { WebSocket } from "ws";
import { ptyPort } from "../pty-state";
import { quietStream } from "../quiet-stream";
import { askMac } from "./coordinator";
import { HTTP_HOLD_MS, sessionJob } from "./session-jobs";
import { expectMacStream, idleBound, STREAM_IDLE_MS } from "./streams";
import { leaseUp, type MacJob } from "./types";

/**
 * A lease's screen, recorded on its own Mac (AFK-695), so a rehearsal's
 * clip (`page.afk.sim`, `simrec.mjs`) is made wherever the lease is, afk's
 * own Mac included. The lease's agent is asked to `record`: it dials the
 * side port, as a `send` does, starts `simctl io recordVideo`, and says
 * `started` once it has. Stopping sends it `stop`, and the file comes back
 * on the same socket, passed straight on to whoever stopped it. Nothing is
 * kept on afk's side but the socket while it records.
 *
 * So afk restarting loses its side, and not the recording (AFK-928): the
 * Mac goes on recording, or keeps the file a send broke off, by this id, and
 * a stop afk holds no socket for asks the lease's Mac for it again.
 */

/** How long a Mac may take to start recording: a poll's round trip, its dial back, and simctl's start. */
const RECORD_UP_MS = 60_000;
/** A recording nobody stops is ended here, so a session that went away does not record for ever. */
export const RECORDING_MAX_MS = 60 * 60_000;

interface Recording {
  id: string;
  leaseId: string;
  sessionId: string;
  ws: WebSocket;
  timer: ReturnType<typeof setTimeout>;
  /** Why it ended before it was stopped, once it has. */
  ended?: string;
}

const g = globalThis as unknown as { __afkMacRecordings?: Map<string, Recording> };
const recordings = (g.__afkMacRecordings ??= new Map());

function forget(r: Recording): void {
  clearTimeout(r.timer);
  recordings.delete(r.id);
}

/** Start recording a lease, answering once its Mac says the recording has started. */
export async function startRecording(lease: MacJob): Promise<{ recording: string; lease: string }> {
  if (lease.kind !== "simulator" || !leaseUp(lease) || !lease.macId) throw new Error(`job ${lease.id} is not a simulator lease that is up`);
  if (!lease.sessionId) throw new Error(`lease ${lease.id} has no session`);
  // A device records one screen at a time, so one still going on this lease
  // is an orphan, its recorder interrupted or killed without a stop
  // (AFK-956): thrown away, so this one starts rather than being refused
  // for the hour until RECORDING_MAX_MS ends it. Its Mac waits for it to end.
  for (const old of [...recordings.values()]) {
    if (old.leaseId !== lease.id) continue;
    forget(old);
    old.ended ??= "replaced by a new recording of its lease";
    old.ws.close(4000, "replaced by a new recording");
  }
  const id = randomUUID();
  const arriving = expectMacStream(id, lease.macId, RECORD_UP_MS);
  arriving.catch(() => {});
  const asked = askMac(lease.macId, "record", { jobId: lease.id, recording: id, path: `/mac-stream/${id}`, port: ptyPort() }, RECORD_UP_MS);
  asked.catch(() => {});
  let ws: WebSocket;
  try {
    ws = await Promise.race([arriving, asked.then(() => arriving)]);
  } catch (e) {
    throw new Error(`the lease's Mac did not start recording: ${(e as Error).message}`);
  }
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => fail(new Error("the recording did not start")), RECORD_UP_MS);
    const fail = (e: Error) => {
      clearTimeout(timer);
      ws.off("message", onMessage);
      // 4000: given up on, so the Mac throws it away rather than keep it for afk.
      ws.close(4000, "did not start");
      reject(e);
    };
    const onMessage = (data: Buffer, isBinary: boolean) => {
      if (isBinary || !/"started"/.test(data.toString())) return;
      clearTimeout(timer);
      ws.off("message", onMessage);
      ws.off("close", onClose);
      resolve();
    };
    const onClose = (code: number, reason: Buffer) => fail(new Error(`the lease's Mac could not record: ${reason.toString() || code}`));
    ws.on("message", onMessage);
    ws.once("close", onClose);
  });
  const r: Recording = {
    id,
    leaseId: lease.id,
    sessionId: lease.sessionId,
    ws,
    timer: setTimeout(() => {
      forget(r);
      ws.close(4000, "recorded too long");
    }, RECORDING_MAX_MS),
  };
  ws.once("close", (code: number, reason: Buffer) => {
    r.ended ??= reason.toString() || `the socket to its Mac closed (${code})`;
  });
  recordings.set(id, r);
  return { recording: id, lease: lease.id };
}

/** A screen's turn as the lease's Mac read it (AFK-677): UIKit's UIInterfaceOrientation from `at`, epoch ms. */
export interface ScreenTurn {
  orientation: number;
  at: number;
}

/**
 * A stop afk could not answer with its clip in time, where its Mac keeps the take (AFK-8181): still
 * finishing it, or sending it on a socket afk has let go. Asking again fetches it once it is kept.
 */
export class StopAgain extends Error {}

/** What a Mac says of a recording it has not kept: asking again won't bring it back. */
const NOT_KEPT = /is kept on this Mac/;

/**
 * Stop one of a session's recordings, and stream the clip back as its Mac
 * sends it. `turns` answers first: the Mac sends the screen's turns as one
 * text frame before the file (AFK-677), so whoever stopped it can say them
 * before the clip's first byte; an agent that predates them sends the file
 * at once, and its first byte answers none.
 *
 * One this afk holds no live socket for, as after a restart, is fetched from
 * the lease's Mac again (AFK-928), and `refetched` says so; where the Mac no
 * longer has it either, this throws why.
 *
 * Everything before the clip's first byte, a fetch's dial-back and then the
 * turns, waits until `by` at most (AFK-8181): past it, the socket is let go
 * in a way that keeps the take on the Mac, and this throws {@link StopAgain}.
 */
export async function stopRecording(
  sessionId: string,
  leaseId: string,
  recordingId: string,
  by = Date.now() + HTTP_HOLD_MS,
): Promise<{ turns: ScreenTurn[]; clip: ReadableStream<Uint8Array>; refetched: boolean }> {
  const r = recordings.get(recordingId);
  if (r && (r.sessionId !== sessionId || r.leaseId !== leaseId)) throw new Error(`no recording ${recordingId} of lease ${leaseId} is running`);
  if (r) forget(r);
  if (r && !r.ended) return { ...(await turnsBy(r.ws, true, by)), refetched: false };
  let ws: WebSocket;
  try {
    ws = await fetchAgain(sessionId, leaseId, recordingId, by);
  } catch (e) {
    const why = (e as Error).message;
    if (!NOT_KEPT.test(why) && !(e instanceof NoLease)) throw new StopAgain(`the lease's Mac did not send the recording yet: ${why}`);
    const lost = r ? `the recording ended before it was stopped: ${r.ended}` : `no recording ${recordingId} of lease ${leaseId} is running`;
    throw new Error(`${lost}, and its Mac has not kept it: ${why}`);
  }
  return { ...(await turnsBy(ws, false, by)), refetched: true };
}

/** The turns off `ws` by `by`, and its clip; past `by` the socket goes, 1000, so the Mac keeps the take. */
async function turnsBy(ws: WebSocket, stop: boolean, by: number): Promise<{ turns: ScreenTurn[]; clip: ReadableStream<Uint8Array> }> {
  const { turns, clip } = clipOf(ws, stop);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>((resolve) => (timer = setTimeout(() => resolve(null), Math.max(0, by - Date.now()))));
  const said = await Promise.race([turns, late]);
  clearTimeout(timer);
  if (said) return { turns: said, clip };
  // Not 4000: the Mac keeps what did not arrive, for a stop sent again.
  ws.close();
  throw new StopAgain(`the lease's Mac is still finishing the recording after ${Math.round(HTTP_HOLD_MS / 1000)} s`);
}

class NoLease extends Error {}

/** Ask the lease's Mac for a recording afk has no socket for (AFK-928): it dials back, stops it if it is still going, and sends it. */
async function fetchAgain(sessionId: string, leaseId: string, recordingId: string, by: number): Promise<WebSocket> {
  const lease = await sessionJob(sessionId, leaseId).catch((e: Error) => {
    throw new NoLease(e.message);
  });
  if (lease.kind !== "simulator" || !lease.macId) throw new NoLease(`job ${leaseId} is not a simulator lease`);
  const id = randomUUID();
  const within = Math.max(0, Math.min(RECORD_UP_MS, by - Date.now()));
  const arriving = expectMacStream(id, lease.macId, within);
  arriving.catch(() => {});
  const asked = askMac(lease.macId, "recording", { jobId: lease.id, recording: recordingId, path: `/mac-stream/${id}`, port: ptyPort() }, within);
  asked.catch(() => {});
  return Promise.race([arriving, asked.then(() => arriving)]);
}

/** A recording's turns and clip, read off its Mac's socket, after sending `stop` where the Mac waits for one. */
function clipOf(ws: WebSocket, stop: boolean): { turns: Promise<ScreenTurn[]>; clip: ReadableStream<Uint8Array> } {
  let said: (turns: ScreenTurn[]) => void = () => {};
  const turns = new Promise<ScreenTurn[]>((resolve) => (said = resolve));
  const clip = quietStream({
    start(sink) {
      // Stalled once the clip has begun (AFK-8181): ended in afk's words, the take kept for a stop sent again.
      void turns.then(() =>
        idleBound(ws, STREAM_IDLE_MS, () => {
          sink.error(new Error(`the Mac sent nothing of the recording for ${STREAM_IDLE_MS / 1000} s`));
          ws.close();
        }),
      );
      ws.on("message", (data: Buffer, isBinary: boolean) => {
        if (isBinary) {
          said([]);
          sink.enqueue(new Uint8Array(data));
          return;
        }
        try {
          const frame = JSON.parse(data.toString()) as { turns?: unknown };
          if (Array.isArray(frame.turns)) {
            said(
              frame.turns.filter(
                (t): t is ScreenTurn => Number.isInteger(t?.orientation) && Number.isFinite(t?.at),
              ),
            );
          }
        } catch {
          // Not a frame of ours.
        }
      });
      ws.on("close", (code: number, reason: Buffer) => {
        said([]);
        if (code === 1000) sink.close();
        else sink.error(new Error(`the Mac stopped sending the recording: ${reason.toString() || code}`));
      });
      ws.on("error", (e: Error) => {
        said([]);
        sink.error(e);
      });
      if (stop) ws.send(JSON.stringify({ stop: true }));
    },
    cancel() {
      // Not 4000: the Mac keeps what did not arrive, for a stop sent again.
      ws.close();
    },
  });
  return { turns, clip };
}
