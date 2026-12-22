import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import path from "node:path";
import { SESSION_AGENT_MARK } from "./automated";
import { onHub } from "./hub";
import { SCREENS_ROOT } from "./repo-path";
import type { PodPage } from "./runner-protocol";
import { macJobsOfSession } from "./store/bound/macs";
import { log } from "./log";

/**
 * A session's screens (AFK-613, epic AFK-609): its browser runs headless on
 * the Mac and shows inside the session that owns it, watched and taken over
 * from afk at the desk or on a phone.
 *
 * **How afk reaches the browser.** `sessionPlaywright` runs the session's
 * `@playwright/mcp` with `--headless` and a `--config` of its own, which this
 * module writes as the session starts: one Chrome arg,
 * `--remote-debugging-port=<port>`, on a port the OS has just handed out.
 * Playwright drives Chrome over its pipe as before; the port is a second door
 * that afk's own CDP client attaches through (`/json/list`, then the page's
 * websocket), which a probe on 8 Oct showed leaves Playwright driving. Chrome
 * still starts only on the session's first browser call, so until then the
 * port is closed and the session has no screen.
 *
 * **Frames only while watched.** Nothing here captures anything on its own.
 * A viewer's websocket (`pty-server.ts`'s `/screen` channel) starts a
 * screencast for as long as it is open and stops it when it closes, and a
 * frame goes from Chrome to that socket and nowhere else — never to disk,
 * as the terminal's scrollback is never written.
 *
 * **One driver at a time** (Decided 3 and 9). While the user has control the
 * session's `mcp__playwright__*` calls wait in a `PreToolUse` hook, however
 * long that takes; only Hand back lets them go. The state lives here, on
 * `globalThis` beside the live sessions, so a hot reload keeps a hold.
 *
 * **A simulator too** (AFK-611). A session's own simulator (`simulators.ts`)
 * is a second screen beside its browser, under the same control: while the
 * user has it, the session's `idb` and `simctl` Bash calls wait in the same
 * hold as its browser calls.
 *
 * **In a cell's pod** (AFK-963) the browser is the pod's, which afk can't
 * reach. Its runner lists its pages in each hello (`notePodPages`), and a
 * viewer's page is asked of it through its inbox: it joins the page's CDP
 * websocket to one it dials to the side port (`pod-screen.ts`), which hands
 * it here (`acceptCdpPipe`). Everything else, Take control's hold included,
 * is as on a Mac.
 */

/** One session's screen state: its port, who is driving, and what it last did. */
interface ScreenState {
  /** Its Chrome's debugging port; null for a session whose browser afk cannot see. */
  port: number | null;
  /** The user has control: the session's browser calls wait. */
  control: boolean;
  /** Held calls, each released by Hand back (or by the session ending). */
  waiters: Set<() => void>;
  /**
   * Hand back came while nothing was held and the session was mid-turn, so
   * its next browser call carries the note instead (AFK-605's answer).
   */
  noteOwed: boolean;
  /** The session's last browser call: what it did, and when. */
  lastAction: { verb: string; at: string } | null;
  /** Its browser is a cell pod's (AFK-963): afk reaches it only through its runner. */
  pod: boolean;
  /** A pod's pages as its runner last reported them; null while its Chrome is not up. */
  podPages: ScreenPage[] | null;
}

const g = globalThis as unknown as { __afkScreens?: Map<string, ScreenState> };
const screens = (g.__afkScreens ??= new Map<string, ScreenState>());

/** The `--config` a session's `playwright` server is given, written by `openScreen`. */
export function screenConfigPath(sessionId: string): string {
  return path.join(/*turbopackIgnore: true*/ SCREENS_ROOT, `${sessionId}.json`);
}

/**
 * The config that gives a session's Chrome its debugging port, and — where
 * the installed Chrome's version can be read — the user agent a headed one
 * would send. Headless Chrome says `HeadlessChrome/<n>`, and on 8 Oct
 * Cloudflare's dashboard answered that with a "Just a moment…" challenge
 * where the same page with Chrome's own agent went straight to its sign-in
 * (GitHub, Microsoft, Google, AWS and Stripe loaded either way). The agent
 * ends with `SESSION_AGENT_MARK` (AFK-2470), so the board and every site
 * can tell the session's browser from a person's: on 24 Oct all six of
 * those sign-ins, Cloudflare's included, loaded with it. Where the version
 * can't be read the browser keeps its own agent, which headless says
 * `HeadlessChrome`, and that tells it apart as well. Everything
 * else stays the server's default, or `base`'s where one is given, whose
 * own args and context options the port and agent are added to. The product
 * manager's presenter config (AFK-622) was the one base until AFK-1853, when
 * decks stopped recording journeys.
 */
export function screenConfig(port: number, chromeMajor: number | null = null, base: ScreenBase = {}): object {
  const browser = base.browser ?? {};
  const contextOptions = {
    ...browser.contextOptions,
    ...(chromeMajor ? { userAgent: headedUserAgent(chromeMajor) } : {}),
  };
  return {
    ...base,
    browser: {
      ...browser,
      launchOptions: {
        ...browser.launchOptions,
        args: [...(browser.launchOptions?.args ?? []), `--remote-debugging-port=${port}`],
      },
      ...(Object.keys(contextOptions).length ? { contextOptions } : {}),
    },
  };
}

/** A `@playwright/mcp` config a session's screen is written over, its paths absolute. */
export interface ScreenBase {
  browser?: {
    launchOptions?: { args?: string[] } & Record<string, unknown>;
    contextOptions?: Record<string, unknown>;
  } & Record<string, unknown>;
  [key: string]: unknown;
}

/** Chrome's own reduced user agent on a Mac, as a headed window of that version sends it, marked a session's (AFK-2470). */
export function headedUserAgent(major: number): string {
  return `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36 ${SESSION_AGENT_MARK}`;
}

/** Where the `chrome` channel `@playwright/mcp` launches by default is installed. */
const CHROME_PLIST = "/Applications/Google Chrome.app/Contents/Info.plist";

/** The installed Chrome's major version, or null where it cannot be read. */
export function installedChromeMajor(plist = CHROME_PLIST): number | null {
  try {
    const text = readFileSync(/*turbopackIgnore: true*/ plist, "utf8");
    const match = text.match(/<key>CFBundleShortVersionString<\/key>\s*<string>(\d+)\./);
    return match ? Number(match[1]) : null;
  } catch {
    return null;
  }
}

/**
 * A port nothing is listening on, from the OS. Chrome binds it only on the
 * session's first browser call, perhaps much later, so this is a likely-free
 * port rather than a reserved one; the OS cycles its ephemeral range, which
 * makes a collision in between rare, and one costs only the screen (Chrome
 * still runs, over Playwright's pipe).
 */
export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => (port ? resolve(port) : reject(new Error("no port from the OS"))));
    });
  });
}

/**
 * Give a starting session its screen: a port, the config naming it, and a
 * fresh state. Each spawn gets a new one, since the previous process's
 * Chrome went with it. `base` is what the config carries beside the port.
 */
export async function openScreen(sessionId: string, base?: ScreenBase): Promise<number> {
  const port = await freePort();
  // Through `node:fs/promises`: SCREENS_ROOT is on a hub's shared volume (AFK-14253).
  await mkdir(SCREENS_ROOT, { recursive: true });
  await writeFile(screenConfigPath(sessionId), JSON.stringify(screenConfig(port, installedChromeMajor(), base)));
  registerScreen(sessionId, port);
  return port;
}

/** The in-memory half of `openScreen`: a fresh state on `port`, releasing whatever the last one held. */
export function registerScreen(sessionId: string, port: number | null): void {
  const prior = screens.get(sessionId);
  if (prior) release(prior);
  // A hub runs no session itself, so every screen it holds is a pod's (AFK-963).
  screens.set(sessionId, { port, control: false, waiters: new Set(), noteOwed: false, lastAction: null, pod: onHub(), podPages: null });
}

/**
 * A pod's runner said what its browser shows (AFK-963), in its hello: the
 * pages, or null while its Chrome is not up. A session with no state yet
 * (adopted after a restart) gets one, with no port of afk's own.
 */
export function notePodPages(sessionId: string, pages: PodPage[] | null): void {
  if (!screens.has(sessionId)) registerScreen(sessionId, null);
  const state = screens.get(sessionId)!;
  state.pod = true;
  state.podPages = pages === null ? null : pages.filter(shown).map((p) => ({ id: p.id, url: p.url, title: p.title }));
}

/**
 * The screen of a session adopted from its runner after a restart (AFK-659):
 * its Chrome is still up, on the port the config `openScreen` wrote names, so
 * this only puts back the state the last server held in memory.
 */
export async function reopenScreen(sessionId: string): Promise<void> {
  if (screens.has(sessionId)) return;
  let port: number | null = null;
  try {
    const config = JSON.parse(await readFile(screenConfigPath(sessionId), "utf8")) as {
      browser?: { launchOptions?: { args?: string[] } };
    };
    const arg = config.browser?.launchOptions?.args?.find((a) => a.startsWith("--remote-debugging-port="));
    if (arg) port = Number(arg.split("=")[1]) || null;
  } catch {
    // No config: a screen that never opened, which is no screen.
  }
  // A state another call made while the config was read stands.
  if (!screens.has(sessionId)) registerScreen(sessionId, port);
}

/**
 * A state for a session that has none yet: a simulator opened by a session
 * whose browser afk does not see (one whose screen failed to open, say)
 * still has a screen and a control to take.
 */
export function ensureScreen(sessionId: string): void {
  if (!screens.has(sessionId)) registerScreen(sessionId, null);
}

/**
 * The session ended: its screen closes with it (Decided 4), and nothing stays
 * held. The state goes at once; the config's removal is awaited off the
 * thread (AFK-14253), and a failure is logged.
 */
export async function closeScreen(sessionId: string): Promise<void> {
  const state = screens.get(sessionId);
  if (!state) return;
  release(state);
  screens.delete(sessionId);
  await rm(screenConfigPath(sessionId), { force: true }).catch((e) => log.error("screens", `session ${sessionId}'s screen config was not removed`, e));
}

function release(state: ScreenState): void {
  state.control = false;
  for (const go of state.waiters) go();
  state.waiters.clear();
}

/** The port a session's Chrome listens on, or null for a session with no screen. */
export function screenPort(sessionId: string): number | null {
  return screens.get(sessionId)?.port ?? null;
}

/** What the session's last browser call was, in the strip's words. */
const VERBS: Record<string, string> = {
  browser_navigate: "opened",
  browser_navigate_back: "went back",
  browser_click: "clicked",
  browser_drag: "dragged",
  browser_drop: "dropped",
  browser_hover: "hovered",
  browser_type: "typed",
  browser_fill_form: "typed",
  browser_press_key: "typed",
  browser_select_option: "chose",
  browser_file_upload: "uploaded",
  browser_handle_dialog: "answered a dialog",
  browser_tabs: "switched tabs",
  browser_resize: "resized",
  browser_close: "closed",
  browser_run_code_unsafe: "ran code",
  browser_evaluate: "ran code",
};

/** The verb for a `mcp__playwright__*` tool: anything that only looks is "read". */
export function verbFor(toolName: string): string {
  const name = toolName.replace(/^mcp__playwright__/, "");
  return VERBS[name] ?? "read";
}

/** Record a browser call as the session's last act on its screen. */
export function noteBrowserCall(sessionId: string, toolName: string, at = new Date()): void {
  const state = screens.get(sessionId);
  if (!state) return;
  state.lastAction = { verb: verbFor(toolName), at: at.toISOString() };
}

/** The user takes control. False where the session has no screen. */
export function takeControl(sessionId: string): boolean {
  const state = screens.get(sessionId);
  if (!state) return false;
  state.control = true;
  return true;
}

/**
 * The user hands control back, and what that released: `held` calls let go
 * with the note, or none, in which case the caller decides how the session
 * hears (`noteOwed` mid-turn, a message when idle). Null where the user did
 * not have control.
 */
export function handBack(sessionId: string): { held: number } | null {
  const state = screens.get(sessionId);
  if (!state || !state.control) return null;
  const held = state.waiters.size;
  release(state);
  for (const heard of handBackListeners.get(sessionId) ?? []) heard();
  return { held };
}

const gh = globalThis as unknown as { __afkHandBacks?: Map<string, Set<() => void>> };
const handBackListeners = (gh.__afkHandBacks ??= new Map());

/**
 * Hear the next Hand backs on a session's screens (AFK-10220): a click op
 * driver's `await_sign_in` waits on one. Returns the way to stop hearing.
 */
export function onHandBack(sessionId: string, heard: () => void): () => void {
  const set = handBackListeners.get(sessionId) ?? new Set<() => void>();
  set.add(heard);
  handBackListeners.set(sessionId, set);
  return () => {
    set.delete(heard);
    if (set.size === 0) handBackListeners.delete(sessionId);
  };
}

/** Owe the session the note on its next browser call. */
export function oweNote(sessionId: string): void {
  const state = screens.get(sessionId);
  if (state) state.noteOwed = true;
}

/** Whether the user has control of the session's browser. */
export function hasControl(sessionId: string): boolean {
  return screens.get(sessionId)?.control ?? false;
}

/** Whether a browser call is waiting on the user right now. */
export function isWaiting(sessionId: string): boolean {
  return (screens.get(sessionId)?.waiters.size ?? 0) > 0;
}

/** What the session is told when control comes back to it. */
export const HANDED_BACK_NOTE =
  "The user had control of your screens (your browser, and your simulator if you have one) and has handed them back. What they show may have changed while they had them, so look again before you act on them.";

/**
 * The hold, as the `PreToolUse` hook runs it: wait while the user has
 * control, then say whether the call carries the note. `onWait` fires once,
 * as a call starts waiting, so the transcript can say so. An abort (the
 * session ending, or the hook's own timeout) releases the call without the
 * note: the session is going anyway.
 */
export async function holdForControl(
  sessionId: string,
  signal: AbortSignal | undefined,
  onWait: () => void | Promise<void>,
): Promise<string | null> {
  const state = screens.get(sessionId);
  if (!state) return null;
  if (!state.control) {
    if (!state.noteOwed) return null;
    state.noteOwed = false;
    return HANDED_BACK_NOTE;
  }
  await onWait();
  const released = await new Promise<boolean>((resolve) => {
    const go = () => {
      signal?.removeEventListener("abort", stop);
      resolve(true);
    };
    const stop = () => {
      state.waiters.delete(go);
      resolve(false);
    };
    state.waiters.add(go);
    signal?.addEventListener("abort", stop, { once: true });
  });
  state.noteOwed = false;
  return released ? HANDED_BACK_NOTE : null;
}

/** One page of a session's browser, as `/json/list` names it. */
export interface ScreenPage {
  id: string;
  url: string;
  title: string;
}

/** A session's browser as the strip and the view are given it. */
export interface BrowserScreen {
  /** Stable within the session: there is one browser. */
  id: "browser";
  kind: "browser";
  /** Most recently active first, as Chrome lists them. */
  pages: ScreenPage[];
  lastAction: { verb: string; at: string } | null;
  control: boolean;
  /** A call is held on the user's control right now. */
  waiting: boolean;
}

/** One of a session's simulators as the strip and the view are given it (AFK-611): a lease (AFK-646). */
export interface SimulatorScreen {
  /** Stable for the lease, `sim-<lease id>`, and also its picture's address. */
  id: string;
  kind: "simulator";
  /** Its device's name, "iPhone 16". */
  name: string;
  /** The app the session last opened on it, "till", or null. */
  app: string | null;
  /** In points, portrait. */
  size: { w: number; h: number };
  /** The quarter turns the view shows it at: Rotate turns the picture, never the device. */
  rotation: 0 | 90 | 180 | 270;
  lastAction: { verb: string; at: string } | null;
  control: boolean;
  waiting: boolean;
}

/**
 * One of a session's tills (AFK-645): a physical device leased from the Mac
 * service, shown as a still that refreshes (`/api/sessions/<id>/screens/till/<lease>`).
 * Nobody takes control of it from here: taps are a person's at the till.
 */
export interface TillScreen {
  /** `till-<lease id>`. */
  id: string;
  kind: "till";
  lease: string;
  /** Its device's name, "Shop spare". */
  name: string;
  /** "iPhone 11". */
  model: string | null;
  lastAction: null;
  control: boolean;
  waiting: boolean;
}

/** A session's screen: its browser, its simulator or its till. */
export type Screen = BrowserScreen | SimulatorScreen | TillScreen;

/** The session's leased tills, as screens (AFK-645). */
async function tillScreens(sessionId: string, control: boolean, waiting: boolean): Promise<TillScreen[]> {
  const jobs = await macJobsOfSession(sessionId).catch(() => []);
  return jobs
    .filter((j) => j.kind === "till" && j.state === "leased")
    .map((j) => ({
      id: `till-${j.id}`,
      kind: "till" as const,
      lease: j.id,
      name: String(j.result?.till ?? j.needs.till ?? "Till"),
      model: typeof j.result?.model === "string" ? j.result.model : null,
      lastAction: null,
      control,
      waiting,
    }));
}

/** A page afk shows: a real tab, not Chrome's own UI or a worker. */
export function shown(target: { type?: string; url?: string }): boolean {
  if (target.type !== "page") return false;
  const url = target.url ?? "";
  return !url.startsWith("chrome://") && !url.startsWith("devtools://") && !url.startsWith("chrome-untrusted://");
}

/** How long afk waits on Chrome's `/json/list` before saying there is no screen. */
const LIST_TIMEOUT_MS = 1500;

/**
 * The session's screens: its browser, once Chrome is up, and each simulator
 * it holds a lease on, oldest first. A closed port is the ordinary state of a session
 * that has not used its browser.
 */
export async function listScreens(sessionId: string): Promise<Screen[]> {
  const state = screens.get(sessionId);
  if (!state) return tillScreens(sessionId, false, false);
  const out: Screen[] = [];
  const pages = await browserPages(state);
  if (pages && pages.length > 0) {
    out.push({
      id: "browser",
      kind: "browser",
      pages,
      lastAction: state.lastAction,
      control: state.control,
      waiting: state.waiters.size > 0,
    });
  }
  // Loaded here rather than at import (AFK-2380): the simulators reach the
  // Mac service, which a file that never lists a session's screens never calls.
  const { appLabel, simulatorScreens } = await import("./simulators");
  for (const sim of await simulatorScreens(sessionId)) {
    out.push({
      id: sim.id,
      kind: "simulator",
      name: sim.name,
      app: appLabel(sim.app),
      size: sim.size,
      rotation: sim.rotation,
      lastAction: sim.lastAction,
      control: state.control,
      waiting: state.waiters.size > 0,
    });
  }
  out.push(...(await tillScreens(sessionId, state.control, state.waiters.size > 0)));
  return out;
}

/** The pages the session's browser shows: a pod's as its runner last said, or Chrome's own list. */
async function browserPages(state: ScreenState): Promise<ScreenPage[] | null> {
  if (state.pod) return state.podPages;
  return state.port === null ? null : await listPages(state.port);
}

/**
 * Whether Screens offers the session's browser now (AFK-10488): it shows a
 * page, or the user has control. Such a Do stays running on a stored
 * Question rather than parking, since parking ends its pod, and its browser
 * with it, which keeps its profile in memory alone (`--isolated`).
 */
export async function showsBrowser(sessionId: string): Promise<boolean> {
  const state = screens.get(sessionId);
  if (!state) return false;
  if (state.control) return true;
  return ((await browserPages(state))?.length ?? 0) > 0;
}

/** The pages Chrome lists on `port`, or null when nothing answers there. */
export async function listPages(port: number): Promise<ScreenPage[] | null> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(LIST_TIMEOUT_MS) });
    if (!res.ok) return null;
    const targets = (await res.json()) as Array<{ id?: string; type?: string; url?: string; title?: string }>;
    if (!Array.isArray(targets)) return null;
    return targets
      .filter(shown)
      .filter((t): t is { id: string; url: string; title?: string } => typeof t.id === "string")
      .map((t) => ({ id: t.id, url: t.url ?? "", title: t.title ?? "" }));
  } catch {
    return null;
  }
}

/** A CDP target id: Chrome's are 32 hex characters. Anything else never reaches a URL. */
export function isTargetId(id: string): boolean {
  return /^[A-F0-9]{16,64}$/i.test(id);
}

/** The largest frame a viewer may ask for, in CSS pixels across. */
const MAX_FRAME_WIDTH = 1920;

/** What a viewer sends: input, accepted only while the user has control. */
export type ScreenInput =
  | { t: "mouse"; type: "mousePressed" | "mouseReleased" | "mouseMoved"; x: number; y: number; button?: "left" | "right" | "middle" | "none"; clickCount?: number; modifiers?: number }
  | { t: "wheel"; x: number; y: number; dx: number; dy: number }
  | { t: "key"; type: "keyDown" | "keyUp" | "rawKeyDown"; key: string; code?: string; text?: string; keyCode?: number; modifiers?: number }
  | { t: "text"; text: string };

/** The CDP call a viewer's input becomes, or null for one that is not ours. */
export function inputCommand(input: unknown): { method: string; params: Record<string, unknown> } | null {
  if (!input || typeof input !== "object") return null;
  const m = input as Record<string, unknown>;
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);
  if (m.t === "mouse") {
    const x = num(m.x);
    const y = num(m.y);
    if (x === null || y === null) return null;
    if (m.type !== "mousePressed" && m.type !== "mouseReleased" && m.type !== "mouseMoved") return null;
    const button = m.button === "right" || m.button === "middle" || m.button === "none" ? m.button : "left";
    return {
      method: "Input.dispatchMouseEvent",
      params: {
        type: m.type,
        x,
        y,
        button: m.type === "mouseMoved" ? "none" : button,
        clickCount: num(m.clickCount) ?? (m.type === "mouseMoved" ? 0 : 1),
        modifiers: num(m.modifiers) ?? 0,
      },
    };
  }
  if (m.t === "wheel") {
    const x = num(m.x);
    const y = num(m.y);
    if (x === null || y === null) return null;
    return {
      method: "Input.dispatchMouseEvent",
      params: { type: "mouseWheel", x, y, deltaX: num(m.dx) ?? 0, deltaY: num(m.dy) ?? 0 },
    };
  }
  if (m.t === "key") {
    if (m.type !== "keyDown" && m.type !== "keyUp" && m.type !== "rawKeyDown") return null;
    if (typeof m.key !== "string" || m.key.length === 0 || m.key.length > 32) return null;
    const keyCode = num(m.keyCode);
    return {
      method: "Input.dispatchKeyEvent",
      params: {
        type: m.type,
        key: m.key,
        ...(typeof m.code === "string" ? { code: m.code } : {}),
        ...(typeof m.text === "string" && m.text.length <= 4 ? { text: m.text, unmodifiedText: m.text } : {}),
        ...(keyCode !== null ? { windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode } : {}),
        modifiers: num(m.modifiers) ?? 0,
      },
    };
  }
  if (m.t === "text") {
    if (typeof m.text !== "string" || m.text.length === 0 || m.text.length > 10_000) return null;
    return { method: "Input.insertText", params: { text: m.text } };
  }
  return null;
}

/**
 * Where the session clicked, reported from inside the page so the view can
 * ring it. A trusted mousedown is a real input event — Playwright's click, or
 * the user's — and the binding reaches only afk's own CDP connection, which
 * added it; a viewer that closes takes the script with it.
 */
const CLICK_BINDING = "__afkScreenClick";
const CLICK_SCRIPT = `(() => { if (window.__afkScreenClickOn) return; window.__afkScreenClickOn = true; addEventListener("mousedown", (e) => { if (e.isTrusted && typeof ${CLICK_BINDING} === "function") ${CLICK_BINDING}(JSON.stringify({ x: e.clientX, y: e.clientY })); }, true); })()`;

/** The socket a viewer holds, as far as this module needs one. */
export interface ViewerSocket {
  send(data: string | Buffer, opts?: { binary?: boolean }): void;
  close(): void;
  on(event: "message", listener: (data: Buffer | ArrayBuffer | Buffer[], isBinary: boolean) => void): void;
  on(event: "close" | "error", listener: () => void): void;
}

/**
 * Stream one page of a session's browser to a viewer, and its input back, for
 * as long as the viewer's socket is open. Frames go as binary JPEG, each
 * after a `{type:"frame", w, h}` naming the page's size in CSS pixels, so
 * the viewer can map a click on the picture to a point on the page.
 */
export async function streamScreen(
  sessionId: string,
  targetId: string,
  maxWidth: number,
  viewer: ViewerSocket,
): Promise<void> {
  const state = screens.get(sessionId);
  const say = (message: object) => {
    try {
      viewer.send(JSON.stringify(message));
    } catch {
      // The viewer went between the frame and the write.
    }
  };
  if (state && (targetId === "simulator" || targetId.startsWith("sim-"))) {
    const { streamSimulator } = await import("./simulators");
    await streamSimulator(sessionId, targetId, viewer, () => screens.get(sessionId)?.control ?? false);
    return;
  }
  const gone = () => {
    say({ type: "gone" });
    viewer.close();
  };
  if (!state || (!state.pod && state.port === null) || !isTargetId(targetId)) return gone();
  const pages = state.pod ? state.podPages : await listPages(state.port!);
  if (!pages?.some((p) => p.id === targetId)) return gone();
  // A viewer that leaves while a pod's pipe is on its way takes the pipe with it.
  let left = false;
  viewer.on("close", () => (left = true));
  const cdp: CdpSocket | null = state.pod
    ? await openPodCdp(sessionId, targetId)
    : new (await import("ws")).WebSocket(`ws://127.0.0.1:${state.port}/devtools/page/${targetId}`, { perMessageDeflate: false });
  if (!cdp) return gone();
  if (left) {
    cdp.close();
    return;
  }
  let nextId = 1;
  const call = (method: string, params: Record<string, unknown> = {}) => {
    if (cdp.readyState !== cdp.OPEN) return;
    cdp.send(JSON.stringify({ id: nextId++, method, params }));
  };
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    try {
      call("Page.stopScreencast");
    } catch {
      // Chrome went first.
    }
    cdp.close();
    viewer.close();
  };
  const width = Math.max(160, Math.min(MAX_FRAME_WIDTH, Math.round(maxWidth) || 800));
  const begin = () => {
    call("Page.enable");
    call("Runtime.enable");
    call("Runtime.addBinding", { name: CLICK_BINDING });
    call("Page.addScriptToEvaluateOnNewDocument", { source: CLICK_SCRIPT });
    call("Runtime.evaluate", { expression: CLICK_SCRIPT });
    call("Page.startScreencast", { format: "jpeg", quality: 60, maxWidth: width, maxHeight: Math.round(width * 1.5), everyNthFrame: 1 });
    say({ type: "ready" });
  };
  cdp.on("message", (raw) => {
    let message: { method?: string; params?: Record<string, unknown> };
    try {
      message = JSON.parse(raw.toString());
    } catch {
      return;
    }
    if (message.method === "Page.screencastFrame" && message.params) {
      const p = message.params as { data: string; sessionId: number; metadata?: { deviceWidth?: number; deviceHeight?: number } };
      call("Page.screencastFrameAck", { sessionId: p.sessionId });
      say({ type: "frame", w: p.metadata?.deviceWidth ?? 0, h: p.metadata?.deviceHeight ?? 0 });
      try {
        viewer.send(Buffer.from(p.data, "base64"), { binary: true });
      } catch {
        // Same.
      }
      return;
    }
    if (message.method === "Runtime.bindingCalled" && message.params?.name === CLICK_BINDING) {
      // The user's own clicks need no ring: they know where they clicked.
      if (screens.get(sessionId)?.control) return;
      try {
        const at = JSON.parse(String(message.params.payload)) as { x: number; y: number };
        say({ type: "click", x: at.x, y: at.y });
      } catch {
        // Not ours.
      }
      return;
    }
    if (message.method === "Inspector.detached" || message.method === "Inspector.targetCrashed") close();
  });
  cdp.on("close", close);
  cdp.on("error", close);
  viewer.on("message", (data, isBinary) => {
    if (isBinary) return;
    // Watching is the default (Decided 2): input reaches the page only while
    // the user has control, and that is checked here, not in the browser.
    if (!screens.get(sessionId)?.control) return;
    let input: unknown;
    try {
      input = JSON.parse(data.toString());
    } catch {
      return;
    }
    const command = inputCommand(input);
    if (command) call(command.method, command.params);
  });
  viewer.on("close", close);
  viewer.on("error", close);
  // A pod's pipe arrives open; a Chrome of afk's own opens after.
  if (cdp.readyState === cdp.OPEN) begin();
  else cdp.on("open", begin);
}

/** A page's CDP websocket, afk's own or a pod's pipe: `ws`'s socket either way. */
type CdpSocket = import("ws").WebSocket;

/** One page of a session's browser as afk's own code speaks CDP to it, never the session's. */
export interface PageCdp {
  /** The page's id, as Screens lists it. */
  page: ScreenPage;
  /** A CDP command's result, or a throw naming the error or the time it took. */
  call<T = Record<string, unknown>>(method: string, params?: Record<string, unknown>, timeoutMs?: number): Promise<T>;
  /** Hear each CDP event of `method` the page sends, until the returned call (AFK-10225). */
  on?(method: string, listener: (params: Record<string, unknown>) => void): () => void;
  close(): void;
}

/**
 * The session's front page over CDP for afk's own code (AFK-10220): a
 * click op's still after a press, the account its platform shows, its
 * sign-out. Waits up to `waitMs` for the browser to show a page. Null where
 * the session has no browser afk can reach, or no page came.
 */
export async function pageCdp(sessionId: string, waitMs = 10_000): Promise<PageCdp | null> {
  const until = Date.now() + waitMs;
  let page: ScreenPage | undefined;
  for (;;) {
    const state = screens.get(sessionId);
    page = state ? (await browserPages(state))?.[0] : undefined;
    if (page || Date.now() >= until) break;
    await new Promise((r) => setTimeout(r, 250));
  }
  const state = screens.get(sessionId);
  if (!page || !state) return null;
  const cdp: CdpSocket | null = state.pod
    ? await openPodCdp(sessionId, page.id)
    : new (await import("ws")).WebSocket(`ws://127.0.0.1:${state.port}/devtools/page/${page.id}`, { perMessageDeflate: false });
  if (!cdp) return null;
  if (cdp.readyState !== cdp.OPEN) {
    const opened = await new Promise<boolean>((resolve) => {
      cdp.once("open", () => resolve(true));
      cdp.once("error", () => resolve(false));
    });
    if (!opened) return null;
  }
  let next = 1;
  const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  const listeners = new Set<{ method: string; listener: (params: Record<string, unknown>) => void }>();
  cdp.on("message", (raw) => {
    let message: { id?: number; method?: string; params?: Record<string, unknown>; result?: unknown; error?: { message?: string } };
    try {
      message = JSON.parse(raw.toString());
    } catch {
      return;
    }
    if (typeof message.method === "string") for (const l of listeners) if (l.method === message.method) l.listener(message.params ?? {});
    if (typeof message.id !== "number") return;
    const waiting = pending.get(message.id);
    if (!waiting) return;
    pending.delete(message.id);
    if (message.error) waiting.reject(new Error(message.error.message ?? "the page refused the command"));
    else waiting.resolve(message.result ?? {});
  });
  const fail = () => {
    for (const w of pending.values()) w.reject(new Error("the page went"));
    pending.clear();
  };
  cdp.on("close", fail);
  cdp.on("error", fail);
  return {
    page,
    call<T>(method: string, params: Record<string, unknown> = {}, timeoutMs = 15_000): Promise<T> {
      const id = next++;
      return new Promise<T>((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`${method} didn't answer within ${Math.round(timeoutMs / 1000)} s`));
        }, timeoutMs);
        pending.set(id, {
          resolve: (v) => {
            clearTimeout(timer);
            resolve(v as T);
          },
          reject: (e) => {
            clearTimeout(timer);
            reject(e);
          },
        });
        try {
          cdp.send(JSON.stringify({ id, method, params }));
        } catch (e) {
          pending.delete(id);
          clearTimeout(timer);
          reject(e instanceof Error ? e : new Error(String(e)));
        }
      });
    },
    on(method, listener) {
      const l = { method, listener };
      listeners.add(l);
      return () => void listeners.delete(l);
    },
    close() {
      fail();
      cdp.close();
    },
  };
}

/** How long a pod's runner has to open a page's pipe before the viewer is told it's gone. */
const PIPE_WAIT_MS = 15_000;

/** Pipes asked of pods' runners and not yet arrived, by stream (AFK-963). */
const gp = globalThis as unknown as { __afkCdpPipes?: Map<string, { sessionId: string; arrive: (ws: CdpSocket | null) => void }> };
const pipes = (gp.__afkCdpPipes ??= new Map());

/**
 * One page of a pod's browser, as a websocket afk speaks CDP over (AFK-963):
 * its runner is asked through its inbox, and the pipe it dials to the side
 * port is handed back by `acceptCdpPipe`. Null where its runner isn't a
 * live pod's, the page didn't open, or no pipe came in time.
 */
export async function openPodCdp(sessionId: string, targetId: string, waitMs = PIPE_WAIT_MS): Promise<CdpSocket | null> {
  const { liveLink } = await import("./runner-link");
  const link = liveLink(sessionId);
  if (!link?.pull) return null;
  const stream = randomBytes(18).toString("base64url");
  let timer: ReturnType<typeof setTimeout> | undefined;
  const arrived = new Promise<CdpSocket | null>((resolve) => {
    pipes.set(stream, { sessionId, arrive: resolve });
    timer = setTimeout(() => resolve(null), waitMs);
    timer.unref?.();
  });
  const asked = await link.openScreen(stream, targetId).catch((e: unknown) => ({ error: e instanceof Error ? e.message : String(e) }));
  if (asked.error) {
    pipes.get(stream)?.arrive(null);
    log.error("screens", `session ${sessionId}'s pod did not open its page: ${asked.error}`);
  }
  const ws = await arrived;
  clearTimeout(timer);
  pipes.delete(stream);
  return ws;
}

/**
 * A pod's runner's pipe for one page, arrived at the side port (AFK-963):
 * handed to the viewer waiting on its stream, where the stream is this
 * session's. Anything else is closed: a pipe nobody asked for, or one that
 * came too late.
 */
export function acceptCdpPipe(sessionId: string, stream: string, ws: CdpSocket): boolean {
  const waiting = pipes.get(stream);
  if (!waiting || waiting.sessionId !== sessionId) {
    ws.close(4404, "no viewer is waiting on that stream");
    return false;
  }
  pipes.delete(stream);
  waiting.arrive(ws);
  return true;
}
