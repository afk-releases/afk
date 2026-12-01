// @vitest-environment jsdom
//
// AFK-2875: a tab left open across an install came back and refetched every
// view in the old build, against the new server. Now a page coming back reads
// `/api/version` first. With nothing typed it reloads once for each server
// build; with a draft, or once that reload is spent, it shows the strip and
// reads nothing more. The live channel and `useDetail` are the real ones here;
// only the socket, the network and the reload are stand-ins.

import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mutate as everyMutate } from "./client-data";
import type { Writer } from "./write-gate";

/** A writer that sends every write, as a reader who may: the gate is useWrite's to test. */
const everyWrite: Writer = (method, url) => (opts = {}) => everyMutate(opts.url ?? url, { method, body: opts.body });

class FakeSocket {
  static last: FakeSocket | null = null;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  constructor() {
    FakeSocket.last = this;
  }
  close() {
    this.onclose?.();
  }
  nudge() {
    this.onmessage?.({ data: JSON.stringify({ type: "changed" }) });
  }
}

/** Every read the page made, `/api/version` included, in order. */
let fetched: string[] = [];
/** What `/api/version` answers with, one per read; the last repeats. */
let serverBuilds: string[] = [];
let reloads = 0;
let visibility: DocumentVisibilityState = "visible";

beforeEach(() => {
  vi.resetModules();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  vi.stubEnv("NEXT_PUBLIC_AFK_VERSION", "aaaaaaa");
  fetched = [];
  serverBuilds = ["aaaaaaa"];
  reloads = 0;
  visibility = "visible";
  sessionStorage.clear();
  document.body.innerHTML = "";
  FakeSocket.last = null;
  vi.stubGlobal("WebSocket", FakeSocket);
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => visibility });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      if (url === "/api/terminal/ticket") return new Response(JSON.stringify({ ticket: "t", port: 1 }));
      fetched.push(url);
      if (url === "/api/version") {
        const version = serverBuilds.length > 1 ? serverBuilds.shift()! : serverBuilds[0];
        return new Response(JSON.stringify({ version }));
      }
      return new Response(JSON.stringify({ url, n: fetched.length }));
    }),
  );
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

/** A page of two views, the channel open, and their first fetches done. */
async function page() {
  const build = await import("./build-client");
  build.page.reload = () => {
    reloads += 1;
  };
  const { useDetail } = await import("./client-data");
  renderHook(() => {
    useDetail("/api/a");
    useDetail("/api/b");
  });
  await act(() => vi.advanceTimersByTimeAsync(0));
  act(() => FakeSocket.last!.onopen?.());
  fetched = [];
  return build;
}

/** The tab is hidden, then shown again. */
async function comeBack() {
  visibility = "hidden";
  act(() => {
    document.dispatchEvent(new Event("visibilitychange"));
  });
  visibility = "visible";
  act(() => {
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await act(() => vi.advanceTimersByTimeAsync(0));
}

/** The channel drops, as a restart drops it, and opens again. */
async function reopen() {
  act(() => FakeSocket.last!.close());
  await act(() => vi.advanceTimersByTimeAsync(1_000));
  act(() => FakeSocket.last!.onopen?.());
  await act(() => vi.advanceTimersByTimeAsync(0));
}

function typeDraft(text: string) {
  const composer = document.createElement("textarea");
  document.body.append(composer);
  composer.value = text;
  return composer;
}

describe("a page coming back across an install (AFK-2875)", () => {
  it("reads the server's build first, and refetches once it is the page's own", async () => {
    await page();
    await comeBack();
    expect(fetched[0]).toBe("/api/version");
    expect(fetched.slice(1).sort()).toEqual(["/api/a", "/api/b"]);
    expect(reloads).toBe(0);
  });

  it("reloads by itself onto a new build when nothing is typed, refetching nothing", async () => {
    const build = await page();
    serverBuilds = ["bbbbbbb"];
    await comeBack();
    expect(reloads).toBe(1);
    expect(fetched).toEqual(["/api/version"]);
    expect(JSON.parse(sessionStorage.getItem(build.RELOADED_KEY)!)).toEqual(["bbbbbbb"]);
  });

  it("checks on the live channel reopening after a restart too", async () => {
    await page();
    serverBuilds = ["bbbbbbb"];
    await reopen();
    expect(reloads).toBe(1);
    expect(fetched).toEqual(["/api/version"]);
  });

  it("keeps a draft: no reload, the strip, and no read of any kind until Reload", async () => {
    const build = await page();
    const composer = typeDraft("half a thought");
    serverBuilds = ["bbbbbbb"];
    await comeBack();
    expect(reloads).toBe(0);
    expect(composer.value).toBe("half a thought");
    expect(build.behindBuild()).toBe("bbbbbbb");

    fetched = [];
    act(() => FakeSocket.last!.nudge());
    await comeBack();
    await act(() => vi.advanceTimersByTimeAsync(5 * 60_000));
    expect(fetched).toEqual([]);
  });

  it("reloads once for a build, then shows the strip when the reads alternate", async () => {
    let build = await page();
    serverBuilds = ["bbbbbbb"];
    await comeBack();
    expect(reloads).toBe(1);

    // The reload landed on a pod still running the page's build: a hub's
    // rolling update answers with both by turns. sessionStorage survives it.
    cleanup();
    vi.resetModules();
    reloads = 0;
    build = await page();
    serverBuilds = ["aaaaaaa", "bbbbbbb"];
    await comeBack();
    expect(build.behindBuild()).toBeNull();
    await comeBack();
    expect(reloads).toBe(0);
    expect(build.behindBuild()).toBe("bbbbbbb");
  });

  it("reloads on return where its own poll found the new build while it was hidden", async () => {
    // A hidden tab's timers still run: the chrome's /api/status poll sees the
    // new build before the person comes back.
    const build = await page();
    visibility = "hidden";
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    act(() => build.sawServerBuild("bbbbbbb"));
    visibility = "visible";
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(reloads).toBe(1);
    expect(fetched).toEqual([]);
    // Spent for that build: the next return shows the strip and stays.
    await comeBack();
    expect(reloads).toBe(1);
  });

  it("keeps a draft on a page found behind while hidden", async () => {
    const build = await page();
    typeDraft("a reply");
    act(() => build.sawServerBuild("bbbbbbb"));
    await comeBack();
    expect(reloads).toBe(0);
  });

  it("carries on as before where the server doesn't answer", async () => {
    await page();
    vi.mocked(fetch).mockImplementationOnce(async () => {
      throw new TypeError("Failed to fetch");
    });
    await comeBack();
    expect(fetched.sort()).toEqual(["/api/a", "/api/b"]);
  });

  it("stops reading once the chrome's own read sees a new build", async () => {
    const build = await page();
    build.sawServerBuild("bbbbbbb");
    act(() => FakeSocket.last!.nudge());
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    expect(fetched).toEqual([]);
  });
});

describe("a dev server's page", () => {
  it("checks nothing, and catches up at once", async () => {
    vi.stubEnv("NEXT_PUBLIC_AFK_VERSION", "dev");
    await page();
    serverBuilds = ["dev"];
    await comeBack();
    expect(fetched.sort()).toEqual(["/api/a", "/api/b"]);
  });
});

describe("what counts as typed", () => {
  it("is a field whose value differs from its default, or a contenteditable holding text", async () => {
    const { somethingTyped } = await import("./build-client");
    const input = document.createElement("input");
    input.defaultValue = "Name";
    document.body.append(input);
    expect(somethingTyped()).toBe(false);
    input.value = "Other";
    expect(somethingTyped()).toBe(true);
    input.value = "Name";

    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.value = "on";
    document.body.append(checkbox);
    expect(somethingTyped()).toBe(false);

    const editor = document.createElement("div");
    editor.setAttribute("contenteditable", "true");
    document.body.append(editor);
    expect(somethingTyped()).toBe(false);
    editor.textContent = "a note";
    expect(somethingTyped()).toBe(true);
  });

  it("counts a field React controls, whose default follows its value, once the person typed in it", async () => {
    const { somethingTyped } = await import("./build-client");
    const composer = document.createElement("textarea");
    document.body.append(composer);
    composer.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
    // React keeps a controlled textarea's defaultValue equal to its value.
    composer.value = "draft";
    composer.defaultValue = "draft";
    expect(somethingTyped()).toBe(true);
    composer.value = "";
    composer.defaultValue = "";
    expect(somethingTyped()).toBe(false);
  });
});

class FakeEventSource {
  static instances: FakeEventSource[] = [];
  onmessage: ((e: MessageEvent) => void) | null = null;
  onerror: (() => void) | null = null;
  closed = false;
  private listeners = new Map<string, ((e: MessageEvent) => void)[]>();
  constructor(readonly url: string) {
    FakeEventSource.instances.push(this);
  }
  addEventListener(type: string, fn: (e: MessageEvent) => void) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]);
  }
  close() {
    this.closed = true;
  }
  emitNamed(type: string, data: unknown) {
    for (const fn of this.listeners.get(type) ?? []) fn({ data: JSON.stringify(data) } as MessageEvent);
  }
}

describe("a session's stream across an install (AFK-2875)", () => {
  async function session() {
    FakeEventSource.instances = [];
    vi.stubGlobal("EventSource", FakeEventSource);
    vi.stubGlobal("requestAnimationFrame", (fn: () => void) => setTimeout(fn, 0));
    vi.stubGlobal("cancelAnimationFrame", (id: ReturnType<typeof setTimeout>) => clearTimeout(id));
    const build = await page();
    const { useLiveSession } = await import("./session-client");
    renderHook(() => useLiveSession("s1", everyWrite));
    await act(() => vi.advanceTimersByTimeAsync(0));
    const first = FakeEventSource.instances.at(-1)!;
    act(() =>
      first.emitNamed("state", {
        kind: "delta",
        events: [{ seq: 1, type: "status", payload: { status: "idle" }, ts: new Date().toISOString() }],
      }),
    );
    return { build, first };
  }

  it("opens again on return only once the server runs the page's build", async () => {
    const { first } = await session();
    serverBuilds = ["aaaaaaa"];
    await comeBack();
    expect(first.closed).toBe(true);
    expect(FakeEventSource.instances.at(-1)).not.toBe(first);
    expect(FakeEventSource.instances.at(-1)!.url).toContain("from=1");
  });

  it("stays shut on return to a new build, and shuts once the page is behind", async () => {
    const { first } = await session();
    typeDraft("a reply");
    serverBuilds = ["bbbbbbb"];
    const opened = FakeEventSource.instances.length;
    await comeBack();
    expect(first.closed).toBe(true);
    expect(FakeEventSource.instances).toHaveLength(opened);
  });

  it("closes an open stream when the chrome's read finds the page behind", async () => {
    const { build, first } = await session();
    act(() => build.sawServerBuild("bbbbbbb"));
    expect(first.closed).toBe(true);
  });
});

describe("a chunk the old build can't load (AFK-2875)", () => {
  // Found on afk-integration, 3 Nov 2026: a page held across a restart came
  // back, and following a link threw "ChunkLoadError: Failed to load chunk
  // /_next/static/chunks/… from module 937361", so the todo, session and Plan
  // pages showed "This page couldn't load".
  function lose() {
    const error = Object.assign(new Error("Failed to load chunk /_next/static/chunks/29l4sigpklgov.js"), {
      name: "ChunkLoadError",
    });
    act(() => {
      window.dispatchEvent(new ErrorEvent("error", { error }));
    });
  }

  it("reloads onto the new build when nothing is typed", async () => {
    await page();
    serverBuilds = ["bbbbbbb"];
    lose();
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(fetched).toEqual(["/api/version"]);
    expect(reloads).toBe(1);
  });

  it("shows the strip over a draft instead", async () => {
    const build = await page();
    typeDraft("a reply");
    serverBuilds = ["bbbbbbb"];
    lose();
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(reloads).toBe(0);
    expect(build.behindBuild()).toBe("bbbbbbb");
  });

  it("leaves the page alone where the server still runs its build", async () => {
    const build = await page();
    lose();
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(reloads).toBe(0);
    expect(build.behindBuild()).toBeNull();
  });

  it("knows a chunk loss by its name or its message, and nothing else", async () => {
    const { isChunkLoss } = await import("./build-client");
    expect(isChunkLoss(Object.assign(new Error("x"), { name: "ChunkLoadError" }))).toBe(true);
    expect(isChunkLoss(new TypeError("Failed to fetch dynamically imported module: /a.js"))).toBe(true);
    expect(isChunkLoss(new Error("Loading chunk 123 failed."))).toBe(true);
    expect(isChunkLoss(new TypeError("Cannot read properties of undefined"))).toBe(false);
    expect(isChunkLoss(null)).toBe(false);
  });
});
