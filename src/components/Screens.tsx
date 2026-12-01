"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { ChevronLeft, Circle, CornerDownLeft, Delete, Globe, Hand, KeyboardOff, Monitor, RotateCw, Smartphone, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  hostOf,
  keyPress,
  modifiersOf,
  fromDevicePoint,
  openScreenSocket,
  rotateScreen,
  setControl,
  simulatorLabel,
  tillLabel,
  toDevicePoint,
  useScreens,
  type BrowserScreen,
  type KeyInput,
  type Rotation,
  type Screen,
  type SimulatorScreen,
  type TillScreen,
} from "@/lib/screens-client";
import { ATTEMPT_DEADLINE_MS, useAgainWhile, useDetail } from "@/lib/client-data";
import type { RoleScope } from "@/lib/domain/jobs";
import { useWrite } from "./useWrite";
import { relativeTime } from "./relative-time";
import { useKeyboardInset } from "./keyboard-inset";
import { ReadFailed } from "./Loading";

/**
 * A session's screens in afk (AFK-613, the *Session screens* canvas): its
 * browser runs headless on the Mac, and shows here instead — a strip of live
 * thumbnails under the session header (frame 1), a view that takes the host
 * page's left side beside the transcript (frames 2 and 3), and on a phone a
 * full-screen sheet with the terminal's key bar (frames 4–6).
 *
 * You watch first (Decided 2): input reaches a page only after *Take
 * control*, and the server checks that, not this. While you have control
 * the session's browser calls wait, and only *Hand back* lets them go
 * (Decided 9), so closing the view hands nothing back and the thumbnail
 * keeps saying so.
 *
 * Taking control is for trying something by hand, never for signing in for
 * the session (AFK-682): no page in a session's browser is signed in as a
 * person, so *Open on this Mac* and the passkey notice (AFK-610) went.
 *
 * Pictures stream only while one is on somebody's screen: a thumbnail
 * scrolled away, a folded strip, a hidden tab and a closed view all close
 * their socket, which stops Chrome's screencast.
 *
 * A session's own simulator (AFK-611) is a screen beside its browser: a
 * thumbnail named by its device and app, a tab in the view, drawn in a bezel
 * with Home and Rotate under it, and the same control. Rotate turns the
 * picture, never the device.
 */

/** The view: which session's screen is open, on which page, from whose header. */
interface Viewer {
  sessionId: string;
  pageId: string | null;
  /** The band's words while you have control, in place of Screens' own: a click op's sign-in line (AFK-10221). */
  note?: string;
}

interface ScreensCtx {
  viewer: Viewer | null;
  open: (viewer: Viewer) => void;
  close: () => void;
  /** Sessions whose header is on the page: a view opens only beside its own transcript. */
  shown: ReadonlySet<string>;
  show: (sessionId: string) => () => void;
  /** How many host pages have a left side to give the view. */
  hosts: number;
  host: () => () => void;
}

const Ctx = createContext<ScreensCtx | null>(null);

/** The open view, and the ways to change it; null outside the provider. */
export function useScreenViewer(): ScreensCtx | null {
  return useContext(Ctx);
}

/** Whether the window is wide enough for the desktop view: the terminal's own `lg` line. */
function useWide(): boolean | null {
  const [wide, setWide] = useState<boolean | null>(null);
  useEffect(() => {
    const query = window.matchMedia("(min-width: 1024px)");
    const read = () => setWide(query.matches);
    read();
    query.addEventListener("change", read);
    return () => query.removeEventListener("change", read);
  }, []);
  return wide;
}

/**
 * Holds the open view for the whole app, beside the terminal's provider. A
 * host page puts `ScreenHost` round its left side; on a phone, or on a page
 * with no host, the view is a full-screen sheet instead.
 */
export function ScreensProvider({ children }: { children: ReactNode }) {
  const [viewer, setViewer] = useState<Viewer | null>(null);
  const [shown, setShown] = useState<ReadonlyMap<string, number>>(new Map());
  const [hosts, setHosts] = useState(0);
  const show = useCallback((sessionId: string) => {
    setShown((m) => new Map(m).set(sessionId, (m.get(sessionId) ?? 0) + 1));
    return () =>
      setShown((m) => {
        const next = new Map(m);
        const n = (next.get(sessionId) ?? 1) - 1;
        if (n <= 0) next.delete(sessionId);
        else next.set(sessionId, n);
        return next;
      });
  }, []);
  const host = useCallback(() => {
    setHosts((n) => n + 1);
    return () => setHosts((n) => n - 1);
  }, []);
  const value = useMemo<ScreensCtx>(
    () => ({
      viewer,
      open: (next: Viewer) => setViewer(next),
      close: () => setViewer(null),
      shown: new Set(shown.keys()),
      show,
      hosts,
      host,
    }),
    [viewer, shown, show, hosts, host],
  );
  return (
    <Ctx.Provider value={value}>
      {children}
      <ScreenSheet />
    </Ctx.Provider>
  );
}

/**
 * A host page's left side (Activity's board and pane, the product Todos
 * tab's list and pane, Explorations' list): the view takes its place on
 * desktop while it is open on a session shown here, and × gives it back.
 */
export function ScreenHost({ children }: { children: ReactNode }) {
  const ctx = useContext(Ctx);
  const wide = useWide();
  const register = ctx?.host;
  useEffect(() => register?.(), [register]);
  const viewer = ctx?.viewer ?? null;
  const open = !!ctx && !!viewer && wide === true && ctx.shown.has(viewer.sessionId);
  // Hidden rather than unmounted, so the board keeps its scroll and its
  // selection for when × gives the side back.
  return (
    <>
      <div className={open ? "hidden" : "contents"}>{children}</div>
      {open && viewer && <ScreenView viewer={viewer} />}
    </>
  );
}

/** The phone's full-screen view, and the desktop's on a page with no host. */
function ScreenSheet() {
  const ctx = useContext(Ctx);
  const wide = useWide();
  const viewer = ctx?.viewer ?? null;
  if (!ctx || !viewer || wide === null) return null;
  if (wide && ctx.hosts > 0 && ctx.shown.has(viewer.sessionId)) return null;
  if (!ctx.shown.has(viewer.sessionId)) return null;
  return wide ? (
    <div className="fixed inset-0 z-50 flex bg-background">
      <ScreenView viewer={viewer} />
    </div>
  ) : (
    <PhoneView viewer={viewer} />
  );
}

/** Per viewer, one key for every session (AFK-605): the strip folded away. */
const FOLD_KEY = "afk.screensFolded";

function readFolded(): boolean {
  try {
    return localStorage.getItem(FOLD_KEY) === "1";
  } catch {
    return false;
  }
}

function writeFolded(folded: boolean): void {
  try {
    if (folded) localStorage.setItem(FOLD_KEY, "1");
    else localStorage.removeItem(FOLD_KEY);
  } catch {
    // A private window: the fold lasts as long as the page.
  }
}

/**
 * The header's half: a session's screens while it is live, and whether the
 * strip is folded. `SessionHeader` draws the button from it and the strip
 * under itself, so every session view gets both.
 */
export function useSessionScreens(sessionId: string | null, live: boolean) {
  const screens = useScreens(sessionId, live);
  const [folded, setFolded] = useState(false);
  useEffect(() => setFolded(readFolded()), []);
  const ctx = useContext(Ctx);
  const show = ctx?.show;
  useEffect(() => (sessionId && show ? show(sessionId) : undefined), [sessionId, show]);
  const toggle = useCallback(() => {
    setFolded((f) => {
      writeFolded(!f);
      return !f;
    });
  }, []);
  return { screens, folded, toggle };
}

/** *Screens* with the count, in the session header: shown only while a screen is open. */
export function ScreensButton({ count, folded, onToggle }: { count: number; folded: boolean; onToggle: () => void }) {
  if (count === 0) return null;
  return (
    <button
      onClick={onToggle}
      aria-expanded={!folded}
      title={folded ? "Show this session's screens" : "Fold this session's screens away"}
      className="flex h-11 shrink-0 items-center gap-1 rounded-[5px] border border-primary/30 bg-primary-soft px-2 text-xs text-foreground hover:bg-primary/20 lg:h-[26px]"
    >
      <Monitor className="size-3.5" aria-hidden />
      <span className="sr-only">Screens</span>
      {count}
    </button>
  );
}

/** The strip: one live thumbnail per screen, named and saying when the session last acted on it. */
export function ScreenStrip({ sessionId, screens, folded }: { sessionId: string; screens: Screen[]; folded: boolean }) {
  const ctx = useContext(Ctx);
  if (screens.length === 0 || folded) return null;
  return (
    <div className="grid shrink-0 grid-cols-2 gap-2 border-b border-border bg-card px-3 py-2.5">
      {screens.map((screen) => (
        <Thumbnail
          key={screen.id}
          screen={screen}
          sessionId={sessionId}
          on={ctx?.viewer?.sessionId === sessionId}
          onOpen={() => ctx?.open({ sessionId, pageId: screen.kind === "browser" ? null : screen.id })}
        />
      ))}
    </div>
  );
}

function Thumbnail({ screen, sessionId, on, onOpen }: { screen: Screen; sessionId: string; on: boolean; onOpen: () => void }) {
  const page = screen.kind === "browser" ? screen.pages[0] : undefined;
  const ref = useRef<HTMLButtonElement>(null);
  const visible = useOnScreen(ref);
  return (
    <button
      ref={ref}
      onClick={onOpen}
      title="Open this screen"
      className={`grid min-w-0 gap-1.5 rounded-lg border bg-secondary p-1.5 text-left hover:border-primary/60 ${
        on ? "border-primary ring-1 ring-primary" : "border-border"
      }`}
    >
      <div className="flex h-24 items-center justify-center overflow-hidden rounded-[5px] bg-black/60">
        {visible &&
          (screen.kind === "till" ? (
            <TillStill sessionId={sessionId} screen={screen} fill />
          ) : screen.kind === "simulator" ? (
            <SimPicture sessionId={sessionId} screen={screen} width={200} interactive={false} fill />
          ) : (
            page && <Picture sessionId={sessionId} pageId={page.id} width={360} interactive={false} />
          ))}
      </div>
      <div className="flex min-w-0 items-center gap-1.5 text-xs">
        {screen.kind === "till" ? (
          <>
            <Smartphone className="size-3.5 shrink-0" aria-hidden />
            <span className="truncate">{tillLabel(screen)}</span>
          </>
        ) : screen.kind === "simulator" ? (
          <>
            <Smartphone className="size-3.5 shrink-0" aria-hidden />
            <span className="truncate">{simulatorLabel(screen)}</span>
          </>
        ) : (
          <>
            <Globe className="size-3.5 shrink-0" aria-hidden />
            <span className="truncate">Browser · {page ? hostOf(page.url) : "…"}</span>
          </>
        )}
      </div>
      <div className="flex items-center gap-1.5 text-2xs text-muted-foreground">
        <LiveDot idle={!screen.control && !screen.lastAction} />
        {screen.kind === "till" ? (
          <span>a still, every few seconds</span>
        ) : screen.control ? (
          <span className="font-medium text-primary">You have control</span>
        ) : (
          <span>{actedLine(screen)}</span>
        )}
      </div>
    </button>
  );
}

/** How often a till's still is taken again while someone watches it. */
const TILL_STILL_MS = 3000;

/**
 * A physical till's screen (AFK-645): a screenshot through the Mac it is
 * paired with, taken again every few seconds while it is on screen and the
 * tab is visible. No control: taps are a person's at the till.
 */
function TillStill({ sessionId, screen, fill }: { sessionId: string; screen: TillScreen; fill?: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  const on = useOnScreen(ref);
  const pageVisible = usePageVisible();
  const [n, setN] = useState(0);
  const [failed, setFailed] = useState(false);
  const [loaded, setLoaded] = useState(false);
  useEffect(() => {
    if (!on || !pageVisible) return;
    const timer = setInterval(() => setN((x) => x + 1), TILL_STILL_MS);
    return () => clearInterval(timer);
  }, [on, pageVisible]);
  const src = `/api/sessions/${sessionId}/screens/till/${screen.lease}?n=${n}`;
  return (
    <div ref={ref} className={`flex items-center justify-center ${fill ? "h-full w-full" : "max-h-full max-w-full"}`}>
      {on && (
        // eslint-disable-next-line @next/next/no-img-element
        <img
          src={src}
          alt={`The till ${screen.name}'s screen`}
          className={`object-contain ${fill ? "h-full w-full" : "max-h-[calc(100vh-12rem)] max-w-full rounded-[2rem] border-[6px] border-black/80"}`}
          onLoad={() => {
            setLoaded(true);
            setFailed(false);
          }}
          onError={() => setFailed(true)}
          hidden={!loaded && !failed}
        />
      )}
      {!loaded && !failed && <span className="p-4 text-xs text-muted-foreground">Taking a picture…</span>}
      {failed && !loaded && <span className="p-4 text-xs text-muted-foreground">The till sent no picture.</span>}
    </div>
  );
}

/** "clicked just now", "read 40s ago": the session's last act on the screen. */
function actedLine(screen: Screen): string {
  if (!screen.lastAction) return "open";
  return `${screen.lastAction.verb} ${relativeTime(screen.lastAction.at)}`;
}

function LiveDot({ idle }: { idle?: boolean }) {
  return (
    <span
      aria-hidden
      className={`size-1.5 shrink-0 rounded-full ${idle ? "bg-muted-foreground/50" : "bg-primary shadow-[0_0_0_3px_var(--primary-soft)]"}`}
    />
  );
}

/** Whether an element is on screen: a thumbnail scrolled away streams nothing. */
function useOnScreen(ref: React.RefObject<Element | null>): boolean {
  const [on, setOn] = useState(false);
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof IntersectionObserver === "undefined") {
      setOn(true);
      return;
    }
    const io = new IntersectionObserver(([entry]) => setOn(entry.isIntersecting));
    io.observe(el);
    return () => io.disconnect();
  }, [ref]);
  return on;
}

/** Whether the tab is visible: a hidden one streams nothing. */
function usePageVisible(): boolean {
  const [visible, setVisible] = useState(true);
  useEffect(() => {
    const read = () => setVisible(!document.hidden);
    read();
    document.addEventListener("visibilitychange", read);
    return () => document.removeEventListener("visibilitychange", read);
  }, []);
  return visible;
}

/** What a picture's socket hands its owner: a way to send input. */
interface PictureHandle {
  send: (input: object) => void;
}

/**
 * One screen's socket, while mounted and the tab is visible: each frame to
 * `onFrame`, the size its frames say they are (CSS pixels for a page, points
 * for a simulator), where the session last clicked or tapped, and a way to
 * send input.
 */
function useScreenSocket(
  sessionId: string,
  pageId: string,
  width: number,
  onFrame: (frame: Blob) => void,
  handle?: React.MutableRefObject<PictureHandle | null>,
) {
  const visible = usePageVisible();
  const [gone, setGone] = useState(false);
  // Why the stream couldn't open, in failureLine's words: a refused ticket, or a socket that closed before it opened (AFK-8509).
  // A stream that failed opens again, one try at a time and backing off to the minute (AFK-9351), the line standing until one opens.
  const [failure, setFailure] = useState<string | null>(null);
  const { tries, reading } = useAgainWhile(failure !== null && visible, `${sessionId}/${pageId}/${width}`);
  const size = useRef({ w: 0, h: 0 });
  const [ring, setRing] = useState<{ x: number; y: number; at: number } | null>(null);
  const ws = useRef<WebSocket | null>(null);
  const frame = useRef(onFrame);
  frame.current = onFrame;

  useEffect(() => {
    if (!visible) return;
    let stopped = false;
    let late = false;
    let opened = false;
    let socket: WebSocket | null = null;
    // The try ends when the socket opens or fails, at its deadline, or at the clean-up.
    let settle = () => {};
    void reading(
      new Promise<void>((resolve) => {
        settle = resolve;
      }),
    );
    // A socket that hasn't opened by its deadline is closed, and says so (AFK-9351).
    const deadline = setTimeout(() => {
      if (opened) return;
      late = true;
      socket?.close();
      if (!stopped) setFailure(NO_ANSWER);
      settle();
    }, ATTEMPT_DEADLINE_MS);
    setGone(false);
    void openScreenSocket(sessionId, pageId, width * (window.devicePixelRatio > 1 ? 2 : 1))
      .then((s) => {
        if (stopped || late) {
          s.close();
          return;
        }
        socket = s;
        ws.current = s;
        // Connecting… holds only until the socket opens; one that fails first says so.
        s.onopen = () => {
          opened = true;
          clearTimeout(deadline);
          setFailure(null);
          settle();
        };
        s.onerror = s.onclose = () => {
          if (!opened && !stopped) setFailure(NO_ANSWER);
          settle();
        };
        s.onmessage = (event) => {
          if (typeof event.data === "string") {
            try {
              const message = JSON.parse(event.data);
              if (message.type === "frame") size.current = { w: message.w, h: message.h };
              else if (message.type === "click") setRing({ x: message.x, y: message.y, at: Date.now() });
              else if (message.type === "gone") setGone(true);
            } catch {
              // Not ours.
            }
            return;
          }
          frame.current(event.data as Blob);
        };
      })
      // The ticket's refusal, already in failureLine's words (AFK-4706).
      .catch((e: unknown) => {
        if (!stopped && !late) setFailure(e instanceof Error && e.message ? e.message : NO_ANSWER);
        settle();
      });
    return () => {
      stopped = true;
      clearTimeout(deadline);
      settle();
      socket?.close();
      ws.current = null;
    };
  }, [sessionId, pageId, width, visible, tries, reading]);

  const send = useCallback((input: object) => {
    const s = ws.current;
    if (s && s.readyState === WebSocket.OPEN) s.send(JSON.stringify(input));
  }, []);
  useEffect(() => {
    if (!handle) return;
    handle.current = { send };
    return () => {
      handle.current = null;
    };
  }, [handle, send]);
  return { gone, failure, size, ring, send };
}

/** What a stream that never opened reads, as `failureLine` words a request with no answer. */
const NO_ANSWER = "afk couldn't be reached.";

/**
 * One page, live. Connects while mounted and the tab is visible, shows each
 * frame as it comes, rings where the session last clicked, and — when
 * `interactive` — turns your mouse, wheel and keys into input on the page,
 * in the page's own CSS pixels.
 */
function Picture({
  sessionId,
  pageId,
  width,
  interactive,
  handle,
  onKeyboard,
}: {
  sessionId: string;
  pageId: string;
  width: number;
  interactive: boolean;
  handle?: React.MutableRefObject<PictureHandle | null>;
  /** A tap on the page, on a phone: bring the keyboard up for whatever it focused. */
  onKeyboard?: () => void;
}) {
  const [src, setSrc] = useState<string | null>(null);
  const last = useRef<string | null>(null);
  const img = useRef<HTMLImageElement>(null);
  const { gone, failure, size, ring, send } = useScreenSocket(
    sessionId,
    pageId,
    width,
    (blob) => {
      const url = URL.createObjectURL(blob);
      if (last.current) URL.revokeObjectURL(last.current);
      last.current = url;
      setSrc(url);
    },
    handle,
  );
  useEffect(
    () => () => {
      if (last.current) URL.revokeObjectURL(last.current);
    },
    [],
  );

  /** A point on the picture, in the page's CSS pixels. */
  const at = (clientX: number, clientY: number) => {
    const box = img.current?.getBoundingClientRect();
    const { w, h } = size.current;
    if (!box || !w || !h || box.width === 0) return null;
    return { x: ((clientX - box.left) / box.width) * w, y: ((clientY - box.top) / box.height) * h };
  };

  // The wheel is a non-passive listener of its own, since React's is passive
  // and a scroll on the page must not also scroll afk.
  useEffect(() => {
    const el = img.current;
    if (!el || !interactive) return;
    const onWheel = (e: WheelEvent) => {
      const point = at(e.clientX, e.clientY);
      if (!point) return;
      e.preventDefault();
      send({ t: "wheel", ...point, dx: e.deltaX, dy: e.deltaY });
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  });

  const moving = useRef(0);
  // The keyboard comes up on the tap's click, not its pointerup: the
  // browser's own mousedown after a touch takes the focus back otherwise,
  // and the click is still the gesture iOS asks for before showing it.
  const tapped = useRef(false);
  const onClick = () => {
    if (!tapped.current) return;
    tapped.current = false;
    onKeyboard?.();
  };
  const onPointer = (type: "mousePressed" | "mouseReleased" | "mouseMoved") => (e: React.PointerEvent) => {
    if (!interactive) return;
    const point = at(e.clientX, e.clientY);
    if (!point) return;
    // A finger is a tap or a pinch, and a pinch zooms your view, not the
    // page (frame 5): so a touch clicks only on lifting, whole, and a
    // gesture the browser took over (a cancelled pointer) sends nothing.
    if (e.pointerType === "touch") {
      if (type !== "mouseReleased" || !e.isPrimary) return;
      send({ t: "mouse", type: "mouseMoved", ...point });
      send({ t: "mouse", type: "mousePressed", ...point, button: "left", clickCount: 1 });
      send({ t: "mouse", type: "mouseReleased", ...point, button: "left", clickCount: 1 });
      tapped.current = true;
      return;
    }
    if (type === "mouseMoved") {
      // One move a frame is plenty for hovering.
      if (moving.current) return;
      moving.current = requestAnimationFrame(() => (moving.current = 0));
    }
    if (type === "mousePressed") {
      // The press is the page's, not afk's, so nothing here takes focus by
      // default; the view's stage does, so the keys that follow reach it.
      e.preventDefault();
      (e.currentTarget.closest("[tabindex]") as HTMLElement | null)?.focus();
      send({ t: "mouse", type: "mouseMoved", ...point });
    }
    const button = e.button === 2 ? "right" : e.button === 1 ? "middle" : "left";
    send({ t: "mouse", type, ...point, button, clickCount: type === "mouseMoved" ? 0 : Math.max(1, e.detail || 1), modifiers: modifiersOf(e) });
  };

  const showRing = ring && Date.now() - ring.at < 4000 && size.current.w > 0;
  return (
    <div className="relative flex max-h-full max-w-full">
      {src ? (
        <img
          ref={img}
          src={src}
          alt="The session's browser"
          draggable={false}
          className={`block max-h-full max-w-full select-none object-contain ${interactive ? "cursor-default touch-manipulation" : ""}`}
          onPointerDown={onPointer("mousePressed")}
          onPointerUp={onPointer("mouseReleased")}
          onPointerMove={onPointer("mouseMoved")}
          onClick={onClick}
          onContextMenu={(e) => interactive && e.preventDefault()}
        />
      ) : (
        failure !== null && !gone ? (
          <ReadFailed inline failure={failure} name="This screen" className="p-4 text-xs" />
        ) : (
          <span className="p-4 text-xs text-muted-foreground">{gone ? "This page has closed." : "Connecting…"}</span>
        )
      )}
      {showRing && (
        <span
          aria-hidden
          className="pointer-events-none absolute size-10 -translate-x-1/2 -translate-y-1/2 rounded-full border-[3px] border-primary shadow-[0_0_0_6px_var(--primary-soft)]"
          style={{ left: `${(ring.x / size.current.w) * 100}%`, top: `${(ring.y / size.current.h) * 100}%` }}
        />
      )}
    </div>
  );
}

/** How far a press may travel, in device points, and still be a tap rather than a swipe. */
const TAP_SLOP = 8;

/**
 * A session's simulator, live (AFK-611): each frame drawn on a canvas turned
 * to the screen's rotation (frames are always the portrait framebuffer), in
 * a bezel in the view, with a ring where the session last tapped. When
 * `interactive`, a press is a tap and a drag a swipe, sent in the device's
 * own portrait points whatever the turn.
 */
function SimPicture({
  sessionId,
  screen,
  width,
  interactive,
  bezel,
  fill,
  handle,
  onKeyboard,
}: {
  sessionId: string;
  screen: SimulatorScreen;
  width: number;
  interactive: boolean;
  bezel?: boolean;
  /** Fill its box's height, as a thumbnail does: a canvas sizes to its own pixels otherwise, and sits to one side. */
  fill?: boolean;
  handle?: React.MutableRefObject<PictureHandle | null>;
  onKeyboard?: () => void;
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [drawn, setDrawn] = useState(false);
  const latest = useRef<ImageBitmap | null>(null);
  const rotation = screen.rotation;
  const draw = useCallback((bitmap: ImageBitmap, turn: Rotation) => {
    const el = canvas.current;
    if (!el) return;
    const sideways = turn === 90 || turn === 270;
    const w = sideways ? bitmap.height : bitmap.width;
    const h = sideways ? bitmap.width : bitmap.height;
    if (el.width !== w) el.width = w;
    if (el.height !== h) el.height = h;
    const c = el.getContext("2d");
    if (!c) return;
    c.setTransform(1, 0, 0, 1, 0, 0);
    c.translate(w / 2, h / 2);
    c.rotate((turn * Math.PI) / 180);
    c.drawImage(bitmap, -bitmap.width / 2, -bitmap.height / 2);
    setDrawn(true);
  }, []);
  const turn = useRef(rotation);
  turn.current = rotation;
  const { gone, failure, size, ring, send } = useScreenSocket(
    sessionId,
    screen.id,
    width,
    (blob) => {
      void createImageBitmap(blob).then((bitmap) => {
        latest.current?.close();
        latest.current = bitmap;
        draw(bitmap, turn.current);
      });
    },
    handle,
  );
  // Rotate redraws the last frame at once: a still screen sends no new one.
  useEffect(() => {
    if (latest.current) draw(latest.current, rotation);
  }, [rotation, draw]);
  useEffect(() => () => latest.current?.close(), []);

  /** Where a press lands on the device, in portrait points. */
  const at = (clientX: number, clientY: number) => {
    const box = canvas.current?.getBoundingClientRect();
    const dims = size.current.w ? size.current : screen.size;
    if (!box || box.width === 0 || !dims.w) return null;
    return toDevicePoint((clientX - box.left) / box.width, (clientY - box.top) / box.height, rotation, dims);
  };
  const start = useRef<{ x: number; y: number; t: number } | null>(null);
  const tapped = useRef(false);
  const onDown = (e: React.PointerEvent) => {
    if (!interactive || !e.isPrimary) return;
    const point = at(e.clientX, e.clientY);
    if (!point) return;
    e.preventDefault();
    (e.currentTarget.closest("[tabindex]") as HTMLElement | null)?.focus();
    start.current = { ...point, t: performance.now() };
  };
  const onUp = (e: React.PointerEvent) => {
    const from = start.current;
    start.current = null;
    if (!interactive || !from || !e.isPrimary) return;
    const to = at(e.clientX, e.clientY);
    if (!to) return;
    if (Math.hypot(to.x - from.x, to.y - from.y) < TAP_SLOP) {
      send({ t: "tap", x: from.x, y: from.y });
      if (e.pointerType === "touch") tapped.current = true;
    } else {
      send({ t: "swipe", x1: from.x, y1: from.y, x2: to.x, y2: to.y, duration: (performance.now() - from.t) / 1000 });
    }
  };

  const dims = size.current.w ? size.current : screen.size;
  const shown = ring && Date.now() - ring.at < 4000 && dims.w > 0 ? fromDevicePoint(ring.x, ring.y, rotation, dims) : null;
  return (
    <div
      className={`relative flex max-h-full max-w-full ${fill ? "h-full" : ""} ${bezel ? "rounded-[2.5rem] bg-secondary p-2.5 shadow-[inset_0_0_0_2px_var(--border)]" : ""}`}
    >
      <div className={`relative flex max-h-full max-w-full ${fill ? "h-full" : ""}`}>
        <canvas
          ref={canvas}
          aria-label={`The session's simulator, ${simulatorLabel(screen)}`}
          className={`block max-h-full max-w-full select-none ${fill ? "h-full w-auto" : ""} ${bezel ? "rounded-[2rem]" : ""} ${drawn ? "" : "hidden"} ${interactive ? "cursor-pointer touch-manipulation" : ""}`}
          onPointerDown={onDown}
          onPointerUp={onUp}
          onPointerCancel={() => (start.current = null)}
          onClick={() => {
            if (!tapped.current) return;
            tapped.current = false;
            onKeyboard?.();
          }}
          onContextMenu={(e) => interactive && e.preventDefault()}
        />
        {!drawn &&
          (failure !== null && !gone ? (
            <ReadFailed inline failure={failure} name="This screen" className="p-4 text-xs" />
          ) : (
            <span className="p-4 text-xs text-muted-foreground">{gone ? "This simulator has shut down." : "Connecting…"}</span>
          ))}
        {shown && (
          <span
            aria-hidden
            className="pointer-events-none absolute size-10 -translate-x-1/2 -translate-y-1/2 rounded-full border-[3px] border-primary shadow-[0_0_0_6px_var(--primary-soft)]"
            style={{ left: `${shown.u * 100}%`, top: `${shown.v * 100}%` }}
          />
        )}
      </div>
    </div>
  );
}

/**
 * Whether a view's tab names a simulator: a lease's screen id (AFK-646), or
 * the one name every simulator had before a session could hold several.
 */
function isSimTab(pageId: string | null): boolean {
  return pageId === "simulator" || !!pageId?.startsWith("sim-");
}

/** Whether a view's tab names a till (AFK-645). */
function isTillTab(pageId: string | null): boolean {
  return !!pageId?.startsWith("till-");
}

/** The screen and page a view shows, and the calls that change who drives. */
function useView(viewer: Viewer) {
  const screens = useScreens(viewer.sessionId, true);
  const browser = screens.find((s): s is BrowserScreen => s.kind === "browser") ?? null;
  const sims = screens.filter((s): s is SimulatorScreen => s.kind === "simulator");
  const sim = sims.find((s) => s.id === viewer.pageId) ?? sims.at(-1) ?? null;
  const tills = screens.filter((s): s is TillScreen => s.kind === "till");
  const till = isTillTab(viewer.pageId) ? (tills.find((t) => t.id === viewer.pageId) ?? null) : null;
  const wantSim = isSimTab(viewer.pageId) || (viewer.pageId === null && !browser);
  const screen: Screen | null = till ?? (wantSim ? sim : null) ?? browser ?? sim ?? tills.at(-1) ?? null;
  const page = screen?.kind === "browser" ? (screen.pages.find((p) => p.id === viewer.pageId) ?? screen.pages[0] ?? null) : null;
  const [rotating, setRotating] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  // Driving and turning a session's screen are a Member's of the session's own scope, as the routes'
  // needs say (AFK-2771): read from its row, never the page's, and nothing to press until the row is read.
  // Read again every 5 s until it answers, then never (a 404 is an answer), so a failed first read mends itself;
  // meanwhile the views draw why in the controls' place (AFK-9161).
  const rowUrl = `/api/sessions/${encodeURIComponent(viewer.sessionId)}`;
  const answered = useRef(false);
  const { data: row, missing: rowMissing, failure: rowFailure } = useDetail<{ scope?: RoleScope }>(rowUrl, { pollMs: answered.current ? null : ROW_RETRY_MS });
  if (row !== null || rowMissing) answered.current = true;
  const at = row?.scope ?? null;
  const controlSend = useWrite("POST", `/api/sessions/${encodeURIComponent(viewer.sessionId)}/screens/control`, at ?? { kind: "all" });
  const rotateSend = useWrite("POST", `/api/sessions/${encodeURIComponent(viewer.sessionId)}/screens/rotate`, at ?? { kind: "all" });
  const drive = async (control: boolean): Promise<boolean> => {
    setBusy(true);
    setProblem(null);
    try {
      if (!controlSend) return false;
      await setControl(controlSend, viewer.sessionId, control);
      return true;
    } catch (e) {
      setProblem(e instanceof Error ? e.message : String(e));
      return false;
    } finally {
      setBusy(false);
    }
  };
  const rotate = async () => {
    setRotating(true);
    setProblem(null);
    try {
      if (screen?.kind === "simulator" && rotateSend) await rotateScreen(rotateSend, viewer.sessionId, screen.id);
    } catch (e) {
      setProblem(e instanceof Error ? e.message : String(e));
    } finally {
      setRotating(false);
    }
  };
  return { screens, browser, sims, tills, sim, screen, page, busy, problem, drive: at && controlSend ? drive : null, rotate: at && rotateSend ? rotate : null, rotating, rowFailure };
}

/** How often a view reads its session's row again while the row has no answer (AFK-9161). */
const ROW_RETRY_MS = 5_000;

/** Where the controls go while the session's row couldn't be read (AFK-9161). */
function ControlsUnread({ failure, className }: { failure: string | null; className?: string }) {
  if (failure === null) return null;
  return <ReadFailed inline className={className} failure={failure} name="Who can drive this screen" />;
}

/** The keys a view hears while you have control, as input on the page. */
function onViewKey(send: (input: object) => void) {
  return (e: React.KeyboardEvent) => {
    // ⌘V and ctrl-V are left to the browser, which fires the paste below.
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "v") return;
    const presses = keyPress(e.key, e.code, modifiersOf(e));
    if (!presses) return;
    e.preventDefault();
    for (const press of presses) send(press);
  };
}

/**
 * The screen tabs' list and each tab, drawn as they were before ui/tabs.tsx
 * held them: flush with the bar, the picked one underlined in mauve by its
 * own bottom border, flush with the bar's. The line variant's underline,
 * drawn below the box where the list's scroll would clip it, is hidden.
 */
const SCREEN_TABS =
  "flex h-auto w-auto min-w-0 flex-1 items-stretch justify-start gap-1 overflow-x-auto p-0 group-data-horizontal/tabs:h-auto lg:group-data-horizontal/tabs:h-auto";
const SCREEN_TAB =
  "h-auto lg:h-auto min-w-0 max-w-72 flex-none shrink-0 justify-start gap-1.5 rounded-none border-0 border-b-2 border-transparent px-2.5 py-0 text-sm font-normal text-muted-foreground after:hidden hover:text-foreground data-active:text-foreground dark:data-active:border-primary dark:group-data-[variant=line]/tabs-list:data-active:border-primary";

/** The desktop view, frames 2 and 3: the screen's tabs, who is driving, and the page. */
function ScreenView({ viewer }: { viewer: Viewer }) {
  const ctx = useContext(Ctx);
  const { browser, sims, tills, screen, page, busy, problem, drive, rotate, rotating, rowFailure } = useView(viewer);
  const handle = useRef<PictureHandle | null>(null);
  const control = screen?.kind !== "till" && (screen?.control ?? false);
  const send = (input: object) => handle.current?.send(input);
  return (
    <section aria-label="Screen" className="flex min-h-0 min-w-0 flex-1 flex-col border-r border-border bg-black/40">
      <div className="flex h-12 shrink-0 items-stretch gap-1 border-b border-border bg-card pl-3 pr-2">
        {screen ? (
          // Base UI's tabs: one Tab stop, Left and Right move between them,
          // and Enter or Space opens the one focused, since each opens
          // another live picture (activateOnFocus stays off).
          <Tabs
            value={screen.kind === "browser" ? (page?.id ?? null) : screen.id}
            onValueChange={(pageId) => ctx?.open({ sessionId: viewer.sessionId, pageId: String(pageId) })}
            className="min-w-0 flex-1 gap-0 data-horizontal:flex-row"
          >
            <TabsList variant="line" aria-label="Screens" className={SCREEN_TABS}>
              {sims.map((sim) => (
                <TabsTrigger key={sim.id} value={sim.id} className={SCREEN_TAB}>
                  <Smartphone className="size-3.5 shrink-0" aria-hidden />
                  <span className="truncate">{simulatorLabel(sim)}</span>
                </TabsTrigger>
              ))}
              {tills.map((till) => (
                <TabsTrigger key={till.id} value={till.id} className={SCREEN_TAB}>
                  <Smartphone className="size-3.5 shrink-0" aria-hidden />
                  <span className="truncate">{tillLabel(till)}</span>
                </TabsTrigger>
              ))}
              {browser?.pages.map((p) => (
                <TabsTrigger key={p.id} value={p.id} className={SCREEN_TAB}>
                  <Globe className="size-3.5 shrink-0" aria-hidden />
                  <span className="truncate">{browser.pages.length > 1 ? p.title || "Page" : "Browser"}</span>
                  <span className="truncate font-mono text-2xs text-muted-foreground">{hostOf(p.url)}</span>
                </TabsTrigger>
              ))}
            </TabsList>
          </Tabs>
        ) : (
          // In the list's place, never inside it: a tablist holds only tabs.
          <span className="min-w-0 flex-1 self-center text-sm text-muted-foreground">This session's screens have closed.</span>
        )}
        <div className="flex shrink-0 items-center gap-2">
          {screen?.kind === "till" ? (
            <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
              <LiveDot />
              Watching
            </span>
          ) : screen &&
            (control ? (
              <>
                <span className="flex items-center gap-1.5 text-xs font-medium text-primary">
                  <Hand className="size-3.5" aria-hidden />
                  You have control
                </span>
                {drive && (
                  <Button size="sm" disabled={busy} onClick={() => void drive(false)}>
                    Hand back
                  </Button>
                )}
              </>
            ) : (
              <>
                <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
                  <LiveDot />
                  Watching
                </span>
                {drive && (
                  <Button size="sm" variant="secondary" disabled={busy} onClick={() => void drive(true)}>
                    <Hand aria-hidden />
                    Take control
                  </Button>
                )}
              </>
            ))}
          {screen && screen.kind !== "till" && <ControlsUnread failure={rowFailure} className="text-xs" />}
          <Button variant="ghost" size="icon-sm" aria-label="Close the screen" onClick={() => ctx?.close()}>
            <X />
          </Button>
        </div>
      </div>
      {control && (
        <div className="flex shrink-0 items-center gap-2 border-b border-primary/20 bg-primary/10 px-3.5 py-1.5 text-xs text-foreground/90">
          <Hand className="size-3.5 shrink-0 text-primary" aria-hidden />
          {screen?.waiting
            ? "The session is waiting while you have control. Hand back when you're done."
            : "The session's browser and simulator calls wait while you have control. Hand back when you're done."}
        </div>
      )}
      {problem && <p role="alert" className="shrink-0 px-3.5 py-1.5 text-xs text-destructive">{problem}</p>}
      <div
        className="relative flex min-h-0 flex-1 items-center justify-center p-4 outline-none"
        tabIndex={control ? 0 : -1}
        onKeyDown={control ? onViewKey(send) : undefined}
        onPaste={(e) => {
          if (!control) return;
          const text = e.clipboardData.getData("text/plain");
          if (!text) return;
          e.preventDefault();
          send({ t: "text", text });
        }}
      >
        {screen?.kind === "till" ? (
          <TillStill key={screen.id} sessionId={viewer.sessionId} screen={screen} />
        ) : screen?.kind === "simulator" ? (
          <div className={`flex max-h-full max-w-full ${control ? "rounded-[2.75rem] ring-[3px] ring-primary" : ""}`}>
            <SimPicture sessionId={viewer.sessionId} screen={screen} width={480} interactive={control} bezel handle={handle} />
          </div>
        ) : (
          page && (
            <div className={`flex max-h-full max-w-full ${control ? "ring-[3px] ring-primary" : ""}`}>
              <Picture key={page.id} sessionId={viewer.sessionId} pageId={page.id} width={1280} interactive={control} handle={handle} />
            </div>
          )
        )}
      </div>
      {screen?.kind === "till" ? (
        <p className="shrink-0 py-2.5 text-center text-xs text-muted-foreground">A still from the till, every few seconds. Taps are for whoever is at the till.</p>
      ) : screen?.kind === "simulator" ? (
        <div className="flex shrink-0 items-center justify-center gap-2 py-2 text-xs text-muted-foreground">
          <Button
            size="sm"
            variant="ghost"
            disabled={!control}
            title={control ? "Press the device's Home button" : "Take control to press Home"}
            onClick={() => send({ t: "button", button: "HOME" })}
          >
            <Circle aria-hidden />
            Home
          </Button>
          {rotate && (
            <Button size="sm" variant="ghost" disabled={rotating} title="Turn the picture a quarter turn" onClick={() => void rotate()}>
              <RotateCw aria-hidden />
              Rotate
            </Button>
          )}
          <span aria-hidden className="mx-1.5 h-4 w-px bg-border" />
          <span>{control ? "Your taps, swipes and keys go to the device" : lastActLine(screen)}</span>
        </div>
      ) : (
        <p className="shrink-0 py-2.5 text-center text-xs text-muted-foreground">
          {control ? "Your clicks, keys and paste go to the page" : screen ? lastActLine(screen) : ""}
        </p>
      )}
    </section>
  );
}

/** The devbar's line while watching: "Clicked 3 seconds ago". */
function lastActLine(screen: Screen): string {
  if (!screen.lastAction) return `Watching. Take control to use the ${screen.kind === "simulator" ? "device" : "page"} yourself.`;
  const line = actedLine(screen);
  return line.charAt(0).toUpperCase() + line.slice(1);
}

/**
 * The phone's view, frames 5 and 6: full screen, as the terminal is
 * (AFK-275), sized to the visual viewport so the key bar sits on the
 * keyboard. A tap on the page while you have control is a click, and brings
 * the keyboard up for whatever it focused; the bar has what the keyboard
 * lacks.
 */
function PhoneView({ viewer }: { viewer: Viewer }) {
  const ctx = useContext(Ctx);
  const { browser, sims, tills, screen, page, busy, problem, drive, rotate, rotating, rowFailure } = useView(viewer);
  const viewport = useKeyboardInset();
  /** Every tab the picker offers: the simulators, the tills, then the browser's pages. */
  const tabs = [
    ...sims.map((sim) => ({ id: sim.id, label: simulatorLabel(sim) })),
    ...tills.map((till) => ({ id: till.id, label: tillLabel(till) })),
    ...(browser?.pages ?? []).map((p) => ({ id: p.id, label: hostOf(p.url) })),
  ];
  const current = screen?.kind === "browser" ? page?.id : screen?.id;
  const handle = useRef<PictureHandle | null>(null);
  const typing = useRef<HTMLTextAreaElement>(null);
  const control = screen?.kind !== "till" && (screen?.control ?? false);
  const send = (input: object) => handle.current?.send(input);
  const press = (key: string) => {
    for (const p of keyPress(key, undefined, 0) ?? ([] as KeyInput[])) send(p);
  };
  const canPaste = typeof navigator !== "undefined" && !!navigator.clipboard?.readText;
  const paste = async () => {
    try {
      const text = await navigator.clipboard.readText();
      if (text) send({ t: "text", text });
    } catch {
      // Refused: nothing to send.
    }
  };
  const hold = (e: React.MouseEvent | React.PointerEvent) => e.preventDefault();
  return (
    <section
      aria-label="Screen"
      className="fixed inset-x-0 z-50 flex flex-col bg-background"
      style={viewport ? { top: viewport.top, height: viewport.height } : { top: 0, bottom: 0 }}
    >
      <header className="flex min-h-13 shrink-0 items-center gap-1.5 border-b border-border bg-card py-1 pl-1 pr-2.5">
        <Button variant="ghost" size="icon" aria-label="Close the screen" onClick={() => ctx?.close()}>
          <ChevronLeft />
        </Button>
        {control ? (
          <>
            <span className="flex items-center gap-1.5 text-sm font-medium text-primary">
              <Hand className="size-4" aria-hidden />
              You have control
            </span>
            {drive ? (
              <Button
                size="sm"
                className="ml-auto"
                disabled={busy}
                // A click op's sign-in opened this sheet: handing back returns to its pane (AFK-10221).
                onClick={() => void drive(false).then((done) => done && viewer.note && ctx?.close())}
              >
                Hand back
              </Button>
            ) : (
              <ControlsUnread failure={rowFailure} className="ml-auto text-xs" />
            )}
          </>
        ) : (
          <>
            {tabs.length > 1 ? (
              <Select items={tabs.map((t) => ({ value: t.id, label: t.label }))} value={current ?? null} onValueChange={(v) => v && ctx?.open({ sessionId: viewer.sessionId, pageId: v as string })}>
                <SelectTrigger aria-label="Screen" className="min-w-0 flex-1 border-transparent bg-transparent font-medium dark:bg-transparent dark:hover:bg-transparent">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {tabs.map((t) => (
                    <SelectItem key={t.id} value={t.id}>
                      {t.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            ) : screen?.kind === "till" ? (
              <span className="flex min-w-0 flex-1 items-center gap-1.5 text-sm font-medium">
                <Smartphone className="size-4 shrink-0" aria-hidden />
                <span className="truncate">{tillLabel(screen)}</span>
              </span>
            ) : screen?.kind === "simulator" ? (
              <span className="flex min-w-0 flex-1 items-center gap-1.5 text-sm font-medium">
                <Smartphone className="size-4 shrink-0" aria-hidden />
                <span className="truncate">{simulatorLabel(screen)}</span>
              </span>
            ) : (
              <span className="flex min-w-0 flex-1 items-center gap-1.5 text-sm font-medium">
                <Globe className="size-4 shrink-0" aria-hidden />
                <span className="truncate">Browser · {page ? hostOf(page.url) : "closed"}</span>
              </span>
            )}
            <span className="ml-auto flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground">
              <LiveDot />
              Watching
            </span>
          </>
        )}
      </header>
      {control && (
        <div className="shrink-0 border-b border-primary/20 bg-primary/10 px-3.5 py-1.5 text-xs">
          {viewer.note ?? (screen?.waiting ? "The session is waiting while you have control." : "The session's browser and simulator calls wait while you have control.")}
        </div>
      )}
      {problem && <p role="alert" className="shrink-0 px-3.5 py-1.5 text-xs text-destructive">{problem}</p>}
      <div className="flex min-h-0 flex-1 items-center justify-center overflow-hidden bg-black/40">
        {screen?.kind === "till" ? (
          <div className="flex max-h-full max-w-full p-3">
            <TillStill key={screen.id} sessionId={viewer.sessionId} screen={screen} />
          </div>
        ) : screen?.kind === "simulator" ? (
          <div className="flex max-h-full max-w-full p-3">
            <SimPicture
              sessionId={viewer.sessionId}
              screen={screen}
              width={420}
              interactive={control}
              bezel
              handle={handle}
              onKeyboard={() => typing.current?.focus()}
            />
          </div>
        ) : page ? (
          <div className={`flex max-h-full max-w-full ${control ? "ring-[3px] ring-primary" : ""}`}>
            <Picture
              key={page.id}
              sessionId={viewer.sessionId}
              pageId={page.id}
              width={800}
              interactive={control}
              handle={handle}
              onKeyboard={() => typing.current?.focus()}
            />
          </div>
        ) : (
          <span className="text-sm text-muted-foreground">This session's screens have closed.</span>
        )}
      </div>
      {/* What the phone's keyboard types, read and cleared as it comes. */}
      <textarea
        ref={typing}
        aria-label="Type into the page"
        autoCapitalize="off"
        autoCorrect="off"
        spellCheck={false}
        className="pointer-events-none absolute h-px w-px opacity-0"
        onInput={(e) => {
          const native = e.nativeEvent as InputEvent;
          if (native.inputType === "deleteContentBackward") press("Backspace");
          else if (native.inputType === "insertLineBreak") press("Enter");
          else if (native.data) send({ t: "text", text: native.data });
          e.currentTarget.value = "";
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            press("Enter");
          } else if (e.key === "Backspace" && !e.currentTarget.value) {
            e.preventDefault();
            press("Backspace");
          }
        }}
      />
      {control ? (
        <div
          role="toolbar"
          aria-label="Keys"
          className="flex shrink-0 items-center gap-1.5 border-t border-border bg-card px-2 py-1.5"
          style={viewport?.keyboard ? undefined : { paddingBottom: "calc(0.375rem + env(safe-area-inset-bottom))" }}
        >
          {canPaste && (
            <Button className="flex-[1.6]" onMouseDown={hold} onClick={() => void paste()}>
              Paste
            </Button>
          )}
          {screen?.kind === "simulator" ? (
            <Button variant="secondary" className="flex-1" aria-label="Home" onMouseDown={hold} onClick={() => send({ t: "button", button: "HOME" })}>
              <Circle />
            </Button>
          ) : (
            <Button variant="secondary" className="flex-1" onMouseDown={hold} onClick={() => press("Tab")}>
              Tab
            </Button>
          )}
          <Button variant="secondary" className="flex-1" aria-label="Return" onMouseDown={hold} onClick={() => press("Enter")}>
            <CornerDownLeft />
          </Button>
          <Button variant="secondary" className="flex-1" aria-label="Delete" onMouseDown={hold} onClick={() => press("Backspace")}>
            <Delete />
          </Button>
          {screen?.kind === "simulator" && rotate && (
            <Button variant="secondary" size="icon" aria-label="Rotate" disabled={rotating} onMouseDown={hold} onClick={() => void rotate()}>
              <RotateCw />
            </Button>
          )}
          <Button variant="secondary" size="icon" aria-label="Hide the keyboard" onMouseDown={hold} onClick={() => typing.current?.blur()}>
            <KeyboardOff />
          </Button>
        </div>
      ) : screen?.kind === "till" ? (
        <p className="shrink-0 border-t border-border bg-card px-3.5 pt-3 text-center text-xs text-muted-foreground" style={{ paddingBottom: "calc(0.75rem + env(safe-area-inset-bottom))" }}>
          A still from the till, every few seconds. Taps are for whoever is at the till.
        </p>
      ) : (
        screen && (
          <div
            className="flex shrink-0 items-center gap-2 border-t border-border bg-card px-3.5 pt-3"
            style={{ paddingBottom: "calc(0.75rem + env(safe-area-inset-bottom))" }}
          >
            {drive ? (
              <Button className="flex-1" size="lg" variant="secondary" disabled={busy} onClick={() => void drive(true)}>
                <Hand aria-hidden />
                Take control
              </Button>
            ) : (
              <ControlsUnread failure={rowFailure} className="flex-1 text-xs" />
            )}
            {screen.kind === "simulator" && (
              <>
                <Button size="icon-lg" variant="secondary" aria-label="Home" title="Take control to press Home" disabled>
                  <Circle />
                </Button>
                {rotate && (
                  <Button size="icon-lg" variant="secondary" aria-label="Rotate" disabled={rotating} onClick={() => void rotate()}>
                    <RotateCw />
                  </Button>
                )}
              </>
            )}
          </div>
        )
      )}
    </section>
  );
}


/**
 * A click op driver's screen, inline in its pane while it waits for the
 * approver's sign-in (AFK-10221; the click ops design's desk-signin,
 * desk-control and phone-signin boards): the page live, Take control and
 * Hand back beside it at the desk, Take control under it on a phone, which
 * opens Screens' full-screen sheet with its key bar and `note` in its band
 * (phone-control). Drawn only for the run's approver: afk's server refuses
 * the frames to anyone else, and the pane draws a line in its place.
 * `starting` draws it connecting, with no control, before the page is up.
 */
export function SignInScreen({ sessionId, starting, reach, note }: { sessionId: string; starting: boolean; reach: string; note: string }) {
  const ctx = useContext(Ctx);
  const wide = useWide();
  const show = ctx?.show;
  // The phone's sheet opens only on a session shown here.
  useEffect(() => (show ? show(sessionId) : undefined), [sessionId, show]);
  const viewer = useMemo(() => ({ sessionId, pageId: null, note }), [sessionId, note]);
  const { browser, page, busy, problem, drive, rowFailure } = useView(viewer);
  const handle = useRef<PictureHandle | null>(null);
  const control = browser?.control ?? false;
  const send = (input: object) => handle.current?.send(input);
  const where = page ? page.url.replace(/^https?:\/\//, "").replace(/[?#].*$/, "") : "";
  const take = async () => {
    if (!drive || !(await drive(true))) return;
    // On a phone the page is too small to type into here: Screens' sheet takes it, with its key bar.
    if (!wide) ctx?.open({ sessionId, pageId: page?.id ?? null, note });
  };
  const live = !starting && !!page;
  return (
    <div className="flex flex-col gap-2">
      <section aria-label="afk's browser" className="flex flex-col overflow-hidden rounded-md border border-border bg-card">
        <div className="flex min-h-11 flex-wrap items-center gap-x-2 gap-y-1 border-b border-border px-2.5 py-1.5">
          <span className="flex min-w-0 flex-1 items-center gap-1.5 text-sm">
            <Globe className="size-3.5 shrink-0" aria-hidden />
            Browser
            {where && <span className="truncate font-mono text-2xs text-muted-foreground">{where}</span>}
          </span>
          {live &&
            (control ? (
              <>
                <span className="flex items-center gap-1.5 text-xs font-medium text-primary">
                  <Hand className="size-3.5" aria-hidden />
                  You have control
                </span>
                {drive && (
                  <Button size="sm" disabled={busy} onClick={() => void drive(false)}>
                    Hand back
                  </Button>
                )}
              </>
            ) : (
              <>
                <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
                  <LiveDot />
                  Watching
                </span>
                {drive && wide && (
                  <Button size="sm" variant="secondary" disabled={busy} onClick={() => void take()}>
                    <Hand aria-hidden />
                    Take control
                  </Button>
                )}
              </>
            ))}
          {live && <ControlsUnread failure={rowFailure} className="text-xs" />}
        </div>
        {control && (
          <div className="flex items-center gap-2 border-b border-primary/20 bg-primary/10 px-3 py-1.5 text-xs text-foreground/90">
            <Hand className="size-3.5 shrink-0 text-primary" aria-hidden />
            afk waits while you have control. Hand back once you&apos;re signed in.
          </div>
        )}
        <div
          // While you have control your keys and paste go to the page, so it says so to a screen reader too.
          {...(control ? { role: "application", "aria-label": "The page in afk's browser" } : {})}
          className="flex min-h-48 items-center justify-center bg-black/40 outline-none"
          tabIndex={control ? 0 : -1}
          onKeyDown={control ? onViewKey(send) : undefined}
          onPaste={(e) => {
            if (!control) return;
            const text = e.clipboardData.getData("text/plain");
            if (!text) return;
            e.preventDefault();
            send({ t: "text", text });
          }}
        >
          {live ? (
            <div className={`flex max-w-full ${control ? "ring-[3px] ring-primary" : ""}`}>
              <Picture key={page.id} sessionId={sessionId} pageId={page.id} width={800} interactive={control && wide === true} handle={handle} />
            </div>
          ) : (
            <span className="p-4 text-xs text-muted-foreground">Connecting…</span>
          )}
        </div>
        <p className="border-t border-border px-3 py-2 text-center text-xs text-muted-foreground">
          {!live ? reach : control ? "Your clicks, keys and paste go to the page" : "Watching. Take control to use the page yourself."}
        </p>
      </section>
      {problem && <p role="alert" className="text-xs text-destructive">{problem}</p>}
      {live && !control && drive && wide === false && (
        <Button size="lg" variant="secondary" className="w-full" disabled={busy} onClick={() => void take()}>
          <Hand aria-hidden />
          Take control
        </Button>
      )}
    </div>
  );
}
