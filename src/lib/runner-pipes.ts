import { hashToken } from "./sign-in";

/**
 * A session's pipes from its pod on the side port (AFK-963, AFK-964, AFK-965,
 * AFK-1157): which pipe an upgrade names, and whether the runner token it
 * carries is that session's own. Guardrail code (ADR 0081), kept apart from
 * `pty-server.ts` so `.afk/guardrails.yaml` holds a change to it and nothing
 * more (AFK-1284).
 */
export type RunnerChannel =
  | { kind: "runner-sim"; sessionId: string; socket: string }
  | { kind: "runner-cdp"; sessionId: string; stream: string }
  | { kind: "runner-fwd"; sessionId: string; stream: string }
  | { kind: "runner-pty"; sessionId: string; stream: string };

/** Whether a side-port channel is one of a session's pipes. */
export function isRunnerChannel(channel: { kind: string }): channel is RunnerChannel {
  return channel.kind.startsWith("runner-");
}

const STREAM = /^[A-Za-z0-9_-]{8,64}$/;

/** The pipe a path's segments name, `runner/<session>/<pipe>/<socket or stream>`, or null. */
export function runnerChannelOf(segments: string[]): RunnerChannel | null {
  if (segments.length !== 4 || segments[0] !== "runner") return null;
  const [, sessionId, pipe, last] = segments;
  // A simulator socket of its own (AFK-965).
  if (pipe === "sim" && /^[A-Za-z0-9._-]+\.sock$/.test(decodeURIComponent(last))) {
    return { kind: "runner-sim", sessionId, socket: decodeURIComponent(last) };
  }
  // One page of its browser's CDP (AFK-963).
  if (pipe === "cdp" && STREAM.test(last)) return { kind: "runner-cdp", sessionId, stream: last };
  // A Mac's connection to a port of its own (AFK-1157).
  if (pipe === "fwd" && STREAM.test(last)) return { kind: "runner-fwd", sessionId, stream: last };
  // A person's shell in its pod (AFK-964).
  if (pipe === "pty" && STREAM.test(last)) return { kind: "runner-pty", sessionId, stream: last };
  return null;
}

/** The request the sign-in gate judges a pipe's upgrade as. */
export function runnerChannelRequest(channel: RunnerChannel): { method: "GET"; path: string } {
  const pipe = channel.kind.slice("runner-".length);
  const last = channel.kind === "runner-sim" ? channel.socket : channel.stream;
  return { method: "GET", path: `/runner/${channel.sessionId}/${pipe}/${last}` };
}

/**
 * The session a pipe's upgrade may open, or null to refuse it: its own
 * runner's token says which session, whatever the gate made of the path, and
 * a pipe reaches only that session's leases, or a viewer, Mac connection or
 * shell waiting on that session's stream.
 */
export async function runnerPipeSession(authorization: string | undefined, channel: RunnerChannel): Promise<string | null> {
  const bearer = /^Bearer (.+)$/.exec(String(authorization ?? ""))?.[1];
  const sessionId = bearer ? await (await import("./store/bound/sessions")).sessionWithRunnerToken(hashToken(bearer)) : null;
  return sessionId && sessionId === channel.sessionId ? sessionId : null;
}
