// @vitest-environment jsdom
//
// The four rules in `useLiveSession` that are easy to break and silent when
// broken. Each was a comment before it was a test.

import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { REOPEN_FIRST_MS, useLiveSession } from "./session-client";
import type { SessionEvent } from "./domain/chrome-status";
import { mutate as everyMutate } from "./client-data";
import type { Writer } from "./write-gate";

/** A writer that sends every write, as a reader who may: the gate is useWrite's to test. */
const everyWrite: Writer = (method, url) => (opts = {}) => everyMutate(opts.url ?? url, { method, body: opts.body });

/**
 * Whether the page is idle (`idle-client.ts`), set by hand: the real one
 * keeps its clock in module state that outlives a test.
 */
const idlePage = vi.hoisted(() => {
  const watchers = new Set<(idle: boolean) => void>();
  return {
    idle: false,
    watchers,
    set(next: boolean) {
      this.idle = next;
      for (const w of [...watchers]) w(next);
    },
  };
});
vi.mock("./idle-client", async () => {
  const { useEffect, useState } = await import("react");
  return {
    useIdle: () => {
      const [idle, setIdle] = useState(idlePage.idle);
      useEffect(() => {
        idlePage.watchers.add(setIdle);
        return () => void idlePage.watchers.delete(setIdle);
      }, []);
      return idle;
    },
  };
});

/**
 * jsdom has no EventSource. This stands in for one and records every instance
 * so a test can assert on the URL that was opened and push events by hand.
 */
class FakeEventSource {
  static instances: FakeEventSource[] = [];
  onmessage: ((e: MessageEvent) => void) | null = null;
  onerror: (() => void) | null = null;
  closed = false;
  static readonly CLOSED = 2;
  readyState = 0;
  private listeners = new Map<string, ((e: MessageEvent) => void)[]>();

  constructor(readonly url: string) {
    FakeEventSource.instances.push(this);
  }

  addEventListener(type: string, fn: (e: MessageEvent) => void) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]);
  }

  close() {
    this.closed = true;
    this.readyState = FakeEventSource.CLOSED;
  }

  /** A reply that isn't a 200 event stream: the browser closes the stream for good and says only "error". */
  fail() {
    this.close();
    this.onerror?.();
  }

  /** Deliver a transcript event, as the server's `data:` frames do. */
  emit(event: SessionEvent) {
    this.onmessage?.({ data: JSON.stringify(event) } as MessageEvent);
  }

  /** Deliver a named event (the server sends one: `detached`). */
  emitNamed(type: string, data: unknown) {
    for (const fn of this.listeners.get(type) ?? []) {
      fn({ data: JSON.stringify(data) } as MessageEvent);
    }
  }

  static get last(): FakeEventSource {
    return FakeEventSource.instances[FakeEventSource.instances.length - 1];
  }

  /** Streams still holding a connection open. */
  static get open(): FakeEventSource[] {
    return FakeEventSource.instances.filter((es) => !es.closed);
  }
}

function statusEvent(seq: number, status: string): SessionEvent {
  return {
    seq,
    sessionId: "s1",
    type: "status",
    payload: { status },
    createdAt: "2026-08-27T00:00:00.000Z",
  };
}

/** Deliver one raw SDK message, as `pump()` persists them. */
function sdkEvent(seq: number, payload: unknown): SessionEvent {
  return {
    seq,
    sessionId: "s1",
    type: "sdk",
    payload,
    createdAt: "2026-08-27T00:00:00.000Z",
  };
}

function permissionEvent(seq: number, requestId: string, type = "permission_request", extra = {}): SessionEvent {
  return {
    seq,
    sessionId: "s1",
    type,
    payload: { requestId, toolName: "Bash", input: {}, ...extra },
    createdAt: "2026-08-27T00:00:00.000Z",
  };
}

function textEvent(seq: number, text: string): SessionEvent {
  return {
    seq,
    sessionId: "s1",
    type: "user_input",
    payload: { text },
    createdAt: "2026-08-27T00:00:00.000Z",
  };
}

/** Every fetch/mutate the hook makes, in order. */
let calls: { url: string; method: string; body: unknown }[];

function fetchStub(responses: Record<string, unknown> = {}) {
  return vi.fn(async (url: string, init?: RequestInit) => {
    calls.push({
      url,
      method: init?.method ?? "GET",
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
    });
    const key = Object.keys(responses).find((k) => url.includes(k));
    return {
      ok: true,
      status: 200,
      json: async () => (key ? responses[key] : {}),
    } as Response;
  });
}

beforeEach(() => {
  calls = [];
  FakeEventSource.instances = [];
  vi.stubGlobal("EventSource", FakeEventSource);
  vi.stubGlobal("fetch", fetchStub());
  // Frames run at once, so the stream's per-frame batch (AFK-730) lands
  // inside the act() that emitted it.
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
    cb(0);
    return 0;
  });
  vi.stubGlobal("cancelAnimationFrame", () => {});
  // jsdom reports "visible" by default; tests that care override it.
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
});

afterEach(() => {
  idlePage.idle = false;
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("resuming from lastSeq", () => {
  it("opens the first stream at the top of the transcript", () => {
    renderHook(() => useLiveSession("s1", everyWrite));
    expect(FakeEventSource.last.url).toBe("/api/sessions/s1/stream?from=0");
  });

  it("reopens from the last seq seen, not the top", async () => {
    const { result } = renderHook(() => useLiveSession("s1", everyWrite));
    act(() => {
      FakeEventSource.last.emit(textEvent(7, "hello"));
    });
    expect(result.current.items).toHaveLength(1);

    // Hiding and re-showing the tab tears the stream down and builds a new one.
    await act(async () => {
      vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await act(async () => {
      vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
      document.dispatchEvent(new Event("visibilitychange"));
    });

    // Not `from=0` — an hour-old tab would replay the whole transcript,
    // screenshots and all, to catch up on a handful of events.
    expect(FakeEventSource.last.url).toBe("/api/sessions/s1/stream?from=7");
  });

  it("drops events at or below the last seq, so a re-attach cannot double-apply", () => {
    const { result } = renderHook(() => useLiveSession("s1", everyWrite));
    act(() => {
      FakeEventSource.last.emit(textEvent(3, "once"));
      FakeEventSource.last.emit(textEvent(3, "once"));
      FakeEventSource.last.emit(textEvent(2, "older"));
    });
    expect(result.current.items).toHaveLength(1);
  });
});

/**
 * Only a page someone is using counts as watching (AFK-3107): an idle page
 * keeps its transcript live on a stream marked idle, which the server does
 * not count, and its first input reopens it unmarked.
 */
describe("the idle mark", () => {
  it("reopens the stream marked idle from the last seq, and unmarked on the first input", async () => {
    const { result } = renderHook(() => useLiveSession("s1", everyWrite));
    act(() => {
      FakeEventSource.last.emit(textEvent(4, "hello"));
    });

    await act(async () => idlePage.set(true));
    expect(FakeEventSource.open.map((es) => es.url)).toEqual(["/api/sessions/s1/stream?from=4&idle=1"]);
    // Still live while idle: the transcript is a minute behind at most.
    act(() => {
      FakeEventSource.last.emit(textEvent(5, "while you were away"));
    });
    expect(result.current.items).toHaveLength(2);

    await act(async () => idlePage.set(false));
    expect(FakeEventSource.open.map((es) => es.url)).toEqual(["/api/sessions/s1/stream?from=5"]);
  });

  it("opens marked idle where the page already is", () => {
    idlePage.idle = true;
    renderHook(() => useLiveSession("s1", everyWrite));
    expect(FakeEventSource.last.url).toBe("/api/sessions/s1/stream?from=0&idle=1");
  });
});

describe("the visibility gate", () => {
  it("closes the stream when the document is hidden", async () => {
    renderHook(() => useLiveSession("s1", everyWrite));
    expect(FakeEventSource.open).toHaveLength(1);

    await act(async () => {
      vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
      document.dispatchEvent(new Event("visibilitychange"));
    });

    // An open stream is the signal `notifySessionBlocked` reads as "a human is
    // watching" — holding one open for a hidden tab would suppress the push.
    expect(FakeEventSource.open).toHaveLength(0);
  });

  it("opens no stream at all if the document starts hidden", () => {
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    renderHook(() => useLiveSession("s1", everyWrite));
    expect(FakeEventSource.open).toHaveLength(0);
  });

  it("holds a resumable detached session's stream open, for the process a revive brings (AFK-758)", async () => {
    const { result } = renderHook(() => useLiveSession("s1", everyWrite));
    const stream = FakeEventSource.last;
    await act(async () => {
      stream.emitNamed("detached", { resumable: true });
    });
    expect(result.current.detached).toBe(true);
    expect(result.current.resumable).toBe(true);
    expect(FakeEventSource.open).toEqual([stream]);

    // Answered from the Inbox, say: nothing here sent anything, and the
    // stream that stayed open says a process carries the session now.
    await act(async () => {
      stream.emitNamed("attached", {});
      stream.emit(textEvent(5, "back"));
    });
    expect(result.current.detached).toBe(false);
    expect(result.current.resumable).toBe(false);
    expect(FakeEventSource.instances).toEqual([stream]);
    expect(result.current.items.at(-1)).toMatchObject({ kind: "user", text: "back" });
  });

  it("closes the stream of a session nothing can revive", async () => {
    renderHook(() => useLiveSession("s1", everyWrite));
    await act(async () => {
      FakeEventSource.last.emitNamed("detached", { resumable: false });
    });
    expect(FakeEventSource.open).toHaveLength(0);
  });

  it("says why an exploration can't be resumed (AFK-2460)", async () => {
    const { result } = renderHook(() => useLiveSession("s1", everyWrite));
    await act(async () => {
      FakeEventSource.last.emitNamed("detached", { resumable: false, why: "too_old" });
    });
    expect(result.current.resumable).toBe(false);
    expect(result.current.unresumable).toBe("too_old");
  });
});

describe("a message that revives", () => {
  it("shows the revive at once and leaves the stream to follow it", async () => {
    vi.stubGlobal("fetch", fetchStub({ "/message": { revived: true } }));
    const { result } = renderHook(() => useLiveSession("s1", everyWrite));

    act(() => {
      FakeEventSource.last.emit(textEvent(4, "before"));
    });
    await act(async () => {
      FakeEventSource.last.emitNamed("detached", { resumable: true });
    });
    expect(result.current.detached).toBe(true);
    const before = FakeEventSource.instances.length;

    await act(async () => {
      const res = await result.current.send("wake up");
      expect(res).toEqual({ ok: true, revived: true });
    });

    // The open stream follows the new process itself (AFK-758), so nothing
    // is torn down and reopened.
    expect(FakeEventSource.instances.length).toBe(before);
    expect(FakeEventSource.open).toHaveLength(1);
    expect(result.current.detached).toBe(false);
    expect(result.current.status).toBe("starting");
  });

  it("leaves the stream alone when a message did not revive anything", async () => {
    const { result } = renderHook(() => useLiveSession("s1", everyWrite));
    const before = FakeEventSource.instances.length;
    await act(async () => {
      await result.current.send("hi");
    });
    expect(FakeEventSource.instances.length).toBe(before);
  });
});

describe("a state frame behind pending events", () => {
  it("folds what was waiting for a frame before the delta moves past it (AFK-758)", async () => {
    // Frames that never run on their own, as in a tab between paints.
    vi.stubGlobal("requestAnimationFrame", () => 1);
    const { result } = renderHook(() => useLiveSession("s1", everyWrite));
    const stream = FakeEventSource.last;
    act(() => {
      stream.emit(textEvent(5, "pending"));
    });
    act(() => {
      stream.emitNamed("state", { kind: "delta", seq: 6, events: [textEvent(6, "after")] });
    });
    expect(result.current.items.map((i) => (i as { text?: string }).text)).toEqual(["pending", "after"]);
  });
});

describe("the replay defer", () => {
  it("waits before asking for the model list, and drops the ask if the session detaches first", async () => {
    vi.useFakeTimers();
    renderHook(() => useLiveSession("s1", everyWrite));

    // `init` sets the model; on replay of a dead session `detached` lands
    // immediately after, and the deferred fetch must never go out — it would
    // race LiveSession.start(), whose Query does not exist, and the empty
    // answer would stick.
    act(() => {
      FakeEventSource.last.emit({
        seq: 1,
        sessionId: "s1",
        type: "system",
        payload: { subtype: "init", model: "claude-opus-5" },
        createdAt: "2026-08-27T00:00:00.000Z",
      });
    });
    expect(calls.some((c) => c.url.includes("/sessions/s1/model"))).toBe(false);

    act(() => {
      FakeEventSource.last.emitNamed("detached", { resumable: false });
    });
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(calls.some((c) => c.url.includes("/sessions/s1/model"))).toBe(false);
  });

  it("names a detached session's model out of the platform's catalogue", async () => {
    // A detached session cannot be asked for its catalogue (the route 410s),
    // so before AFK-403 the picker showed the transcript's raw wire id.
    vi.stubGlobal(
      "fetch",
      fetchStub({
        "/api/settings/models": {
          models: [
            { value: "default", resolvedModel: "claude-opus-5-5[1m]", displayName: "Default (recommended)", description: "" },
            { value: "opus[1m]", resolvedModel: "claude-opus-5-5[1m]", displayName: "Opus (1M context)", description: "" },
          ],
        },
      }),
    );
    const { result } = renderHook(() => useLiveSession("s1", everyWrite));
    await act(async () => {
      FakeEventSource.last.emit(sdkEvent(1, { type: "system", subtype: "init", model: "claude-opus-5-5[1m]" }));
      FakeEventSource.last.emitNamed("detached", { resumable: true });
    });
    expect(calls.map((c) => c.url)).toContain("/api/settings/models");
    expect(result.current.selectedModel).toBe("opus[1m]");
  });

  it("takes context usage off the stream and never asks the server for it", async () => {
    const { result } = renderHook(() => useLiveSession("s1", everyWrite));

    // Nothing to draw before a turn has said how big the window is.
    act(() => {
      FakeEventSource.last.emit(sdkEvent(1, { type: "system", subtype: "init", model: "m[1m]" }));
    });
    expect(result.current.contextRemaining).toBeNull();

    act(() => {
      FakeEventSource.last.emit(
        sdkEvent(2, {
          type: "assistant",
          message: { content: [], usage: { input_tokens: 300_000, output_tokens: 0 } },
        }),
      );
      FakeEventSource.last.emit(
        sdkEvent(3, {
          type: "result",
          modelUsage: { "m[1m]": { contextWindow: 1_013_000, maxOutputTokens: 13_000 } },
        }),
      );
    });
    // Usable window is 1,013,000 - 13,000 - 13,000 = 987,000.
    expect(result.current.contextRemaining).toBe(70);

    // The whole point: no round trip bought that number.
    expect(calls.some((c) => c.url.includes("/context"))).toBe(false);
  });
});

describe("the pending card", () => {
  // AFK-703: afk restarted under card `old`, and the runner asked again.
  it("is never a card the runner asked again, once the new one is answered", () => {
    const { result } = renderHook(() => useLiveSession("s1", everyWrite));
    act(() => {
      FakeEventSource.last.emit(statusEvent(1, "awaiting_permission"));
      FakeEventSource.last.emit(permissionEvent(2, "old"));
      FakeEventSource.last.emit(permissionEvent(3, "new"));
    });
    expect(result.current.pendingPermission?.requestId).toBe("new");
    act(() => {
      FakeEventSource.last.emit(permissionEvent(4, "new", "permission_resolved", { allow: true }));
      FakeEventSource.last.emit(statusEvent(5, "running"));
    });
    expect(result.current.pendingPermission).toBeNull();
  });
});

describe("a card its session left unanswered (AFK-817)", () => {
  it("is not drawn after the session ends and is revived, even on a log with no gone event", () => {
    const { result } = renderHook(() => useLiveSession("s1", everyWrite));
    act(() => {
      FakeEventSource.last.emit(statusEvent(1, "awaiting_permission"));
      FakeEventSource.last.emit(permissionEvent(2, "stuck"));
    });
    expect(result.current.pendingPermission?.requestId).toBe("stuck");
    act(() => {
      FakeEventSource.last.emit(statusEvent(3, "ended"));
      FakeEventSource.last.emit(statusEvent(4, "starting"));
      FakeEventSource.last.emit(statusEvent(5, "running"));
    });
    expect(result.current.pendingPermission).toBeNull();
  });

  it("is not drawn once closed as gone", () => {
    const { result } = renderHook(() => useLiveSession("s1", everyWrite));
    act(() => {
      FakeEventSource.last.emit(statusEvent(1, "awaiting_permission"));
      FakeEventSource.last.emit(permissionEvent(2, "stuck"));
      FakeEventSource.last.emit(permissionEvent(3, "stuck", "permission_resolved", { gone: true }));
    });
    expect(result.current.pendingPermission).toBeNull();
  });
});

describe("the wire", () => {
  it("posts each action to its own endpoint", async () => {
    const { result } = renderHook(() => useLiveSession("s1", everyWrite));

    await act(async () => {
      result.current.interrupt();
      result.current.compact();
      await result.current.resolvePermission("req-1", false, "not that one");
    });

    expect(calls).toEqual([
      { url: "/api/sessions/s1/interrupt", method: "POST", body: undefined },
      { url: "/api/sessions/s1/message", method: "POST", body: { text: "/compact" } },
      {
        url: "/api/sessions/s1/permission",
        method: "POST",
        body: { requestId: "req-1", allow: false, message: "not that one" },
      },
    ]);
  });

  it("takes a card down and says so when the server no longer holds it (AFK-703)", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ ok: false, status: 409, json: async () => ({}) }) as Response),
    );
    const { result } = renderHook(() => useLiveSession("s1", everyWrite));
    act(() => {
      FakeEventSource.last.emit(statusEvent(1, "awaiting_permission"));
      FakeEventSource.last.emit(permissionEvent(2, "gone"));
    });
    expect(result.current.pendingPermission?.requestId).toBe("gone");

    let press: unknown;
    await act(async () => {
      press = await result.current.resolvePermission("gone", true);
    });
    expect(press).toBe("gone");
    expect(result.current.pendingPermission).toBeNull();
  });

  it("rolls the picker back when the model change is refused", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ ok: false, status: 409, json: async () => ({}) }) as Response),
    );
    const { result } = renderHook(() => useLiveSession("s1", everyWrite));
    expect(result.current.selectedModel).toBe(null);

    await act(async () => {
      await result.current.changeModel("sonnet");
    });
    expect(result.current.selectedModel).toBe(null);
  });

  it("says why a model or effort pick was refused, beside putting the old one back (AFK-10827)", async () => {
    const line = "The session is still starting: pick again once it's running.";
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ error: line }, { status: 409 })));
    const { result } = renderHook(() => useLiveSession("s1", everyWrite));
    expect(result.current.pressLine).toBeNull();

    await act(async () => {
      await result.current.changeModel("sonnet");
    });
    expect(result.current.selectedModel).toBe(null);
    expect(result.current.pressLine).toBe(line);

    await act(async () => {
      await result.current.changeEffort("high");
    });
    expect(result.current.effort).toBe(null);
    expect(result.current.pressLine).toBe(line);
  });

  it("reports a refused message rather than throwing, so the composer can restore the text", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({ error: "session is gone" }, { status: 410 })),
    );
    const { result } = renderHook(() => useLiveSession("s1", everyWrite));

    let res: { ok: boolean; error?: string } | undefined;
    await act(async () => {
      res = await result.current.send("hello");
    });
    expect(res).toEqual({ ok: false, error: "session is gone" });
  });

  it("says a message cut off by the door may still go through (AFK-4707)", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("upstream request timeout", { status: 504, headers: { "content-type": "text/plain" } })),
    );
    const { result } = renderHook(() => useLiveSession("s1", everyWrite));
    let res: { ok: boolean; error?: string } | undefined;
    await act(async () => {
      res = await result.current.send("hello");
    });
    expect(res).toEqual({ ok: false, error: "afk answered 504: upstream request timeout. It may still go through." });
  });

  it("says afk couldn't be reached where the request got no answer, rather than throwing (AFK-4707)", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new TypeError("Load failed"))));
    const { result } = renderHook(() => useLiveSession("s1", everyWrite));
    let res: { ok: boolean; error?: string } | undefined;
    await act(async () => {
      res = await result.current.send("hello");
    });
    expect(res).toEqual({ ok: false, error: "afk couldn't be reached." });
  });
});

describe("derived state", () => {
  it("offers a pending permission only while the session is live", async () => {
    const { result } = renderHook(() => useLiveSession("s1", everyWrite));

    act(() => {
      FakeEventSource.last.emit({
        seq: 1,
        sessionId: "s1",
        type: "permission_request",
        payload: { requestId: "req-1", toolName: "Bash" },
        createdAt: "2026-08-27T00:00:00.000Z",
      });
    });
    expect(result.current.pendingPermission?.requestId).toBe("req-1");
    expect(result.current.live).toBe(true);

    // The request is still unresolved, but nobody can answer it now.
    await act(async () => {
      FakeEventSource.last.emitNamed("detached", { resumable: false });
    });
    expect(result.current.pendingPermission).toBe(null);
    expect(result.current.live).toBe(false);
  });

  it("is neither busy nor active before the stream's first frame, and heard once it comes (AFK-9115)", () => {
    const { result } = renderHook(() => useLiveSession("s1", everyWrite));
    expect(result.current.status).toBe("starting");
    expect(result.current.heard).toBe(false);
    expect(result.current.busy).toBe(false);
    expect(result.current.active).toBe(false);
    act(() => {
      FakeEventSource.last.emitNamed("state", { kind: "delta", seq: 0, events: [] });
    });
    expect(result.current.heard).toBe(true);
    expect(result.current.busy).toBe(true);
  });

  it("is not busy or active once detached, whatever the last status said", async () => {
    const { result } = renderHook(() => useLiveSession("s1", everyWrite));
    act(() => {
      FakeEventSource.last.emitNamed("state", { kind: "delta", seq: 0, events: [] });
      FakeEventSource.last.emit(statusEvent(1, "running"));
    });
    expect(result.current.busy).toBe(true);
    expect(result.current.active).toBe(true);

    await act(async () => {
      FakeEventSource.last.emitNamed("detached", { resumable: false });
    });
    expect(result.current.busy).toBe(false);
    expect(result.current.active).toBe(false);
  });

  it("is active but not busy while a permission is awaited", () => {
    const { result } = renderHook(() => useLiveSession("s1", everyWrite));
    act(() => {
      FakeEventSource.last.emitNamed("state", { kind: "delta", seq: 0, events: [] });
      FakeEventSource.last.emit(statusEvent(1, "awaiting_permission"));
    });
    expect(result.current.busy).toBe(false);
    expect(result.current.active).toBe(true);
    expect(result.current.live).toBe(true);
  });
});

/**
 * Where the conversation comes from (AFK-139). It used to arrive as the
 * events themselves, replayed from the top: 22,360 of them for the worst
 * session in the database, 18MB, folded one render at a time while you
 * watched. The fold happens on the server now and lands in one `state` frame;
 * this is the hook's half of that.
 */
describe("the state frame", () => {
  const fold = (over: Record<string, unknown> = {}) => ({
    kind: "snapshot",
    seq: 22360,
    status: "ended",
    snapshot: {
      items: [{ kind: "user", text: "four hours ago" }],
      model: "claude-opus-5",
      effort: null,
      effortReported: false,
      grill: null,
      usage: { totalTokens: 0, contextWindow: 0, maxOutputTokens: 0 },
      toolResults: [],
      toolJsonBuffers: [],
      ...over,
    },
  });

  it("lands a fold whole, transcript and status together", () => {
    const { result } = renderHook(() => useLiveSession("s1", everyWrite));
    expect(result.current.loading).toBe(true);

    act(() => {
      FakeEventSource.last.emitNamed("state", fold());
    });
    expect(result.current.items).toEqual([{ kind: "user", text: "four hours ago" }]);
    expect(result.current.model).toBe("claude-opus-5");
    // No `status` event will be replayed to say so, so the fold carries it.
    expect(result.current.status).toBe("ended");
    expect(result.current.loading).toBe(false);
  });

  it("holds a long session's newest rows apart until its transcript comes, reading nothing else off them (AFK-15279)", () => {
    const { result } = renderHook(() => useLiveSession("s1", everyWrite));
    const ask = { kind: "permission", id: "9", requestId: "r1", toolName: "Bash", input: {}, resolved: null };
    act(() => {
      FakeEventSource.last.emitNamed("tail", { items: [{ kind: "text", id: "8", text: "just now" }, ask] });
    });
    expect(result.current.tail).toEqual([{ kind: "text", id: "8", text: "just now" }, ask]);
    // Still loading: nothing that reads the conversation has any of it.
    expect(result.current).toMatchObject({ items: [], loading: true, heard: false, status: "starting", pendingPermission: null });

    act(() => {
      FakeEventSource.last.emitNamed("state", fold());
    });
    expect(result.current).toMatchObject({ tail: [], items: [{ kind: "user", text: "four hours ago" }], loading: false, heard: true });

    // One that comes to a page with its transcript adds nothing.
    act(() => {
      FakeEventSource.last.emitNamed("tail", { items: [ask] });
    });
    expect(result.current.tail).toEqual([]);
  });

  it("opens from the top again where the stream drops after the newest rows and before the transcript", async () => {
    renderHook(() => useLiveSession("s1", everyWrite));
    act(() => {
      FakeEventSource.last.emitNamed("tail", { items: [{ kind: "text", id: "8", text: "just now" }] });
    });
    await act(async () => {
      vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await act(async () => {
      vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(FakeEventSource.last.url).toBe("/api/sessions/s1/stream?from=0");
  });

  it("goes on folding from where the server left off", () => {
    const { result } = renderHook(() => useLiveSession("s1", everyWrite));
    act(() => {
      FakeEventSource.last.emitNamed("state", fold());
      FakeEventSource.last.emit(textEvent(22361, "and this"));
    });
    expect(result.current.items).toHaveLength(2);

    // Anything at or below the seq the fold reached is already in it.
    act(() => {
      FakeEventSource.last.emit(textEvent(22000, "long since folded"));
    });
    expect(result.current.items).toHaveLength(2);
  });

  it("reopens past the fold, not at the top of it", async () => {
    const { result } = renderHook(() => useLiveSession("s1", everyWrite));
    act(() => {
      FakeEventSource.last.emitNamed("state", fold());
    });
    expect(result.current.items).toHaveLength(1);

    await act(async () => {
      vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await act(async () => {
      vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(FakeEventSource.last.url).toBe("/api/sessions/s1/stream?from=22360");
  });

  it("takes a delta as events, so a brief absence costs a handful of them", () => {
    const { result } = renderHook(() => useLiveSession("s1", everyWrite));
    act(() => {
      FakeEventSource.last.emitNamed("state", {
        kind: "delta",
        seq: 2,
        events: [textEvent(1, "one"), textEvent(2, "two")],
      });
    });
    expect(result.current.items).toHaveLength(2);
    expect(result.current.loading).toBe(false);
  });

  it("reports the dial only when the fold saw it move", () => {
    // Null is a value the dial genuinely holds, so the fold has to say
    // whether it was ever reported — see `effortReported`.
    const { result } = renderHook(() => useLiveSession("s1", everyWrite));
    act(() => {
      FakeEventSource.last.emitNamed("state", fold({ effort: "max", effortReported: true }));
    });
    expect(result.current.effort).toBe("max");
  });
});

describe("a host's re-render (AFK-730)", () => {
  it("hands back the view it already drew when nothing in it moved", () => {
    const { result, rerender } = renderHook(() => useLiveSession("s1", everyWrite));
    act(() => {
      FakeEventSource.last.emitNamed("state", { kind: "delta", seq: 0, events: [] });
    });
    const drawn = result.current;
    rerender();
    rerender();
    expect(result.current).toBe(drawn);
  });
});

// AFK-2771: every write goes through the caller's writer, at the session's own scope once its reader frame names it.
describe("the session's writer", () => {
  it("sends nothing, and says why, where the writer refuses the reader", async () => {
    vi.stubGlobal("fetch", fetchStub());
    const { result } = renderHook(() => useLiveSession("s1", () => null));
    expect(result.current.steers).toBe(false);
    await act(async () => {
      const res = await result.current.send("hi");
      expect(res.ok).toBe(false);
      result.current.interrupt();
      await result.current.declineQuestions();
    });
    expect(calls.filter((c) => c.method !== "GET")).toEqual([]);
  });

  it("asks for each write at the scope the reader frame names", async () => {
    vi.stubGlobal("fetch", fetchStub());
    const asked: unknown[] = [];
    const writer: Writer = (method, url, scope) => {
      asked.push(scope ?? null);
      return everyWrite(method, url, scope);
    };
    const { result } = renderHook(() => useLiveSession("s1", writer));
    await act(async () => {
      FakeEventSource.last.emitNamed("reader", { steers: true, role: "Member", where: "Fixture client", scope: { kind: "client", id: "c1" } });
    });
    asked.length = 0;
    await act(async () => {
      await result.current.send("hi");
    });
    expect(asked).toContainEqual({ kind: "client", id: "c1" });
    expect(calls.some((c) => c.url === "/api/sessions/s1/message" && c.method === "POST")).toBe(true);
  });
});

/** Timeouts faked, frames left to the stub above, which runs them at once. */
function fakeTimeouts() {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
}

/** A reply afk's door gives while the hub restarts: plain text, not afk's JSON. */
function doorReply(status: number, text: string) {
  return { ok: false, status, headers: new Headers({ "content-type": "text/plain" }), text: async () => text } as unknown as Response;
}

describe("a stream the browser closed for good (AFK-8504)", () => {
  it("says why before the first frame, and a later open's state frame clears it", async () => {
    fakeTimeouts();
    const stream = vi.fn(async (url: string) => {
      calls.push({ url, method: "GET", body: undefined });
      return url.includes("/stream") ? doorReply(503, "upstream connect error or disconnect/reset before headers") : ({ ok: true, status: 200, json: async () => ({}) } as Response);
    });
    vi.stubGlobal("fetch", stream);
    const { result } = renderHook(() => useLiveSession("s1", everyWrite));
    expect(result.current.loading).toBe(true);

    await act(async () => {
      FakeEventSource.last.fail();
      await vi.advanceTimersByTimeAsync(0);
    });
    // The words came from the same URL, fetched as an idle page's.
    expect(calls.map((c) => c.url)).toContain("/api/sessions/s1/stream?from=0&idle=1");
    expect(result.current.failure).toBe("afk answered 503: upstream connect error or disconnect/reset before headers.");
    expect(result.current.loading).toBe(false);
    expect(FakeEventSource.open).toHaveLength(0);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(REOPEN_FIRST_MS);
    });
    expect(FakeEventSource.open.map((es) => es.url)).toEqual(["/api/sessions/s1/stream?from=0"]);
    act(() => {
      FakeEventSource.last.emitNamed("state", { kind: "delta", seq: 2, events: [textEvent(1, "hello"), textEvent(2, "again")] });
    });
    expect(result.current.failure).toBeNull();
    expect(result.current.items).toHaveLength(2);
  });

  it("says afk couldn't be reached where the probe got no reply, and waits longer each time", async () => {
    fakeTimeouts();
    vi.stubGlobal("fetch", vi.fn(async () => {
      throw new TypeError("Failed to fetch");
    }));
    const { result } = renderHook(() => useLiveSession("s1", everyWrite));
    await act(async () => {
      FakeEventSource.last.fail();
      await vi.advanceTimersByTimeAsync(REOPEN_FIRST_MS);
    });
    expect(result.current.failure).toBe("afk couldn't be reached.");
    expect(FakeEventSource.instances).toHaveLength(2);
    await act(async () => {
      FakeEventSource.last.fail();
      await vi.advanceTimersByTimeAsync(REOPEN_FIRST_MS);
    });
    // The second wait is twice the first.
    expect(FakeEventSource.instances).toHaveLength(2);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(REOPEN_FIRST_MS);
    });
    expect(FakeEventSource.instances).toHaveLength(3);
  });

  it("opens again from the last seq after a frame, keeping the transcript and saying nothing", async () => {
    fakeTimeouts();
    const { result } = renderHook(() => useLiveSession("s1", everyWrite));
    act(() => {
      FakeEventSource.last.emitNamed("state", { kind: "delta", seq: 4, events: [textEvent(4, "hello")] });
      FakeEventSource.last.emit(textEvent(5, "and more"));
    });
    calls = [];
    await act(async () => {
      FakeEventSource.last.fail();
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(result.current.items).toHaveLength(2);
    expect(result.current.failure).toBeNull();
    // No probe: nothing would show its words.
    expect(calls.filter((c) => c.url.includes("/stream"))).toHaveLength(0);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(REOPEN_FIRST_MS);
    });
    expect(FakeEventSource.open.map((es) => es.url)).toEqual(["/api/sessions/s1/stream?from=5"]);
    act(() => {
      FakeEventSource.last.emit(textEvent(6, "caught up"));
    });
    expect(result.current.items).toHaveLength(3);
    expect(result.current.failure).toBeNull();
  });

  it("leaves a dropped connection to the browser's own reconnect", async () => {
    fakeTimeouts();
    renderHook(() => useLiveSession("s1", everyWrite));
    await act(async () => {
      FakeEventSource.last.onerror?.();
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(FakeEventSource.instances).toHaveLength(1);
  });
});

describe("a model read that fails (AFK-8504)", () => {
  it("leaves the effort unknown and asks again until one answers", async () => {
    fakeTimeouts();
    const replies = [
      doorReply(504, "upstream request timeout"),
      { ok: true, status: 200, json: async () => ({ models: [{ value: "opus", displayName: "Opus", description: "" }], current: "opus", effort: "high" }) } as Response,
    ];
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      calls.push({ url, method: "GET", body: undefined });
      return url.includes("/model") ? replies.shift()! : ({ ok: true, status: 200, json: async () => ({}) } as Response);
    }));
    const { result } = renderHook(() => useLiveSession("s1", everyWrite));
    act(() => {
      FakeEventSource.last.emit(statusEvent(1, "idle"));
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300);
    });
    expect(calls.filter((c) => c.url.includes("/model"))).toHaveLength(1);
    expect(result.current.effortKnown).toBe(false);
    expect(result.current.models).toEqual([]);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(REOPEN_FIRST_MS);
    });
    expect(calls.filter((c) => c.url.includes("/model"))).toHaveLength(2);
    expect(result.current.models.map((m) => m.value)).toEqual(["opus"]);
    expect(result.current.effortKnown).toBe(true);
    expect(result.current.effort).toBe("high");
  });
});

/**
 * AFK-14902: a frame sets only the values it changed, so whatever reads one
 * that held renders nothing new: the context's use was a new object every
 * frame, and a status alone gave the rows a new array.
 */
describe("a frame sets only what it changed", () => {
  const statusEvent = (seq: number, status: string): SessionEvent => ({ seq, sessionId: "s1", type: "status", payload: { status }, createdAt: "2026-08-27T00:00:00.000Z" });
  const delta = (seq: number, text: string) =>
    sdkEvent(seq, { type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } } });

  it("keeps the rows and the context's use where a frame moved neither", () => {
    const { result } = renderHook(() => useLiveSession("s1", everyWrite));
    act(() => FakeEventSource.last.emit(textEvent(1, "hello")));
    const { items, usage } = result.current;
    act(() => FakeEventSource.last.emit(statusEvent(2, "running")));
    expect(result.current.status).toBe("running");
    expect(result.current.items).toBe(items);
    expect(result.current.usage).toBe(usage);
  });

  it("gives the rows a new array on a streamed delta, and keeps the context's use", () => {
    const { result } = renderHook(() => useLiveSession("s1", everyWrite));
    act(() => {
      FakeEventSource.last.emit(sdkEvent(1, { type: "stream_event", event: { type: "content_block_start", index: 0, content_block: { type: "text" } } }));
      FakeEventSource.last.emit(delta(2, "so"));
    });
    const { items, usage } = result.current;
    act(() => FakeEventSource.last.emit(delta(3, " far")));
    expect(result.current.items).not.toBe(items);
    expect(result.current.items[0]).toMatchObject({ kind: "text", text: "so far" });
    expect(result.current.usage).toBe(usage);
  });
});
