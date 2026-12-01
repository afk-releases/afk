"use client";

import { useEffect, useRef, useState, type RefObject } from "react";
import type { IBufferRange, ITheme, Terminal } from "@xterm/xterm";
import type { FitAddon } from "@xterm/addon-fit";
import type { WebglAddon } from "@xterm/addon-webgl";
import "@xterm/xterm/css/xterm.css";
import { readReply } from "@/lib/client-data";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";

/**
 * One shell, drawn. xterm.js in the browser, node-pty on the Mac, a websocket
 * between them (ADR 0031).
 *
 * The shell is not this component's — it lives in the server process and
 * outlives every mount of this. So the job here is narrow: attach, replay
 * what was missed, stream, and say honestly which of the three ways it can be
 * disconnected has happened.
 *
 * `@xterm/xterm` is imported for its side effects on the DOM and reaches for
 * `window` at module scope, so it is loaded inside the effect rather than at
 * the top of the file — the drawer is mounted in the root layout and would
 * otherwise be rendered on the server on every page.
 */

/** How the connection is going, which is the dot in the drawer's toolbar. */
export type Connection = "connecting" | "connected" | "reconnecting";

/**
 * The two things the phone's key bar needs of the shell on top (AFK-275): to
 * put bytes on the wire that no keyboard produced, and to paste.
 *
 * Paste goes through xterm rather than straight down the socket because
 * xterm has parsed the shell's own output and knows whether bracketed paste
 * is on; wrapping it here would mean guessing, and guessing wrong means a
 * multi-line clipboard running its lines.
 */
export interface TerminalHandle {
  send: (data: string) => void;
  paste: (text: string) => void;
}

/** Backoff between reconnection attempts, so a platform that is down is not hammered. */
const RETRY_MS = [500, 1_000, 2_000, 4_000, 8_000] as const;

/**
 * How many sockets in a row may close without ever opening, each after a
 * ticket that minted, before the drawer says the side port is refusing it.
 * A refused upgrade reaches the browser only as that close (AFK-1200).
 */
const REFUSED_AFTER = 3;

/**
 * Where the pointer rests on a link, and what the tooltip there says
 * (AFK-6419): the row's top and height, the pointer's left, all in the
 * view's own box, and the address where the text on screen isn't it.
 */
interface LinkHint {
  left: number;
  top: number;
  height: number;
  address: string | null;
}

/** How far a finger may move and still be a tap rather than a scroll. */
const TAP_SLOP_PX = 10;

export default function TerminalView({
  shellId,
  hidden,
  frozen,
  onConnection,
  onProblem,
  onExited,
  onGone,
  handle,
  transformInput,
}: {
  shellId: string;
  /**
   * The drawer is closed, or this is not the shell on top. A hidden terminal
   * still holds its websocket — that is what keeps the scrollback growing
   * without a replay on every tab switch — but it sends no resize, because a
   * pty has one size and the shell somebody is looking at should own it.
   */
  hidden: boolean;
  /**
   * This shell is over — it exited, or the server no longer has it. The
   * screen stays exactly as it was, because it is what you were reading; only
   * the reconnecting stops.
   */
  frozen: boolean;
  onConnection: (state: Connection) => void;
  /**
   * Something is wrong in a way that retrying will not mend — most of all,
   * the websocket server never having bound its port. Without this, that
   * reads as "reconnecting" for ever, which is the one failure here that
   * looks like patience rather than breakage.
   */
  onProblem: (problem: string | null) => void;
  /** The pty exited. The tab and its scrollback stay until you close them. */
  onExited: () => void;
  /**
   * The server does not have this shell. `afterDrop` says whether the
   * connection had failed first, which is the difference between afk having
   * restarted underneath it and somebody having closed the tab elsewhere.
   */
  onGone: (afterDrop: boolean) => void;
  /**
   * Filled in by whichever view is on top, and only while it is: the key bar
   * talks to one shell, the one you are looking at.
   */
  handle?: RefObject<TerminalHandle | null>;
  /**
   * Rewrites what the keyboard produced before it reaches the pty — the
   * phone's sticky ctrl, which turns the next `c` into an interrupt. Read
   * through a ref so arming it does not tear down the `onData` listener.
   */
  transformInput?: (data: string) => string;
}) {
  const host = useRef<HTMLDivElement>(null);
  const term = useRef<Terminal | null>(null);
  const fit = useRef<FitAddon | null>(null);
  const socket = useRef<WebSocket | null>(null);
  const [ready, setReady] = useState(false);
  const [hint, setHint] = useState<LinkHint | null>(null);
  // The link the pointer is over, as xterm last said, and whether that was
  // a tap asking rather than a pointer resting there.
  const hovered = useRef<string | null>(null);
  const probing = useRef(false);
  const transform = useRef(transformInput);
  useEffect(() => {
    transform.current = transformInput;
  });

  // One terminal per mounted shell, made once. Remounting it would throw away
  // the scrollback the browser has and force a full replay.
  useEffect(() => {
    let disposed = false;
    let instance: Terminal | null = null;
    void (async () => {
      const [{ Terminal: Xterm }, { FitAddon: Fit }, { WebLinksAddon: WebLinks }] = await Promise.all([
        import("@xterm/xterm"),
        import("@xterm/addon-fit"),
        import("@xterm/addon-web-links"),
      ]);
      if (disposed || !host.current) return;
      instance = new Xterm({
        theme: theme(),
        fontFamily: fontStack(),
        fontSize: 13,
        // One, not the 1.3 this was written with. xterm multiplies this by
        // the font's own line box, and Geist Mono's is already 1.3em — so a
        // cell is 17px for a 13px face, which is what iTerm draws at 100%.
        // The 1.3 was only ever compensating for the mis-measurement the
        // comment on `fontStack` describes, and against a correctly measured
        // cell it cost the drawer five of its eighteen rows.
        lineHeight: 1,
        // The server's ring buffer is the scrollback that survives a
        // reconnect; this is how much of it the browser keeps on screen.
        scrollback: 5_000,
        cursorBlink: true,
        allowProposedApi: true,
        // A link the program marks itself (OSC 8, as `gh` prints). Handing
        // xterm a handler is what keeps its own confirm() from showing, and
        // with `allowNonHttpProtocols` left off it offers only http(s).
        linkHandler: {
          activate: (event, uri) => follow(event, uri),
          hover: (event, uri, range) => over(event, uri, range, true),
          leave: () => off(),
        },
      });
      const fitAddon = new Fit();
      instance.loadAddon(fitAddon);
      // A URL in plain output, found by the add-on's own pattern.
      instance.loadAddon(
        new WebLinks((event, uri) => follow(event, uri), {
          hover: (event, uri, range) => over(event, uri, range, false),
          leave: () => off(),
        }),
      );
      instance.open(host.current);
      term.current = instance;
      fit.current = fitAddon;
      setReady(true);
    })();
    return () => {
      disposed = true;
      instance?.dispose();
      term.current = null;
      fit.current = null;
    };
  }, []);

  // The WebGL renderer, loaded for the glyphs rather than for the speed.
  //
  // xterm's DOM renderer draws every character with the font, and neither
  // Geist Mono nor the ui-monospace behind it has the powerline range — so
  // the arrow that ends a prompt segment (U+E0B0) came out as an empty cell
  // against iTerm's MesloLGMDZForPowerline. This renderer draws that range
  // and the box-drawing one itself, from `customGlyphs`, with no font asked
  // for, so the phone gets them too. Nerd Font icons past that range are
  // still undrawn; shipping a symbols font was considered and declined.
  //
  // Attached only while this is the view on screen, which is the same rule
  // the resize follows above — only the shell you are looking at owns the
  // size, and only the one you are looking at needs drawing. It is also what
  // keeps the context cap out of reach: a browser holds about sixteen live
  // WebGL contexts and fewer on iOS, `MAX_SHELLS` is sixteen, and every
  // shell's view stays mounted, so one context per view would sit exactly on
  // the cap and the last shell opened would go blank. One per page cannot.
  // The swap costs a redraw from the buffer the browser already has: no
  // replay, and nothing asked of the server.
  useEffect(() => {
    if (!ready || hidden) return;
    const terminal = term.current;
    if (!terminal) return;
    let cancelled = false;
    let addon: WebglAddon | null = null;
    void (async () => {
      const { WebglAddon: Webgl } = await import("@xterm/addon-webgl");
      if (cancelled) return;
      const next = new Webgl();
      // The context can be taken away from under a live renderer — another
      // tab wanting one, the GPU process restarting. Disposing the addon
      // puts the DOM renderer back, which is a terminal that draws every
      // glyph but the powerline ones; leaving it would be a blank canvas.
      next.onContextLoss(() => next.dispose());
      try {
        terminal.loadAddon(next);
      } catch {
        // No WebGL2 on this browser at all — activation is what throws.
        // Nothing else changes: the DOM renderer stays and the only thing
        // lost is the range it could never draw anyway.
        return;
      }
      addon = next;
    })();
    return () => {
      cancelled = true;
      addon?.dispose();
    };
  }, [ready, hidden]);

  // Attach, and keep attaching: a dropped socket is the ordinary case (a
  // closed lid, a phone changing network), and the shell is still running on
  // the Mac with its output waiting in the ring buffer.
  useEffect(() => {
    if (!ready || frozen) return;
    let closed = false;
    let attempt = 0;
    let dropped = false;
    let refused = 0;
    let retry: NodeJS.Timeout | null = null;

    async function connect() {
      if (closed) return;
      onConnection(attempt === 0 ? "connecting" : "reconnecting");
      let ticket: { ticket: string; port: number };
      try {
        const res = await fetch("/api/terminal/ticket", { method: "POST" });
        // A reply that isn't afk's JSON (a door's 504) is put in words, never
        // left to the browser's parser (AFK-4624).
        const reply = await readReply<{ ticket: string; port: number }>(res);
        if (!reply.ok) {
          // The route answered and said no. That is a standing condition —
          // the websocket server did not bind, most likely — so it is worth
          // saying out loud while the retries carry on underneath.
          onProblem(reply.line);
          return later();
        }
        ticket = reply.data;
      } catch {
        // No answer at all: afk is restarting. Ordinary, and transient.
        return later();
      }
      if (closed) return;
      let ws: WebSocket;
      try {
        // The constructor itself can throw — a browser refusing the scheme,
        // a content policy, an extension. Left uncaught it would end the
        // retry loop for good and leave the drawer reading "reconnecting"
        // until the page was reloaded, which is the one failure here that
        // looks like a hang rather than an error.
        ws = new WebSocket(wsUrl(shellId, ticket));
      } catch {
        return later();
      }
      ws.binaryType = "arraybuffer";
      socket.current = ws;
      let opened = false;
      ws.onopen = () => {
        opened = true;
        attempt = 0;
        refused = 0;
        onProblem(null);
        onConnection("connected");
        // Every attach starts with the whole scrollback the server kept, so
        // the screen this view already drew goes first: written over it, a
        // reconnect's replay put the prompt and a placed command again on
        // the line they already held (AFK-6417, ADR 0083). The first attach
        // has nothing to clear.
        term.current?.reset();
        sendSize();
      };
      ws.onmessage = (event) => {
        if (event.data instanceof ArrayBuffer) {
          term.current?.write(new Uint8Array(event.data));
          return;
        }
        const message = parse(event.data);
        // The replay has finished and the live stream starts here, so this is
        // the one moment worth scrolling for — doing it per frame would fight
        // anyone reading further up.
        if (message?.type === "replayed") term.current?.scrollToBottom();
        if (message?.type === "exit") onExited();
        if (message?.type === "gone") {
          closed = true;
          onGone(dropped);
        }
      };
      ws.onclose = () => {
        socket.current = null;
        dropped = true;
        // The ticket minted, so afk is up, yet the socket closed before it
        // opened: the side port said no, and the browser is told nothing
        // more. Once is a restart's race; again and again is a standing
        // refusal, and only the server's log says why.
        if (!opened && ++refused >= REFUSED_AFTER) {
          onProblem("afk is refusing the terminal's connection — the server's log shows why");
        }
        later();
      };
      ws.onerror = () => ws.close();
    }

    function later() {
      if (closed) return;
      onConnection("reconnecting");
      const wait = RETRY_MS[Math.min(attempt, RETRY_MS.length - 1)];
      attempt += 1;
      retry = setTimeout(() => void connect(), wait);
    }

    void connect();
    return () => {
      closed = true;
      if (retry) clearTimeout(retry);
      socket.current?.close();
      socket.current = null;
    };
    // The callbacks are the drawer's own and stable across its renders;
    // naming them here would tear the socket down and rebuild it on every
    // keystroke the drawer re-renders for.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, shellId, frozen]);

  // Keystrokes out, as bytes — the same shape the pty produces, so nothing on
  // either side has to know where a character begins.
  useEffect(() => {
    if (!ready || !term.current) return;
    const listener = term.current.onData((data) => {
      const ws = socket.current;
      if (ws?.readyState !== WebSocket.OPEN) return;
      ws.send(new TextEncoder().encode(transform.current ? transform.current(data) : data));
    });
    return () => listener.dispose();
  }, [ready]);

  // The key bar's handle on this shell, held only while this is the view on
  // top. A hidden terminal keeps its socket but must not answer for keys
  // pressed against the one you can see.
  useEffect(() => {
    if (!handle || hidden || !ready) return;
    handle.current = {
      send: (data) => {
        const ws = socket.current;
        if (ws?.readyState === WebSocket.OPEN) ws.send(new TextEncoder().encode(data));
      },
      paste: (text) => term.current?.paste(text),
    };
    return () => {
      handle.current = null;
    };
  }, [handle, hidden, ready]);

  // A link opens on ⌘-click on a Mac and Ctrl-click elsewhere, as VS Code's
  // terminal does; a plain click goes on selecting and focusing.
  function follow(event: MouseEvent, uri: string) {
    if (isMac() ? event.metaKey : event.ctrlKey) openLink(uri);
  }

  function over(event: MouseEvent, uri: string, range: IBufferRange, marked: boolean) {
    hovered.current = uri;
    if (probing.current) return;
    const terminal = term.current;
    const screen = terminal?.element?.querySelector(".xterm-screen");
    if (!terminal || !screen || !host.current) return;
    const box = host.current.getBoundingClientRect();
    const rows = screen.getBoundingClientRect();
    const height = rows.height / terminal.rows;
    const row = height > 0 ? Math.floor((event.clientY - rows.top) / height) : 0;
    const text = marked ? textOf(terminal, range) : uri;
    setHint({
      left: event.clientX - box.left,
      top: rows.top - box.top + row * height,
      height,
      address: text.trim() === uri ? null : uri,
    });
  }

  function off() {
    hovered.current = null;
    setHint(null);
  }

  // On the phone a tap on a link opens it. xterm would take the tap as a
  // click and focus its textarea, raising the keyboard, so a tap is asked
  // about first: a mouse move where the finger lifted, which xterm answers
  // with a link's hover or nothing. On a link the tap goes no further, so
  // the keyboard and the key bar stay as they were; anywhere else it does
  // what it always did.
  useEffect(() => {
    const element = host.current;
    if (!ready || !element) return;
    let start: { x: number; y: number } | null = null;
    const down = (event: TouchEvent) => {
      const touch = event.touches.length === 1 ? event.touches[0] : null;
      start = touch ? { x: touch.clientX, y: touch.clientY } : null;
    };
    const up = (event: TouchEvent) => {
      const touch = event.changedTouches[0];
      const target = term.current?.element;
      if (!start || !touch || !target) return;
      if (Math.hypot(touch.clientX - start.x, touch.clientY - start.y) > TAP_SLOP_PX) return;
      probing.current = true;
      try {
        target.dispatchEvent(
          new MouseEvent("mousemove", { bubbles: true, clientX: touch.clientX, clientY: touch.clientY }),
        );
      } finally {
        probing.current = false;
      }
      const uri = hovered.current;
      if (!uri) return;
      event.preventDefault();
      event.stopPropagation();
      openLink(uri);
    };
    element.addEventListener("touchstart", down, { capture: true, passive: true });
    element.addEventListener("touchend", up, { capture: true, passive: false });
    return () => {
      element.removeEventListener("touchstart", down, { capture: true });
      element.removeEventListener("touchend", up, { capture: true });
    };
  }, [ready]);

  function sendSize() {
    const ws = socket.current;
    if (hidden || !fit.current || !term.current || ws?.readyState !== WebSocket.OPEN) return;
    fit.current.fit();
    ws.send(JSON.stringify({ type: "resize", cols: term.current.cols, rows: term.current.rows }));
  }

  // The drawer is dragged, the window changes, or this tab comes to the top.
  useEffect(() => {
    if (!ready || hidden || !host.current) return;
    sendSize();
    const observer = new ResizeObserver(() => sendSize());
    observer.observe(host.current);
    return () => observer.disconnect();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, hidden]);

  // Kept mounted rather than unmounted when it is not on top: a torn-down
  // terminal loses its screen and has to replay the whole buffer to get it
  // back, which on a tailnet connection is visible.
  return (
    <div className={`relative h-full w-full min-h-0 ${hidden ? "hidden" : ""}`} data-shell={shellId}>
      <div ref={host} className="h-full w-full px-3 py-2" />
      {hint && !hidden && (
        <Tooltip open>
          <TooltipTrigger
            render={
              <span
                aria-hidden
                data-testid="link-hint-anchor"
                className="pointer-events-none absolute w-px"
                style={{ left: hint.left, top: hint.top, height: hint.height }}
              />
            }
          />
          <TooltipContent className="flex-col items-start">
            <span>{isMac() ? "⌘-click" : "Ctrl-click"} to open in a new tab</span>
            {hint.address && <span className="break-all">{hint.address}</span>}
          </TooltipContent>
        </Tooltip>
      )}
    </div>
  );
}

/** A Mac, where ⌘ is the key that opens a link rather than Ctrl. */
function isMac(): boolean {
  return /Mac|iPhone|iPad|iPod/.test(navigator.platform || navigator.userAgent);
}

/**
 * Opens a link in a tab of its own, with no opener and no referrer, and only
 * where it is a web address: the add-ons offer nothing else, and this is the
 * one place that would open whatever they did.
 */
export function openLink(uri: string): void {
  let url: URL;
  try {
    url = new URL(uri);
  } catch {
    return;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return;
  window.open(url.href, "_blank", "noopener,noreferrer");
}

/** What a link's cells read on screen, across the rows it wraps over. */
function textOf(terminal: Terminal, range: IBufferRange): string {
  const buffer = terminal.buffer.active;
  let text = "";
  for (let y = range.start.y; y <= range.end.y; y++) {
    const line = buffer.getLine(y - 1);
    if (!line) continue;
    const from = y === range.start.y ? range.start.x - 1 : 0;
    const to = y === range.end.y ? range.end.x : terminal.cols;
    text += line.translateToString(true, from, to);
  }
  return text;
}

/**
 * The font, resolved rather than named.
 *
 * Everywhere else in this app the mono face is written `var(--font-geist-mono)`
 * and that is right, because everywhere else it lands in CSS. A canvas font
 * string is not CSS: it does not resolve `var()`, so under the WebGL renderer
 * the glyphs were drawn in whatever the browser fell back to while the cell
 * width went on being measured from Geist Mono through a DOM probe — the same
 * characters, spread across cells too wide for them. `next/font` puts the real
 * family name in that custom property on `<html>`, so read it and hand xterm
 * something a canvas can parse.
 */
export function fontStack(): string {
  const resolved = getComputedStyle(document.documentElement)
    .getPropertyValue("--font-geist-mono")
    .trim();
  return [resolved, "ui-monospace", "monospace"].filter(Boolean).join(", ");
}

/**
 * The terminal's colours, read from the app's own tokens rather than written
 * out here again: `globals.css` is where this product's palette lives, and a
 * second copy of it in a component is the thing AGENTS.md keeps a list of.
 *
 * The four the drawer has always read keep a literal fallback, because a
 * terminal with no ground and no text is unreadable. The sixteen ANSI slots
 * do not need one: a missing token leaves that slot at xterm's own default,
 * which is where all sixteen sat until AFK-295 — so the worst a stylesheet
 * that has not arrived can do is the behaviour this replaced.
 */
export function theme(): ITheme {
  const style = getComputedStyle(document.documentElement);
  const token = (name: string) => style.getPropertyValue(name).trim() || undefined;
  return {
    background: token("--background") ?? "#11111b",
    foreground: token("--foreground") ?? "#cdd6f4",
    cursor: token("--primary") ?? "#cba6f7",
    selectionBackground: token("--border") ?? "#313244",
    black: token("--term-black"),
    red: token("--term-red"),
    green: token("--term-green"),
    yellow: token("--term-yellow"),
    blue: token("--term-blue"),
    magenta: token("--term-magenta"),
    cyan: token("--term-cyan"),
    white: token("--term-white"),
    brightBlack: token("--term-bright-black"),
    brightRed: token("--term-bright-red"),
    brightGreen: token("--term-bright-green"),
    brightYellow: token("--term-bright-yellow"),
    brightBlue: token("--term-bright-blue"),
    brightMagenta: token("--term-bright-magenta"),
    brightCyan: token("--term-bright-cyan"),
    brightWhite: token("--term-bright-white"),
  };
}

/**
 * Where to reach the websocket, decided by how this page was reached.
 *
 * Over https the page came through Tailscale Serve, which is mounted at `/ws`
 * over the whole side port and strips that prefix before proxying — so the
 * server sees `/pty/<id>`, exactly what a browser on the Mac asks it for
 * directly. Over http there is no proxy and the port from the ticket is dialled
 * on loopback.
 */
function wsUrl(shellId: string, ticket: { ticket: string; port: number }): string {
  const query = `?t=${encodeURIComponent(ticket.ticket)}`;
  if (location.protocol === "https:") {
    return `wss://${location.host}/ws/pty/${shellId}${query}`;
  }
  return `ws://127.0.0.1:${ticket.port}/pty/${shellId}${query}`;
}

function parse(data: unknown): { type?: string } | null {
  try {
    return JSON.parse(String(data));
  } catch {
    return null;
  }
}
