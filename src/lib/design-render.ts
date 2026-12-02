import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Board, DesignVersion } from "./designs.ts";
import { removeTree } from "./remove-tree.ts";
import { clamped } from "./work-class.ts";

/**
 * Drawing a design's boards in a browser (AFK-846, AFK-973): the stills and
 * the PDF, from a design origin's still and print pages. Where it runs and
 * which origin it loads from are the caller's: `design-stills.ts` on a Mac,
 * through afk's own origin, and the runner in a pod, through an origin of
 * its own over the folder it is about to send (AFK-962). An agent-written
 * page never runs on a hub.
 *
 * Only erasable TypeScript, imports carrying their `.ts`, and Node's own
 * WebSocket, since the runner loads it with no build and no packages.
 */

/** What a render hands back: a PNG per board it drew, and what it has to say. */
export interface StillsResult {
  stills: { board: string; mediaType: "image/png"; bytes: Buffer }[];
  /** Each board drawn at another height than its manifest says: the lint's one rendered check. */
  heights: string[];
  /** Why a board, or every board, has no still. */
  missing: string[];
  /** Which browser drew them; null where none could. */
  via: "session" | "launched" | null;
  /** The version printed as one PDF, where it was asked for and could be. */
  pdf: Buffer | null;
  /** Why it was asked for and is not there. */
  noPdf: string | null;
}

/** What one render is for: the stills, the PDF, or both. Stills only by default. */
export interface RenderWant {
  stills?: boolean;
  pdf?: boolean;
}

/** How long one board may take to load before it is given up on. */
const BOARD_TIMEOUT_MS = 20_000;
/** A settle after load, for web fonts and a board's own script. */
const SETTLE_MS = 600;
/** Two pixels either way is rounding, not a wrong `h`. */
const HEIGHT_SLACK = 2;

/**
 * The line a board drawn at the wrong height earns, or null where it matches.
 * Taller than its `h` is cut off, whatever the frame. Shorter only matters on
 * a `page` board, whose `h` is its content's: a desk or phone screen with
 * room to spare below its last row is a screen, not a wrong number.
 */
export function heightReport(board: Board, rendered: number | null): string | null {
  if (rendered === null || Math.abs(rendered - board.h) <= HEIGHT_SLACK) return null;
  if (rendered < board.h && board.frame !== "page") return null;
  return rendered > board.h
    ? `${board.file}: renders ${rendered}px tall but design.json says h ${board.h} — everything below ${board.h}px is cut off; set h to ${rendered}.`
    : `${board.file}: renders ${rendered}px tall but design.json says h ${board.h} — the frame ends in ${board.h - rendered}px of blank; set h to ${rendered}.`;
}

/**
 * The browsers afk may launch, in order. Only paths that exist; the newest
 * headless shell first.
 */
export function stillsBrowsers(env: Record<string, string | undefined> = process.env, home = os.homedir()): string[] {
  const out: string[] = [];
  const told = env.AFK_STILLS_BROWSER?.trim();
  if (told) out.push(told);
  const cache = env.PLAYWRIGHT_BROWSERS_PATH?.trim() || path.join(/*turbopackIgnore: true*/ home, "Library/Caches/ms-playwright");
  try {
    const shells = readdirSync(/*turbopackIgnore: true*/ cache)
      .filter((d) => /^chromium_headless_shell-\d+$/.test(d))
      .sort((a, b) => Number(b.split("-")[1]) - Number(a.split("-")[1]));
    for (const d of shells) {
      // Every platform a Mac or a pod's runner image has (AFK-962: an Arm cell's
      // is linux-arm64), and an older Playwright's Linux Arm `headless_shell`.
      for (const sub of [
        "chrome-headless-shell-mac-arm64",
        "chrome-headless-shell-mac-x64",
        "chrome-headless-shell-linux64",
        "chrome-headless-shell-linux-arm64",
        "chrome-linux",
      ]) {
        out.push(path.join(/*turbopackIgnore: true*/ cache, d, sub, "chrome-headless-shell"), path.join(/*turbopackIgnore: true*/ cache, d, sub, "headless_shell"));
      }
    }
  } catch {
    // No cache: nothing from it.
  }
  out.push("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/usr/bin/chromium", "/usr/bin/google-chrome");
  return [...new Set(out)].filter((p) => existsSync(/*turbopackIgnore: true*/ p));
}

/** A minimal flattened-session CDP client: calls by id, events by name. */
export class Cdp {
  private next = 1;
  private calls = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  private listeners = new Set<(method: string, params: Record<string, unknown>, sessionId?: string) => void>();
  private ws: WebSocket;
  private constructor(ws: WebSocket) {
    this.ws = ws;
    ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(String(ev.data)) as {
        id?: number;
        result?: unknown;
        error?: { message: string };
        method?: string;
        params?: Record<string, unknown>;
        sessionId?: string;
      };
      if (msg.id !== undefined) {
        const call = this.calls.get(msg.id);
        this.calls.delete(msg.id);
        if (msg.error) call?.reject(new Error(msg.error.message));
        else call?.resolve(msg.result);
      } else if (msg.method) {
        for (const l of this.listeners) l(msg.method, msg.params ?? {}, msg.sessionId);
      }
    });
    ws.addEventListener("close", () => {
      for (const c of this.calls.values()) c.reject(new Error("the browser closed"));
      this.calls.clear();
    });
  }

  /** Node's own WebSocket, so the runner in a pod needs no package for it (AFK-962). */
  static open(url: string): Promise<Cdp> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url);
      ws.addEventListener("open", () => resolve(new Cdp(ws)), { once: true });
      ws.addEventListener("error", () => reject(new Error(`could not reach the browser at ${url}`)), { once: true });
    });
  }

  send<T = Record<string, unknown>>(method: string, params: object = {}, sessionId?: string): Promise<T> {
    const id = this.next++;
    return new Promise<T>((resolve, reject) => {
      this.calls.set(id, { resolve: resolve as (v: unknown) => void, reject });
      this.ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  }

  on(l: (method: string, params: Record<string, unknown>, sessionId?: string) => void): () => void {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  }

  close(): void {
    this.ws.close();
  }
}

export function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`${what} took longer than ${ms / 1000}s`)), ms);
    p.then(
      (v) => {
        clearTimeout(t);
        resolve(v);
      },
      (e) => {
        clearTimeout(t);
        reject(e);
      },
    );
  });
}

/**
 * How long a session's Chrome gets to answer /json/version. A port nothing
 * listens on is refused at once, so this is only ever spent on a Chrome that
 * is up but slow, as a fresh one is on a loaded machine (AFK-2208): 1.5 s
 * sent those stills to a launched browser.
 */
export const SOCKET_WAIT_MS = 10_000;

/** The browser-level websocket of a Chrome listening on this port, or null where nothing is. */
export async function browserSocket(port: number, waitMs = SOCKET_WAIT_MS): Promise<string | null> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(waitMs) });
    if (!res.ok) return null;
    return ((await res.json()) as { webSocketDebuggerUrl?: string }).webSocketDebuggerUrl ?? null;
  } catch {
    return null;
  }
}

/** How a browser afk launches is started. */
export interface LaunchOptions {
  /** Without Chrome's own sandbox: in a pod, which is the session's sandbox and grants it no user namespaces. */
  noSandbox?: boolean;
  /** Its environment; this process's by default. */
  env?: Record<string, string | undefined>;
}

/** A browser afk launched: its websocket, and how to put it away. */
export interface Launched {
  socket: string;
  done: () => void;
}

/** What a browser afk launches is spawned as: clamped below the board's class. */
export function browserCommand(exe: string, args: readonly string[], platform: NodeJS.Platform = process.platform): [string, string[]] {
  return clamped(exe, args, platform);
}

/**
 * The browsers this process launched and has not yet put away, killed on its
 * way out (AFK-2769). An exit hook runs on a clean exit only: Node runs none
 * for a signal it doesn't catch, so a SIGKILLed or SIGTERMed server is the
 * pipe's to clear, below.
 */
const live = new Set<ChildProcess>();
let hooked = false;
function killOnExit(child: ChildProcess): void {
  live.add(child);
  if (hooked) return;
  hooked = true;
  process.once("exit", () => {
    for (const c of live) c.kill("SIGKILL");
  });
}

/** Launch a headless browser of afk's own; its websocket, and how to put it away. */
export async function launch(exe: string, opts: LaunchOptions = {}): Promise<Launched> {
  const profile = mkdtempSync(path.join(/*turbopackIgnore: true*/ os.tmpdir(), "afk-stills-"));
  const args = [
    "--remote-debugging-port=0",
    // Ties the browser's life to this process's (AFK-2769): Chrome reads its
    // DevTools pipe on fds 3 and 4, and quits once the pipe closes, which is
    // whenever this process ends, SIGKILL included. Nothing is sent on it;
    // the port above is what the CDP client talks to. Without it a server
    // that died mid-render left its browser reparented to launchd.
    "--remote-debugging-pipe",
    `--user-data-dir=${profile}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--hide-scrollbars",
    "--mute-audio",
    "--disable-extensions",
    "--disable-background-networking",
    // A full Chrome prints an isolated sandboxed frame with no backgrounds
    // (AFK-975); the headless shell ignores it.
    "--disable-features=IsolateSandboxedIframes",
    "about:blank",
  ];
  // A full Chrome needs telling to stay headless; the headless shell is nothing else.
  if (!/headless[-_]shell/.test(exe)) args.unshift("--headless=new");
  if (opts.noSandbox) args.unshift("--no-sandbox");
  // Clamped below the board's class (work-class.ts): a browser is heavy,
  // and the accessibility walk starts one right after each install.
  const child: ChildProcess = spawn(...browserCommand(exe, args), {
    cwd: os.tmpdir(),
    stdio: ["ignore", "ignore", "pipe", "pipe", "pipe"],
    env: (opts.env ?? process.env) as NodeJS.ProcessEnv,
  });
  killOnExit(child);
  child.once("exit", () => live.delete(child));
  // A pipe the browser drops as it dies must not take this process with it.
  for (const fd of [3, 4]) (child.stdio[fd] as NodeJS.ReadableStream | null)?.on("error", () => {});
  // The profile goes once the browser has gone: a full Chrome still writing
  // to it as it dies fails a removal with ENOTEMPTY.
  // Off the server's thread (AFK-2293), not waited for: a failure is logged,
  // and a temporary directory left behind is the OS's to clear.
  const clear = () => void removeTree(profile);
  const done = () => {
    if (child.exitCode !== null || child.signalCode !== null) return clear();
    child.once("exit", clear);
    child.kill("SIGKILL");
  };
  try {
    const socket = await withTimeout(
      new Promise<string>((resolve, reject) => {
        let buf = "";
        child.stderr!.on("data", (d) => {
          buf += String(d);
          const m = buf.match(/DevTools listening on (ws:\/\/\S+)/);
          if (m) resolve(m[1]);
        });
        child.once("exit", (code) => reject(new Error(`${path.basename(exe)} exited (${code}) before listening`)));
        child.once("error", reject);
      }),
      15_000,
      `starting ${path.basename(exe)}`,
    );
    return { socket, done };
  } catch (e) {
    done();
    throw e;
  }
}

/** Draw one board in its own browser context: its PNG, and the height it rendered at. */
async function drawBoard(cdp: Cdp, board: Board, page: string): Promise<{ png: Buffer; height: number | null }> {
  const { browserContextId } = await cdp.send<{ browserContextId: string }>("Target.createBrowserContext", {
    disposeOnDetach: true,
  });
  const { targetId } = await cdp.send<{ targetId: string }>("Target.createTarget", {
    url: "about:blank",
    browserContextId,
  });
  const frames = new Map<string, string>();
  try {
    const { sessionId } = await cdp.send<{ sessionId: string }>("Target.attachToTarget", { targetId, flatten: true });
    const loaded = new Promise<void>((resolve) => {
      const off = cdp.on((method, _params, sid) => {
        if (sid !== sessionId) return;
        if (method === "Page.loadEventFired") {
          off();
          resolve();
        }
      });
    });
    // A board in an out-of-process frame attaches as a target of its own.
    cdp.on((method, params, sid) => {
      if (sid !== sessionId || method !== "Target.attachedToTarget") return;
      const info = params.targetInfo as { type: string; targetId: string };
      if (info.type === "iframe") frames.set(info.targetId, params.sessionId as string);
    });
    await cdp.send("Page.enable", {}, sessionId);
    await cdp.send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }, sessionId);
    await cdp.send(
      "Emulation.setDeviceMetricsOverride",
      { width: board.w, height: board.h, deviceScaleFactor: 2, mobile: false },
      sessionId,
    );
    await cdp.send("Page.navigate", { url: page }, sessionId);
    await withTimeout(loaded, BOARD_TIMEOUT_MS, `loading ${board.file}`);
    await new Promise((r) => setTimeout(r, SETTLE_MS));
    // An error page is never a still (AFK-2820): the still page and the
    // board in its frame must each be what the design origin serves for a
    // board it took, or the board has no still and says what loaded instead.
    const host = notTheBoard("the still page", await look(cdp, sessionId));
    if (host) throw new Error(host);
    const frame = await measure(cdp, sessionId, frames);
    if (!frame) throw new Error("the board's frame never loaded");
    const framed = notTheBoard("the board", frame);
    if (framed) throw new Error(framed);
    const height = frame.height;
    const { data } = await cdp.send<{ data: string }>(
      "Page.captureScreenshot",
      { format: "png", clip: { x: 0, y: 0, width: board.w, height: board.h, scale: 1 } },
      sessionId,
    );
    return { png: Buffer.from(data, "base64"), height };
  } finally {
    await cdp.send("Target.closeTarget", { targetId }).catch(() => {});
    await cdp.send("Target.disposeBrowserContext", { browserContextId }).catch(() => {});
  }
}

/** Print every board of a version from the print page, in a browser context of its own. */
async function printPdf(cdp: Cdp, version: DesignVersion, page: string): Promise<Buffer> {
  const { browserContextId } = await cdp.send<{ browserContextId: string }>("Target.createBrowserContext", {
    disposeOnDetach: true,
  });
  const { targetId } = await cdp.send<{ targetId: string }>("Target.createTarget", {
    url: "about:blank",
    browserContextId,
  });
  try {
    const { sessionId } = await cdp.send<{ sessionId: string }>("Target.attachToTarget", { targetId, flatten: true });
    // The load event waits for every frame on the page, so every board has loaded.
    const loaded = new Promise<void>((resolve) => {
      const off = cdp.on((method, _params, sid) => {
        if (sid !== sessionId) return;
        if (method === "Page.loadEventFired") {
          off();
          resolve();
        }
      });
    });
    await cdp.send("Page.enable", {}, sessionId);
    const boards = version.manifest.boards;
    const widest = Math.max(...boards.map((b) => b.w));
    await cdp.send(
      "Emulation.setDeviceMetricsOverride",
      { width: widest, height: boards[0]?.h ?? 800, deviceScaleFactor: 1, mobile: false },
      sessionId,
    );
    await cdp.send("Page.navigate", { url: page }, sessionId);
    await withTimeout(loaded, BOARD_TIMEOUT_MS + boards.length * 2_000, "loading the boards to print");
    await new Promise((r) => setTimeout(r, SETTLE_MS));
    const host = notTheBoard("the print page", await look(cdp, sessionId));
    if (host) throw new Error(host);
    const { data } = await withTimeout(
      cdp.send<{ data: string }>(
        "Page.printToPDF",
        { preferCSSPageSize: true, printBackground: true, generateDocumentOutline: true, generateTaggedPDF: true },
        sessionId,
      ),
      BOARD_TIMEOUT_MS + boards.length * 2_000,
      "printing the PDF",
    );
    return Buffer.from(data, "base64");
  } finally {
    await cdp.send("Target.closeTarget", { targetId }).catch(() => {});
    await cdp.send("Target.disposeBrowserContext", { browserContextId }).catch(() => {});
  }
}

/** What a document in the browser turned out to be: how the server answered, and what it drew. */
export interface Looked {
  /** The HTTP status its navigation got; null where the browser doesn't say. */
  status: number | null;
  /** Its content type, as the browser parsed it. */
  type: string;
  /** The start of its text, to say what loaded instead of a board. */
  text: string;
  /** The height it draws to, measured in a board's frame (HEIGHT_JS). */
  height: number | null;
}

/**
 * Why a document isn't the page it should be, or null where it is (AFK-2820):
 * an HTML page its server answered with a success. The design origin answers
 * a token it can't read, a board it hasn't got and a revoked share with a
 * plain-text 404, which a browser draws as readily as a board.
 */
export function notTheBoard(what: string, seen: Looked): string | null {
  const ok = seen.status === null || seen.status === 0 || seen.status === 304 || (seen.status >= 200 && seen.status < 300);
  if (ok && seen.type === "text/html") return null;
  const answer = seen.status ? `answered ${seen.status}` : "answered";
  const text = seen.text.trim().replace(/\s+/g, " ").slice(0, 160);
  return `${what} ${answer} with ${seen.type || "nothing"}${text ? ` ("${text}")` : ""}, not a board, so it has no still`;
}

/**
 * The height the board's own document draws to: its scroll height where that
 * overflows the frame, otherwise the foot of its body with the body's margin.
 */
const HEIGHT_JS = `(() => { const d = document.documentElement, b = document.body;
  if (!b) return d.scrollHeight;
  const h = window.innerHeight;
  if (d.scrollHeight > h + 1) return d.scrollHeight;
  const foot = b.getBoundingClientRect().bottom + parseFloat(getComputedStyle(b).marginBottom || "0") + window.scrollY;
  return Math.ceil(Math.max(foot, 0)); })()`;

/** A document's status, type and text, and with `height` the height it draws to. */
const lookJs = (height: boolean) => `(() => { const n = performance.getEntriesByType("navigation")[0];
  return { status: n && typeof n.responseStatus === "number" ? n.responseStatus : null,
    type: document.contentType || "", text: ((document.body && document.body.innerText) || "").slice(0, 400),
    height: ${height ? HEIGHT_JS : "null"} }; })()`;

function looked(r: { result?: { value?: unknown } }): Looked | null {
  const v = r.result?.value as Partial<Looked> | undefined;
  if (!v || typeof v !== "object") return null;
  return {
    status: typeof v.status === "number" ? v.status : null,
    type: typeof v.type === "string" ? v.type : "",
    text: typeof v.text === "string" ? v.text : "",
    height: typeof v.height === "number" ? v.height : null,
  };
}

/** The top document of a page, as `notTheBoard` reads it. */
async function look(cdp: Cdp, sessionId: string): Promise<Looked> {
  const seen = looked(await cdp.send("Runtime.evaluate", { expression: lookJs(false), returnByValue: true }, sessionId));
  return seen ?? { status: null, type: "", text: "", height: null };
}

/** The board in the page's frame: what it is, and the height it draws to; null where there is no frame. */
async function measure(cdp: Cdp, sessionId: string, frames: Map<string, string>): Promise<Looked | null> {
  // Out of process: evaluate in the frame's own session.
  for (const frameSession of frames.values()) {
    return looked(await cdp.send("Runtime.evaluate", { expression: lookJs(true), returnByValue: true }, frameSession));
  }
  // In process: a world of our own in the child frame.
  const { frameTree } = await cdp.send<{ frameTree: { childFrames?: { frame: { id: string } }[] } }>(
    "Page.getFrameTree",
    {},
    sessionId,
  );
  const child = frameTree.childFrames?.[0]?.frame.id;
  if (!child) return null;
  const { executionContextId } = await cdp.send<{ executionContextId: number }>(
    "Page.createIsolatedWorld",
    { frameId: child, worldName: "afk-stills" },
    sessionId,
  );
  return looked(
    await cdp.send("Runtime.evaluate", { expression: lookJs(true), returnByValue: true, contextId: executionContextId }, sessionId),
  );
}

/** Where and how one version is drawn. */
export interface RenderOptions {
  /** The design origin whose still and print pages are loaded. */
  origin: string;
  /** A token that origin takes for this version. */
  token: string;
  /** A browser already running, the session's own, for the stills; else one is launched. */
  stillsSocket?: string | null;
  want?: RenderWant;
  launch?: LaunchOptions;
}

/**
 * Render every board of one version from `origin`, and print it as one PDF
 * where `want` asks. The stills take `stillsSocket`'s browser where there is
 * one; the PDF is printed in a browser afk launches. Never throws: a render
 * that cannot happen says why in `missing`, and a PDF that cannot in `noPdf`.
 */
export async function renderVersion(version: DesignVersion, o: RenderOptions): Promise<StillsResult> {
  const stills = o.want?.stills ?? true;
  const pdf = o.want?.pdf ?? false;
  const nothing = (why: string): StillsResult => ({
    stills: [],
    heights: [],
    missing: stills ? [why] : [],
    via: null,
    pdf: null,
    noPdf: pdf ? why : null,
  });
  const failures: string[] = [];
  /** The first browser afk can launch, or null where none starts. */
  const launchOne = async () => {
    for (const exe of stillsBrowsers(o.launch?.env ?? process.env)) {
      try {
        return await launch(exe, o.launch);
      } catch (e) {
        failures.push((e as Error).message);
      }
    }
    return null;
  };
  const none = () =>
    `no browser to render them in — this session has made no browser call yet and afk found none to launch${failures.length ? ` (${failures.join("; ")})` : ""}; set AFK_STILLS_BROWSER, or make a browser call and read_design renders them`;

  // The stills take the session's own browser where it is there; the PDF
  // only ever a launched one, which the stills share where they launched it.
  let launched: { socket: string; done: () => void } | null = null;
  let stillsSocket: string | null = null;
  let via: StillsResult["via"] = null;
  if (stills) {
    if (o.stillsSocket) {
      stillsSocket = o.stillsSocket;
      via = "session";
    }
    if (!stillsSocket) {
      launched = await launchOne();
      if (launched) {
        stillsSocket = launched.socket;
        via = "launched";
      }
    }
  }
  if (pdf && !launched) launched = await launchOne();
  if (pdf && !stills) via = launched ? "launched" : null;
  if (!stillsSocket && !launched) return nothing(none());

  const result: StillsResult = { stills: [], heights: [], missing: [], via, pdf: null, noPdf: null };
  try {
    if (stills && !stillsSocket) result.missing.push(none());
    if (stillsSocket) {
      let cdp: Cdp | null = null;
      try {
        cdp = await Cdp.open(stillsSocket);
        for (const board of version.manifest.boards) {
          const page = `${o.origin}/still/${o.token}/${board.file.split("/").map(encodeURIComponent).join("/")}`;
          try {
            const { png, height } = await drawBoard(cdp, board, page);
            result.stills.push({ board: board.file, mediaType: "image/png", bytes: png });
            const off = heightReport(board, height);
            if (off) result.heights.push(off);
          } catch (e) {
            result.missing.push(`${board.file}: ${(e as Error).message}`);
          }
        }
      } catch (e) {
        result.missing.push(`the browser would not take them (${(e as Error).message})`);
      } finally {
        cdp?.close();
      }
    }
    if (pdf && !launched) {
      result.noPdf = `no browser afk could launch to print it in${failures.length ? ` (${failures.join("; ")})` : ""}; a session's own browser drops a framed board's backgrounds, so set AFK_STILLS_BROWSER`;
    }
    if (pdf && launched) {
      let cdp: Cdp | null = null;
      try {
        cdp = await Cdp.open(launched.socket);
        result.pdf = await printPdf(cdp, version, `${o.origin}/print/${o.token}`);
      } catch (e) {
        result.noPdf = (e as Error).message;
      } finally {
        cdp?.close();
      }
    }
  } finally {
    launched?.done();
  }
  return result;
}
