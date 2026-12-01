import type { WebSocket } from "ws";

/**
 * Sockets a Mac dials back to afk. A viewer opening a lease's screen asks the
 * lease's Mac to stream it (AFK-646), and every connection to a lease's
 * companion asks it for a tunnel (AFK-681); either way the agent connects to
 * afk's websocket side port at `/mac-stream/<id>` with its Mac's token, and
 * sends `sim-video`'s MJPEG bytes or the companion's. This is where the
 * socket that was asked for meets the one that arrives.
 */

const STREAM_UP_MS = 30_000;

interface Expected {
  macId: string;
  resolve: (ws: WebSocket) => void;
  reject: (e: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

const g = globalThis as unknown as { __afkMacStreams?: Map<string, Expected> };
const expected = (g.__afkMacStreams ??= new Map());

/** Wait for a Mac's stream for this viewer. */
export function expectMacStream(viewerId: string, macId: string, timeoutMs = STREAM_UP_MS): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      expected.delete(viewerId);
      reject(new Error("the Mac's stream did not arrive"));
    }, timeoutMs);
    expected.set(viewerId, { macId, resolve, reject, timer });
  });
}

/** Whether a Mac's socket was asked for: one that was not, or is from another Mac, is closed. */
export function acceptMacStream(viewerId: string, macId: string, ws: WebSocket): boolean {
  const want = expected.get(viewerId);
  if (!want || want.macId !== macId) return false;
  expected.delete(viewerId);
  clearTimeout(want.timer);
  want.resolve(ws);
  return true;
}

/**
 * How long a Mac's bytes passed on to a caller may stop before afk ends the answer itself (AFK-8181):
 * a job's file or a recording's clip. Under every hop's idle bound between a cell pod and the hub:
 * integration's nginx door reads for 70 s, the cell agent's runner forwarder 600 s, and the hub's
 * machines door holds these answers for 10 minutes in all (`deploy/hub/chart/templates/door.yaml`).
 */
export const STREAM_IDLE_MS = 50_000;

/** Call `quiet` once `ws` has carried nothing for `ms`, until it closes; the answer stops the watch. */
export function idleBound(ws: WebSocket, ms: number, quiet: () => void): () => void {
  // Closing or closed (CLOSING is 2): nothing more will arrive, and no close is left to stop the watch.
  if (ws.readyState >= 2) return () => {};
  let timer: ReturnType<typeof setTimeout> | undefined;
  const arm = () => {
    clearTimeout(timer);
    timer = setTimeout(quiet, ms);
  };
  const stop = () => {
    clearTimeout(timer);
    ws.off("message", arm);
    ws.off("close", stop);
  };
  ws.on("message", arm);
  ws.once("close", stop);
  arm();
  return stop;
}
