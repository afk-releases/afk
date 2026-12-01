// @vitest-environment jsdom
//
// AFK-2328: a visible tab nobody uses refetched every view it mounted on
// every nudge, all night. After five minutes with no input a nudge refetches
// nothing, every poll slows to the minute, and the first input catches each
// view up once. The live channel and `useDetail` are the real ones here; only
// the socket and the network are stand-ins.

import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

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

let fetched: string[] = [];

beforeEach(() => {
  vi.resetModules();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  fetched = [];
  FakeSocket.last = null;
  vi.stubGlobal("WebSocket", FakeSocket);
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      if (url === "/api/terminal/ticket") return new Response(JSON.stringify({ ticket: "t", port: 1 }));
      fetched.push(url);
      return new Response(JSON.stringify({ url, n: fetched.length }));
    }),
  );
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/** A page of three views, the channel open, and their first fetches done. */
async function page(opts: { pollMs?: number } = {}) {
  const { useDetail } = await import("./client-data");
  const idle = await import("./idle-client");
  renderHook(() => {
    useDetail("/api/a", opts);
    useDetail("/api/b", opts);
    useDetail("/api/c", opts);
  });
  await act(() => vi.advanceTimersByTimeAsync(0));
  act(() => FakeSocket.last!.onopen?.());
  fetched = [];
  return idle;
}

async function nudge() {
  act(() => FakeSocket.last!.nudge());
  await act(() => vi.advanceTimersByTimeAsync(0));
}

async function input(event: Event) {
  act(() => {
    window.dispatchEvent(event);
  });
  await act(() => vi.advanceTimersByTimeAsync(0));
}

describe("an idle page (AFK-2328)", () => {
  it("refetches each view on a nudge while somebody is using it", async () => {
    const idle = await page();
    await act(() => vi.advanceTimersByTimeAsync(idle.IDLE_AFTER_MS - 1_000));
    expect(idle.pageIdle()).toBe(false);
    // The minute poll ran meanwhile; the nudge is what is counted.
    fetched = [];
    await nudge();
    expect(fetched.sort()).toEqual(["/api/a", "/api/b", "/api/c"]);
  });

  it("refetches nothing on a nudge, and its first input refetches each view once", async () => {
    const idle = await page();
    await act(() => vi.advanceTimersByTimeAsync(idle.IDLE_AFTER_MS));
    expect(idle.pageIdle()).toBe(true);
    fetched = [];
    for (let i = 0; i < 5; i++) await nudge();
    expect(fetched).toEqual([]);

    await input(new KeyboardEvent("keydown", { key: "j" }));
    expect(idle.pageIdle()).toBe(false);
    expect(fetched.sort()).toEqual(["/api/a", "/api/b", "/api/c"]);

    // Awake again, a nudge is a nudge.
    fetched = [];
    await nudge();
    expect(fetched.sort()).toEqual(["/api/a", "/api/b", "/api/c"]);
  });

  it("stays awake while input keeps coming", async () => {
    const idle = await page();
    for (let i = 0; i < 4; i++) {
      await act(() => vi.advanceTimersByTimeAsync(idle.IDLE_AFTER_MS / 2));
      await input(new Event("wheel"));
    }
    expect(idle.pageIdle()).toBe(false);
  });

  it("is not woken by a scroll, or by a pointer that did not move", async () => {
    const idle = await page();
    await input(new MouseEvent("pointermove", { clientX: 10, clientY: 10 }));
    await act(() => vi.advanceTimersByTimeAsync(idle.IDLE_AFTER_MS));
    expect(idle.pageIdle()).toBe(true);
    fetched = [];

    await input(new Event("scroll"));
    await input(new MouseEvent("pointermove", { clientX: 10, clientY: 10 }));
    expect(idle.pageIdle()).toBe(true);
    expect(fetched).toEqual([]);

    await input(new MouseEvent("pointermove", { clientX: 11, clientY: 10 }));
    expect(idle.pageIdle()).toBe(false);
  });

  it("is woken by focus moving within the page", async () => {
    const idle = await page();
    await act(() => vi.advanceTimersByTimeAsync(idle.IDLE_AFTER_MS));
    fetched = [];
    await input(new FocusEvent("focusin"));
    expect(idle.pageIdle()).toBe(false);
    expect(fetched.sort()).toEqual(["/api/a", "/api/b", "/api/c"]);
  });

  /* AFK-3107: a question card arriving on an idle tab focuses itself, and
     that woke the page, so its person counted as watching. */
  it("is not woken by focus the page's own script moves", async () => {
    const idle = await page();
    const card = document.createElement("button");
    document.body.append(card);
    await act(() => vi.advanceTimersByTimeAsync(idle.IDLE_AFTER_MS));
    fetched = [];
    act(() => card.focus());
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(document.activeElement).toBe(card);
    expect(idle.pageIdle()).toBe(true);
    expect(fetched).toEqual([]);
    card.blur();
    // A move that isn't the page's, as a screen reader's, still wakes it.
    await input(new FocusEvent("focusin"));
    expect(idle.pageIdle()).toBe(false);
    card.remove();
  });

  it("is woken by focus coming to the window", async () => {
    const idle = await page();
    await act(() => vi.advanceTimersByTimeAsync(idle.IDLE_AFTER_MS));
    expect(idle.pageIdle()).toBe(true);
    await input(new FocusEvent("focus"));
    expect(idle.pageIdle()).toBe(false);
  });

  it("slows a quicker poll to the minute while idle, and back as it wakes", async () => {
    const idle = await page({ pollMs: 5_000 });
    await act(() => vi.advanceTimersByTimeAsync(10_000));
    expect(fetched.filter((u) => u === "/api/a")).toHaveLength(2);

    await act(() => vi.advanceTimersByTimeAsync(idle.IDLE_AFTER_MS));
    expect(idle.pageIdle()).toBe(true);
    fetched = [];
    await act(() => vi.advanceTimersByTimeAsync(idle.IDLE_POLL_MS * 3));
    expect(fetched.filter((u) => u === "/api/a")).toHaveLength(3);

    await input(new Event("pointerdown"));
    fetched = [];
    await act(() => vi.advanceTimersByTimeAsync(10_000));
    expect(fetched.filter((u) => u === "/api/a")).toHaveLength(2);
  });
});
