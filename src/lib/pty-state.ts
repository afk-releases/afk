import type { Server } from "node:http";
import type { Sight } from "./sight";

/**
 * The side port's listener and its tickets, kept on `globalThis` (ADR 0031,
 * `pty-server.ts`): below `pty-server.ts` and the simulators, environments'
 * agents, recordings and Mac jobs that read its port, so none of them loads
 * the server, which loads them to accept their pipes (AFK-5217).
 */

export interface Ticket {
  origin: string;
  expires: number;
  /** What the person who minted it can reach (AFK-1039); absent for everything (a Mac's person). */
  sight?: Sight;
  /** Who minted it, as `PERSON_HEADER` reads (`person:<id>`): on a hub the upgrade must be theirs (AFK-1124). */
  person?: string | null;
}

export interface PtyServer {
  http: Server;
  port: number | null;
  tickets: Map<string, Ticket>;
  /** Set when the listener failed before it listened (EADDRINUSE, say): no port will come (AFK-8254). */
  failed?: boolean;
}

// A reload must not bind a second listener on the same port.
const g = globalThis as unknown as { __afkPtyServer?: PtyServer };

export function ptyServer(): PtyServer | null {
  return g.__afkPtyServer ?? null;
}

/** The port this process is listening on, or null before it is bound. */
export function ptyPort(): number | null {
  return g.__afkPtyServer?.port ?? null;
}

/** How often `listeningPort` reads the port again while it waits. */
const LISTEN_POLL_MS = 50;

/**
 * The port, once the listener has bound it, waiting at most `withinMs`
 * (AFK-8254): a new hub leader's door can reach it a second before its boot
 * binds the listener. Null past the bound, or at once where the bind failed.
 * It reads `globalThis` on every look, never a promise in this module, since
 * the route's bundle and instrumentation's each load their own copy of it.
 */
export async function listeningPort(withinMs: number): Promise<number | null> {
  const until = Date.now() + withinMs;
  for (;;) {
    const port = ptyPort();
    if (port !== null) return port;
    if (g.__afkPtyServer?.failed) return null;
    const left = until - Date.now();
    if (left <= 0) return null;
    await new Promise((resolve) => setTimeout(resolve, Math.min(LISTEN_POLL_MS, left)));
  }
}

/** Hold the listener `startPtyServer` binds, once per process. */
export function setPtyServer(server: PtyServer): void {
  g.__afkPtyServer = server;
}
