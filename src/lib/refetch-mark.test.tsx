// @vitest-environment jsdom
//
// AFK-6307: the reads outside `useDetail` that read again what they draw, a
// todo's pane, an open document and a product's closed todos, mark such a
// fetch a refetch, and leave a first look and a read a press asks for
// unmarked.

import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useClosedHalf } from "@/components/ProductTodosTab";
import { POLL_MS, useDoc } from "./client-data";
import { REFETCH_HEADER } from "./refetch-mark";
import { useTodoPane } from "./todo-pane-client";

vi.mock("next/navigation", () => ({
  usePathname: () => "/p/fixture/docs",
  useSearchParams: () => new URLSearchParams("doc=d1"),
  useRouter: () => ({ push: () => {}, replace: () => {} }),
}));

const live = vi.hoisted(() => ({ listeners: new Set<() => void>() }));
vi.mock("./live-client", () => ({
  useLive: (listener: (() => void) | null) => {
    if (listener) live.listeners.add(listener);
    return true;
  },
  liveConnected: () => true,
  watchLive: () => () => {},
}));

let sent: { url: string; refetch: boolean }[] = [];
// A fetch to hold open, where a test sets it: answered once `answer` is called.
let hold: { answer: () => void } | null = null;
let holding = false;
const bodyOf = (url: string) =>
  url.startsWith("/api/docs")
    ? { doc: { id: "d1", title: "A doc", content: "", updatedAt: "2026-11-20T00:00:00.000Z" } }
    : url.startsWith("/api/products")
      ? { todos: [{ id: "t1", ref: "FIX-9" }], counts: { matching: 1 }, next: null }
      : { todo: { ref: "FIX-61", title: "A todo" } };
beforeEach(() => {
  sent = [];
  hold = null;
  holding = false;
  live.listeners.clear();
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      sent.push({ url, refetch: new Headers(init?.headers).get(REFETCH_HEADER) === "1" });
      if (holding) {
        holding = false;
        await new Promise<void>((answer) => (hold = { answer }));
      }
      return new Response(JSON.stringify(bodyOf(url)), { status: 200, headers: { ETag: '"e1"' } });
    }),
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const nudge = () =>
  act(() => {
    for (const listener of live.listeners) listener();
  });

describe("a todo's pane (useTodoPane)", () => {
  it("reads its first look unmarked, marks a nudge's and a held pane's remount, and never a refresh()", async () => {
    const first = renderHook(() => useTodoPane("FIX-61"));
    await waitFor(() => expect(first.result.current.pane?.todo.ref).toBe("FIX-61"));
    expect(sent.map((s) => s.refetch)).toEqual([false]);
    nudge();
    await waitFor(() => expect(sent).toHaveLength(2));
    expect(sent[1].refetch).toBe(true);
    await act(async () => void (await first.result.current.refresh()));
    expect(sent[2].refetch).toBe(false);
    first.unmount();
    renderHook(() => useTodoPane("FIX-61"));
    await waitFor(() => expect(sent).toHaveLength(4));
    expect(sent[3].refetch).toBe(true);
  });

  it("sends a refresh() asked while a marked read is in flight unmarked, once that read is answered", async () => {
    const { result } = renderHook(() => useTodoPane("FIX-61"));
    await waitFor(() => expect(result.current.pane?.todo.ref).toBe("FIX-61"));
    holding = true;
    nudge();
    await waitFor(() => expect(hold).not.toBeNull());
    expect(sent[1].refetch).toBe(true);
    let pressed: Promise<unknown> | undefined;
    act(() => void (pressed = result.current.refresh()));
    expect(sent).toHaveLength(2);
    await act(async () => {
      hold!.answer();
      await pressed;
    });
    expect(sent).toHaveLength(3);
    expect(sent[2].refetch).toBe(false);
  });
});

describe("an open document (useDoc)", () => {
  it("reads the selection's first load unmarked, and marks a nudge's once the article is drawn", async () => {
    const { result } = renderHook(() => useDoc());
    await waitFor(() => expect(result.current.doc?.id).toBe("d1"));
    expect(sent[0].refetch).toBe(false);
    const before = sent.length;
    nudge();
    await waitFor(() => expect(sent.length).toBeGreaterThan(before));
    expect(sent.slice(before).every((s) => s.refetch)).toBe(true);
  });
});

describe("a product's closed todos (useClosedHalf)", () => {
  const closedAt = (q: string) => `/api/products/p1/todos?half=closed${q}`;

  it("reads the first page and a changed list's first page unmarked, marks a nudge's and the poll's, and never a refresh()", async () => {
    // The poll, as the hook set it, called by hand rather than by waiting a minute.
    const intervals = vi.spyOn(globalThis, "setInterval");
    const poll = () => {
      const set = intervals.mock.calls.filter(([, ms]) => ms === POLL_MS).at(-1);
      (set![0] as () => void)();
    };
    try {
      const { result, rerender } = renderHook(({ endpoint }) => useClosedHalf(endpoint, true), { initialProps: { endpoint: closedAt("") } });
      await waitFor(() => expect(result.current.page?.todos).toHaveLength(1));
      expect(sent.map((s) => s.refetch)).toEqual([false]);
      nudge();
      await waitFor(() => expect(sent).toHaveLength(2));
      expect(sent[1].refetch).toBe(true);
      act(poll);
      await waitFor(() => expect(sent).toHaveLength(3));
      expect(sent[2].refetch).toBe(true);
      await act(async () => void (await result.current.refresh()));
      expect(sent).toHaveLength(4);
      expect(sent[3].refetch).toBe(false);
      // A search narrows the list: its first page is a look nobody has drawn yet.
      rerender({ endpoint: closedAt("&q=gift") });
      await waitFor(() => expect(sent.some((s) => s.url.includes("q=gift"))).toBe(true));
      expect(sent.filter((s) => s.url.includes("q=gift")).map((s) => s.refetch)).toEqual([false]);
    } finally {
      intervals.mockRestore();
    }
  });
});
