"use client";

import { useEffect, useState } from "react";
import { paced, watchIdle } from "./idle-client";
import { behindBuild } from "./build-client";
import { failureLine, readReply } from "./client-data";
import type { BrowserScreen, Screen, ScreenPage } from "./screens";
import type { Sender } from "./write-gate";

export type { BrowserScreen, Screen, ScreenPage, SimulatorScreen, TillScreen } from "./screens";

/**
 * The browser's half of a session's screens (AFK-613): which screens a
 * session has, polled while something on the page shows that session, and
 * the websocket one picture comes over.
 *
 * One poll per session however many places ask — the header's strip and a
 * hand card's *Open the screen* both read it — shared through a small cache
 * rather than a context, since they sit in different trees.
 */

/**
 * How often a shown, live session's screens are asked for, and the minute
 * while nobody is using the page (AFK-2328). The pictures are not this: they
 * stream.
 */
const POLL_MS = 2500;

interface Entry {
  screens: Screen[];
  listeners: Set<(screens: Screen[]) => void>;
  timer: ReturnType<typeof setInterval> | null;
}

const cache = new Map<string, Entry>();

function poll(sessionId: string, entry: Entry): void {
  if (entry.timer) clearInterval(entry.timer);
  entry.timer = setInterval(() => void refresh(sessionId), paced(POLL_MS));
}

// Every list is retimed as the page goes idle, and asked at once as it comes back.
let watching = false;
function watchCadence(): void {
  if (watching) return;
  watching = true;
  watchIdle((idle) => {
    for (const [sessionId, entry] of cache) {
      if (!entry.timer) continue;
      poll(sessionId, entry);
      if (!idle) void refresh(sessionId);
    }
  });
}

async function refresh(sessionId: string): Promise<void> {
  const entry = cache.get(sessionId);
  if (!entry) return;
  if (typeof document !== "undefined" && document.hidden) return;
  // A page behind the server's build reads nothing more (AFK-2875).
  if (behindBuild()) return;
  try {
    const res = await fetch(`/api/sessions/${sessionId}/screens`, { cache: "no-store" });
    if (!res.ok) return;
    const body = (await res.json()) as { screens?: Screen[] };
    const screens = Array.isArray(body.screens) ? body.screens : [];
    entry.screens = screens;
    for (const listener of entry.listeners) listener(screens);
  } catch {
    // The next tick asks again.
  }
}

/** Ask now rather than at the next tick: after Take control, say. */
export function refreshScreens(sessionId: string): void {
  void refresh(sessionId);
}

/**
 * A session's screens, while `enabled` (it is live and something shows it).
 * Empty until the first answer, and for a session with none.
 */
export function useScreens(sessionId: string | null, enabled: boolean): Screen[] {
  const [screens, setScreens] = useState<Screen[]>(() => (sessionId ? (cache.get(sessionId)?.screens ?? []) : []));
  useEffect(() => {
    if (!sessionId || !enabled) {
      setScreens([]);
      return;
    }
    let entry = cache.get(sessionId);
    if (!entry) {
      entry = { screens: [], listeners: new Set(), timer: null };
      cache.set(sessionId, entry);
    }
    const mine = entry;
    mine.listeners.add(setScreens);
    setScreens(mine.screens);
    if (!mine.timer) {
      watchCadence();
      poll(sessionId, mine);
      void refresh(sessionId);
    }
    const onVisible = () => {
      if (!document.hidden) void refresh(sessionId);
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      document.removeEventListener("visibilitychange", onVisible);
      mine.listeners.delete(setScreens);
      if (mine.listeners.size === 0) {
        if (mine.timer) clearInterval(mine.timer);
        cache.delete(sessionId);
      }
    };
  }, [sessionId, enabled]);
  return screens;
}

/**
 * Take control of a session's browser, or hand it back. Throws with the
 * server's reason. `send` is its view's sender for the route (AFK-2771).
 */
export async function setControl(send: Sender, sessionId: string, control: boolean): Promise<void> {
  const res = await send<{ error?: string }>({ body: { control } });
  if (!res.ok) throw new Error(res.line);
  refreshScreens(sessionId);
}

/**
 * Rotate a session's simulator a quarter turn: the picture turns for every
 * viewer, never the device (AFK-611). `send` is its view's sender for the route.
 */
export async function rotateScreen(send: Sender, sessionId: string, screenId: string): Promise<void> {
  const res = await send<{ error?: string }>({ body: { screen: screenId } });
  if (!res.ok) throw new Error(res.line);
  refreshScreens(sessionId);
}

/** A simulator's quarter turns, clockwise, as the view shows its picture. */
export type Rotation = 0 | 90 | 180 | 270;

/**
 * Where a press on a turned picture lands on the device: `u` and `v` are
 * the press's place across and down the picture as shown (0 to 1), and the
 * point comes back in the device's own portrait points, which is how taps
 * are sent (AFK-612: frames and taps are always portrait).
 */
export function toDevicePoint(u: number, v: number, rotation: Rotation, size: { w: number; h: number }): { x: number; y: number } {
  const [px, py] =
    rotation === 90 ? [v, 1 - u] : rotation === 180 ? [1 - u, 1 - v] : rotation === 270 ? [1 - v, u] : [u, v];
  return { x: Math.round(px * size.w * 10) / 10, y: Math.round(py * size.h * 10) / 10 };
}

/** `toDevicePoint` backwards: where a device point shows on the turned picture, across and down (0 to 1). */
export function fromDevicePoint(x: number, y: number, rotation: Rotation, size: { w: number; h: number }): { u: number; v: number } {
  const px = size.w ? x / size.w : 0;
  const py = size.h ? y / size.h : 0;
  if (rotation === 90) return { u: 1 - py, v: px };
  if (rotation === 180) return { u: 1 - px, v: 1 - py };
  if (rotation === 270) return { u: py, v: 1 - px };
  return { u: px, v: py };
}

/** "Till · Shop spare": what the strip and the view call a physical till (AFK-645). */
export function tillLabel(screen: { name: string }): string {
  return `Till · ${screen.name}`;
}

/** "iPhone 16 · till": what the strip and the view call a simulator. */
export function simulatorLabel(screen: { name: string; app: string | null }): string {
  return screen.app ? `${screen.name} · ${screen.app}` : screen.name;
}

/** The host of a page's address, or the address itself where it has none (a `data:` page, say). */
export function hostOf(url: string): string {
  try {
    const u = new URL(url);
    return u.host || u.protocol.replace(/:$/, "");
  } catch {
    return url;
  }
}

/**
 * The websocket one page of a session's browser comes over: the same ticketed
 * door the terminal uses (`pty-server.ts`), on its `/screen` channel.
 * `width` is the widest frame worth sending, in CSS pixels.
 */
export async function openScreenSocket(sessionId: string, pageId: string, width: number): Promise<WebSocket> {
  // A failure reads in failureLine's words, never the browser's (AFK-4706).
  const res = await fetch("/api/terminal/ticket", { method: "POST" }).catch(async (e: unknown) => {
    throw new Error(await failureLine(e));
  });
  const reply = await readReply<{ ticket: string; port: number }>(res);
  if (!reply.ok) throw new Error(reply.line);
  const ticket = reply.data;
  const query = `?t=${encodeURIComponent(ticket.ticket)}&w=${Math.round(width)}`;
  const path = `/screen/${encodeURIComponent(sessionId)}/${encodeURIComponent(pageId)}${query}`;
  const url = location.protocol === "https:" ? `wss://${location.host}/ws${path}` : `ws://127.0.0.1:${ticket.port}${path}`;
  const ws = new WebSocket(url);
  ws.binaryType = "blob";
  return ws;
}

/** CDP's modifier bits, from a DOM event. */
export function modifiersOf(e: { altKey: boolean; ctrlKey: boolean; metaKey: boolean; shiftKey: boolean }): number {
  return (e.altKey ? 1 : 0) | (e.ctrlKey ? 2 : 0) | (e.metaKey ? 4 : 0) | (e.shiftKey ? 8 : 0);
}

/** The keys that are not text, with the virtual key code Chrome needs to act on them. */
const SPECIAL_KEYS: Record<string, number> = {
  Enter: 13,
  Backspace: 8,
  Tab: 9,
  Escape: 27,
  ArrowLeft: 37,
  ArrowUp: 38,
  ArrowRight: 39,
  ArrowDown: 40,
  Delete: 46,
  Home: 36,
  End: 35,
  PageUp: 33,
  PageDown: 34,
};

/** A key from the user's keyboard, or the phone's key bar, as the input it becomes on the page. */
export type KeyInput = { t: "key"; type: "keyDown" | "keyUp" | "rawKeyDown"; key: string; code?: string; text?: string; keyCode?: number; modifiers?: number };

/**
 * The CDP key events a key press becomes: down then up. Text keys carry
 * their text, so Chrome types them; Enter carries a carriage return, so a
 * form submits. Null for a key that is neither (a lone Shift, say).
 */
export function keyPress(key: string, code: string | undefined, modifiers: number): KeyInput[] | null {
  const special = SPECIAL_KEYS[key];
  if (special !== undefined) {
    const text = key === "Enter" ? "\r" : undefined;
    return [
      { t: "key", type: text ? "keyDown" : "rawKeyDown", key, code: code ?? key, keyCode: special, modifiers, ...(text ? { text } : {}) },
      { t: "key", type: "keyUp", key, code: code ?? key, keyCode: special, modifiers },
    ];
  }
  if (key.length !== 1) return null;
  const keyCode = /[a-z0-9]/i.test(key) ? key.toUpperCase().charCodeAt(0) : 0;
  // A shortcut (cmd or ctrl held) is a key, not text.
  const shortcut = (modifiers & (2 | 4)) !== 0;
  return [
    { t: "key", type: shortcut ? "rawKeyDown" : "keyDown", key, code, keyCode, modifiers, ...(shortcut ? {} : { text: key }) },
    { t: "key", type: "keyUp", key, code, keyCode, modifiers },
  ];
}
