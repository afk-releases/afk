import { randomBytes } from "node:crypto";
import { nudge } from "./live";
import { createShellHost, type LiveShell, type PtyLike, type ShellHost, type ShellSummary } from "./shell-host";

/**
 * A person's shells in cell sessions' pods (AFK-964), on a hub.
 *
 * The drawer on a cell session's page opens a shell in that session's pod and
 * nowhere else. The hub can't reach into a cell, so it asks the session's own
 * runner over its inbox (`RunnerLink.openShell`), and the runner starts a
 * login shell on a pty in its pod and dials the pipe back to the side port
 * (`pod-shell.ts`), as a session's screen and simulator sockets do. The pipe
 * is handed here by `acceptShellPipe`, and stands in for the pty in a
 * `shell-host`, so scrollback, reattach and resize work as they do for every
 * other tab.
 *
 * - **A person's own.** Each person has their own set: a tab one Admin opens
 *   is not another's to attach to.
 * - **Never a command card's.** Nothing places here. The session could read
 *   whatever is typed in its own pod, so a person's logins never go there
 *   (ADR 0083): `request_command` places into the person's shell pod.
 * - **Lives as long as the pipe.** A session that rests or ends, a runner
 *   that goes, or a hub restart ends the shell, and the tab says it exited.
 *
 * In-memory, on `globalThis`, as the person's own terminals' view is.
 */

/**
 * How long an open in a session's pod has, from the route receiving the
 * request, for the runner to answer and dial the shell's pipe back: one
 * deadline for both, well inside the door's 15 s cut (rule 2.33, AFK-5442),
 * so a runner that never answers is refused in words the page shows.
 */
export const SESSION_SHELL_WAIT_MS = 10_000;

/** What the tab's second line says, so nobody types a secret into a session's pod by mistake. */
export const SESSION_SHELL_NOTE = "the session's pod: it can read what you type";

type PipeSocket = import("ws").WebSocket;

interface PersonShells {
  host: ShellHost;
  shells: Map<string, LiveShell>;
}

const g = globalThis as unknown as {
  __afkSessionShells?: Map<string, PersonShells>;
  __afkShellPipes?: Map<string, { sessionId: string; arrive: (ws: PipeSocket | null) => void }>;
};
const people = (g.__afkSessionShells ??= new Map());
const pipes = (g.__afkShellPipes ??= new Map());

/** Each open's deadline, by the request the shell host hands its spawn. */
const deadlines = new WeakMap<object, number>();

/** What a session shell's spawn needs: the session's live runner link, or null where it has no live pod. */
export interface SessionShellDeps {
  link(sessionId: string): Promise<{ openShell(stream: string, cols: number, rows: number): Promise<{ error?: string }> } | null>;
  waitMs?: number;
}

const defaultDeps: SessionShellDeps = {
  link: async (sessionId) => {
    const { liveLink } = await import("./runner-link");
    const link = liveLink(sessionId);
    return link?.pull ? link : null;
  },
};

let deps = defaultDeps;

/** Tests only: stand in for the runner link. */
export function setSessionShellDeps(next: SessionShellDeps | null): void {
  deps = next ?? defaultDeps;
}

/** Tests only: forget every person's shells. */
export function resetSessionShells(): void {
  people.clear();
  pipes.clear();
}

/** The pipe, as the pty a `shell-host` drives: bytes both ways, resize as JSON, and the runner's word on the exit. */
export function pipePty(ws: PipeSocket): PtyLike {
  const data: ((d: Buffer) => void)[] = [];
  const exits: ((e: { exitCode: number; signal?: number }) => void)[] = [];
  let ended = false;
  const end = (e: { exitCode: number; signal?: number }) => {
    if (ended) return;
    ended = true;
    for (const cb of exits) cb(e);
  };
  ws.on("message", (raw, isBinary) => {
    const buf = Buffer.isBuffer(raw) ? raw : Array.isArray(raw) ? Buffer.concat(raw) : Buffer.from(raw as ArrayBuffer);
    if (isBinary) {
      for (const cb of data) cb(buf);
      return;
    }
    try {
      const message = JSON.parse(buf.toString("utf8"));
      if (message?.type === "exit") end({ exitCode: Number(message.code) || 0, signal: Number(message.signal) || 0 });
    } catch {
      // Not ours.
    }
  });
  // A pipe that drops without the runner's word: the runner went, the
  // session rested, or the connection broke. The shell is gone either way.
  ws.on("close", () => end({ exitCode: 1, signal: 0 }));
  ws.on("error", () => end({ exitCode: 1, signal: 0 }));
  return {
    onData: (cb) => void data.push(cb as (d: Buffer) => void),
    onExit: (cb) => void exits.push(cb),
    write: (d) => {
      if (ws.readyState === ws.OPEN) ws.send(Buffer.isBuffer(d) ? d : Buffer.from(d as string, "utf8"), { binary: true });
    },
    resize: (cols, rows) => {
      if (ws.readyState === ws.OPEN) ws.send(JSON.stringify({ type: "resize", cols, rows }));
    },
    kill: () => {
      try {
        ws.close();
      } catch {
        // Closed already.
      }
    },
  };
}

/**
 * The pipe a pod's runner dials back for `stream`, by `deadline`. The
 * runner's answer to the ask is never awaited on its own: a refusal ends the
 * wait, and so does the deadline, whichever of the answer and the pipe it
 * finds missing (AFK-5442). A refusal names the session by its tab's label:
 * the drawer shows it on the new shell's own tab, which reads "session"
 * until a shell comes (AFK-1603).
 */
async function askForPipe(sessionId: string, label: string, cols: number, rows: number, deadline: number): Promise<PipeSocket> {
  const link = await deps.link(sessionId);
  if (!link) throw new Error(`${label} has no live pod (it is resting, or has ended), so no terminal can open in it`);
  const stream = randomBytes(18).toString("base64url");
  let timer: ReturnType<typeof setTimeout> | undefined;
  let refused: string | null = null;
  const arrived = new Promise<PipeSocket | null>((resolve) => {
    pipes.set(stream, { sessionId, arrive: resolve });
    timer = setTimeout(() => resolve(null), Math.max(0, deadline - Date.now()));
    timer.unref?.();
  });
  void link.openShell(stream, cols, rows).then(
    (asked) => asked.error && refuse(asked.error),
    (e: unknown) => refuse(e instanceof Error ? e.message : String(e)),
  );
  function refuse(why: string) {
    refused = why;
    pipes.get(stream)?.arrive(null);
  }
  const ws = await arrived;
  clearTimeout(timer);
  pipes.delete(stream);
  if (ws) return ws;
  if (refused) throw new Error(`${label}'s pod would not open a terminal: ${refused}`);
  throw new Error(`${label}'s pod did not open a terminal in time`);
}

/**
 * A pod's runner's pipe for one shell, arrived at the side port: handed to
 * the shell waiting on its stream, where the stream is this session's.
 * Anything else is closed: a pipe nobody asked for, one that came too late,
 * or one another session's runner dialled.
 */
export function acceptShellPipe(sessionId: string, stream: string, ws: PipeSocket): boolean {
  const waiting = pipes.get(stream);
  if (!waiting || waiting.sessionId !== sessionId) {
    ws.close(4404, "no shell is waiting on that stream");
    return false;
  }
  pipes.delete(stream);
  waiting.arrive(ws);
  return true;
}

function setOf(personId: string): PersonShells {
  let mine = people.get(personId);
  if (!mine) {
    const shells = new Map<string, LiveShell>();
    // Each shell is spawned against the session its request names, carried
    // in `cwd` as `session:<id>`, which is all a summary says of where it is.
    const host = createShellHost(
      {
        spawn: async (req) => {
          const sessionId = req.cwd.replace(/^session:/, "");
          const deadline = deadlines.get(req) ?? Date.now() + (deps.waitMs ?? SESSION_SHELL_WAIT_MS);
          return { pty: pipePty(await askForPipe(sessionId, req.label, 80, 24, deadline)) };
        },
        changed: () => nudge(),
      },
      shells,
    );
    mine = { host, shells };
    people.set(personId, mine);
  }
  return mine;
}

/** The person's shells in sessions' pods, as the drawer lists them. */
export function sessionShells(personId: string): ShellSummary[] {
  return people.get(personId)?.host.list() ?? [];
}

/**
 * Open a shell in a session's pod for this person, by `deadline`, which the
 * route takes as the request arrives. Throws where the session has no live
 * pod, or its runner won't start one, or hasn't by the deadline.
 */
export async function openSessionShell(personId: string, sessionId: string, label: string, deadline?: number): Promise<ShellSummary> {
  const req = { cwd: `session:${sessionId}`, label, note: SESSION_SHELL_NOTE };
  if (deadline !== undefined) deadlines.set(req, deadline);
  return await setOf(personId).host.open(req);
}

/** Whether this is one of the person's session shells. */
export function isSessionShell(personId: string, id: string): boolean {
  return people.get(personId)?.shells.has(id) ?? false;
}

/** Close one of the person's session shells: the pipe goes, and the shell in the pod with it. */
export async function closeSessionShell(personId: string, id: string): Promise<boolean> {
  return (await people.get(personId)?.host.close(id)) ?? false;
}

/** A browser's websocket on one of the person's session shells: scrollback first, then live, as the Mac's terminal does. */
export function attachSessionShell(personId: string, id: string, ws: import("ws").WebSocket): void {
  const host = people.get(personId)?.host;
  const joined = host?.attach(id, (chunk: Buffer) => {
    if (chunk.length > 0) ws.send(chunk, { binary: true });
    else ws.send(JSON.stringify({ type: "exit" }));
  });
  if (!host || !joined) {
    ws.send(JSON.stringify({ type: "gone" }));
    ws.close();
    return;
  }
  if (joined.replay.length > 0) ws.send(joined.replay, { binary: true });
  ws.send(JSON.stringify({ type: "replayed" }));
  ws.on("message", (data, isBinary) => {
    if (isBinary) {
      host.write(id, Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer));
      return;
    }
    try {
      const message = JSON.parse(data.toString());
      if (message?.type === "resize") host.resize(id, message.cols, message.rows);
    } catch {
      // A text frame that is not our JSON is not a keystroke either.
    }
  });
  ws.on("close", joined.detach);
  ws.on("error", joined.detach);
}
