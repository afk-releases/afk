"use client";

import { useEffect, useRef, useState } from "react";
import { behindBuild, checkBuild, checksBuild } from "./build-client";
import { pageIdle, stir, watchIdle } from "./idle-client";

/**
 * The browser's half of the live channel (AFK-274, ADR 0032): one websocket
 * for the whole page, and a hook that refetches when the platform says
 * something changed.
 *
 * **One connection, not one per hook.** A page mounts a handful of
 * `useDetail`s and every one of them wants the same signal, so the socket is
 * module state and the hooks are listeners on it. It opens when the first
 * hook subscribes and closes when the last one goes, which means a page of
 * nothing but fetch-once dialogs never opens it at all.
 *
 * **Three things make a hook refetch**, and the second two are what make this
 * survive a phone: a nudge; the socket opening again after it had dropped;
 * and the page becoming visible. iOS ends websockets when a PWA is
 * backgrounded and does not tell the page, so what is on screen when you come
 * back was last fetched before the lock screen. Refetching on `visible`
 * covers that whether or not the socket noticed. It is also how a hidden
 * tab catches up: a nudge while the page is hidden refetches nothing.
 *
 * **An idle page is treated as a hidden one** (AFK-2328, `idle-client.ts`):
 * a visible tab nobody has touched for five minutes refetches nothing on a
 * nudge either, and its first input catches every hook up at once.
 *
 * **A page that comes back checks its build first** (AFK-2875,
 * `build-client.ts`): the reopen, the return from idle and being shown again
 * each read `/api/version` before they refetch anything, since an install may
 * have swapped the server under the page while it was away. A page behind the
 * server's build reloads or shows the strip, and refetches nothing.
 *
 * Nothing here reports a failure to anybody. With the channel down every view
 * polls at the cadence it had before this existed, which is to say it behaves
 * exactly as it used to, and there is nothing for a person to do about it.
 */

/** Waits between reconnection attempts. The last one repeats. */
const RETRY_MS = [1_000, 2_000, 5_000, 10_000, 30_000];

/**
 * How long the socket is kept after the last hook lets go.
 *
 * Every route change empties the listeners for a moment — the page you are
 * leaving unmounts before the one you are arriving at has mounted — and in
 * development React mounts every effect twice on purpose. Closing on the
 * instant would mean a ticket, an upgrade and a handshake per navigation.
 */
const IDLE_CLOSE_MS = 5_000;

type Listener = () => void;

const listeners = new Set<Listener>();
const watchers = new Set<(connected: boolean) => void>();

let socket: WebSocket | null = null;
/**
 * True from the moment a connection is asked for until it is made or failed.
 *
 * Without it "one socket per page" is not true: a page's hooks all subscribe
 * in the same tick, `connect` awaits the ticket fetch before it has a socket
 * to guard on, and every one of them opens its own. Six, on the board. Each
 * then nudged independently, so one write cost six refetches per hook — the
 * precise opposite of the point.
 */
let connecting = false;
let retry: ReturnType<typeof setTimeout> | null = null;
let attempt = 0;
let connected = false;
/** How many times the socket has opened, so a *re*open can be told apart. */
let opens = 0;
let watchingVisibility = false;
let idle: ReturnType<typeof setTimeout> | null = null;

function tellAll(): void {
  if (behindBuild()) return;
  for (const listener of [...listeners]) listener();
}

/**
 * Catch everything on screen up after the page was away: once the server is
 * known to run this page's build. An unbaked build checks nothing, so a dev
 * server catches up at once, as it always did.
 */
function catchUp(): void {
  if (listeners.size === 0) return;
  if (!checksBuild()) return tellAll();
  void checkBuild().then((fresh) => {
    if (fresh) tellAll();
  });
}

function setConnected(next: boolean): void {
  if (connected === next) return;
  connected = next;
  for (const watcher of [...watchers]) watcher(next);
}

/** Is the live channel up right now? */
export function liveConnected(): boolean {
  return connected;
}

async function connect(): Promise<void> {
  retry = null;
  if (socket || connecting || listeners.size === 0) return;
  connecting = true;
  try {
    await open();
  } finally {
    connecting = false;
  }
}

async function open(): Promise<void> {
  let ticket: { ticket: string; port: number };
  try {
    // The same door the terminal uses (`pty-server.ts`): a single-use ticket
    // minted same-origin, spent on an upgrade whose Origin has to match.
    const res = await fetch("/api/terminal/ticket", { method: "POST" });
    if (!res.ok) return later();
    ticket = await res.json();
  } catch {
    // afk is restarting, or the browser is offline. Both are transient and
    // both are already covered by the fallback poll.
    return later();
  }
  if (listeners.size === 0) return;
  let ws: WebSocket;
  try {
    ws = new WebSocket(liveUrl(ticket));
  } catch {
    // A browser refusing the scheme, an extension, a content policy. Left
    // uncaught this would end the retry loop for the life of the page.
    return later();
  }
  socket = ws;
  ws.onopen = () => {
    attempt = 0;
    opens += 1;
    setConnected(true);
    // Everything on screen was fetched while the channel was down, so it may
    // be as old as the last poll. The first open is the exception: the hooks
    // fetched on mount a moment ago.
    if (opens > 1 && !away()) catchUp();
  };
  ws.onmessage = (event) => {
    const message = parse(event.data);
    // A hidden tab refetches nothing: it catches up all at once when it is
    // shown again (`onVisible`), rather than once a second while nobody
    // looks (AFK-718). An idle one likewise, caught up by its first input
    // (AFK-2328).
    if (message?.type === "changed" && !away()) tellAll();
  };
  ws.onclose = () => {
    socket = null;
    setConnected(false);
    later();
  };
  ws.onerror = () => ws.close();
}

function later(): void {
  if (retry || socket || listeners.size === 0) return;
  const wait = RETRY_MS[Math.min(attempt, RETRY_MS.length - 1)];
  attempt += 1;
  retry = setTimeout(() => void connect(), wait);
}

/**
 * Where to reach the channel, decided the same way the terminal decides it:
 * over https the page came through Tailscale Serve, mounted at `/ws` and
 * stripping that prefix, so the server sees `/live` either way.
 */
function liveUrl(ticket: { ticket: string; port: number }): string {
  const query = `?t=${encodeURIComponent(ticket.ticket)}`;
  if (location.protocol === "https:") return `wss://${location.host}/ws/live${query}`;
  return `ws://127.0.0.1:${ticket.port}/live${query}`;
}

function parse(data: unknown): { type?: string } | null {
  try {
    return JSON.parse(String(data));
  } catch {
    return null;
  }
}

function hidden(): boolean {
  return typeof document !== "undefined" && document.visibilityState === "hidden";
}

/** Nobody is looking: the tab is hidden, or nobody has touched it for a while. */
function away(): boolean {
  return hidden() || pageIdle();
}

/** The page came back from idle: everything on it may be a minute old. */
function onIdle(idle: boolean): void {
  if (!idle && !hidden()) catchUp();
}

function onVisible(): void {
  if (document.visibilityState !== "visible") return;
  // Whether or not the socket survived the background, what is on screen was
  // last fetched before it. Being shown is somebody arriving, so it ends an
  // idle page too, whose catch-up is this same one.
  const wasIdle = pageIdle();
  stir();
  if (!wasIdle) catchUp();
  if (socket) return;
  // Coming back is the one moment worth trying again immediately rather than
  // waiting out a backoff that may be half a minute long.
  if (retry) clearTimeout(retry);
  retry = null;
  attempt = 0;
  void connect();
}

/**
 * Hear the channel go up or down, until the returned function is called:
 * `useDetail`'s shared entries retime their poll by it (AFK-729).
 */
export function watchLive(watcher: (connected: boolean) => void): () => void {
  watchers.add(watcher);
  return () => {
    watchers.delete(watcher);
  };
}

function subscribe(listener: Listener): () => void {
  listeners.add(listener);
  if (idle) {
    clearTimeout(idle);
    idle = null;
  }
  if (!watchingVisibility && typeof document !== "undefined") {
    watchingVisibility = true;
    document.addEventListener("visibilitychange", onVisible);
    watchIdle(onIdle);
  }
  void connect();
  return () => {
    listeners.delete(listener);
    if (listeners.size > 0 || idle) return;
    // Nothing is listening any more. That is usually a route change, so the
    // socket is given a moment to be claimed again before it goes.
    idle = setTimeout(closeIdle, IDLE_CLOSE_MS);
    idle.unref?.();
  };
}

function closeIdle(): void {
  idle = null;
  if (listeners.size > 0) return;
  if (retry) clearTimeout(retry);
  retry = null;
  attempt = 0;
  const going = socket;
  socket = null;
  setConnected(false);
  going?.close();
}

/**
 * Refetch when the platform says something changed, and say whether the
 * channel is up so the caller can pick its fallback cadence.
 *
 * `refresh` is held in a ref rather than named as a dependency: a hook's
 * refresh function changes identity whenever its endpoint does, and
 * resubscribing on that would tear the shared socket down and build it again
 * on a route change. Pass `null` to opt out entirely — that is what a
 * fetch-once hook does, and it must not open a connection for a dialog.
 */
export function useLive(refresh: (() => void) | null): boolean {
  const [isConnected, setIsConnected] = useState(false);
  const latest = useRef(refresh);
  latest.current = refresh;
  const subscribed = refresh !== null;

  useEffect(() => {
    if (!subscribed) return;
    setIsConnected(liveConnected());
    const watcher = (next: boolean) => setIsConnected(next);
    watchers.add(watcher);
    const release = subscribe(() => latest.current?.());
    return () => {
      watchers.delete(watcher);
      release();
    };
  }, [subscribed]);

  return isConnected;
}
