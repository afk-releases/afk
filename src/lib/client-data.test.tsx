// @vitest-environment jsdom
//
// AFK-718: under a busy board the live channel nudges about once a second,
// and every hook used to start a fetch per nudge whether or not the last one
// had come back. One request in flight per hook and at most one after it;
// a response for an endpoint the hook has left is dropped; and only a 404
// makes a view say its thing is missing.

import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ATTEMPT_DEADLINE_MS,
  failureLine,
  FIRST_GAP_MS,
  forget,
  forgetKept,
  KEEP_MAX,
  KEEP_MS,
  keepFor,
  mutate,
  POLL_MS,
  pressFailure,
  reread,
  singleFlight,
  useAgainWhile,
  useDetail,
  useReadOnce,
} from "./client-data";
import { SUPERSEDED_HEADER } from "./refetch-mark";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: () => {} }),
  useSearchParams: () => new URLSearchParams(),
}));

// The live channel's socket is not what is under test: a nudge is a call to
// every hook's listener in one pass, as `tellAll` makes it.
const live = vi.hoisted(() => ({ listeners: new Set<() => void>() }));
// A hook given null hears nothing, and one that unmounts stops hearing, as the
// real channel's subscription does, so no case counts a request a nudge
// could never cause.
vi.mock("./live-client", async () => {
  const { useEffect } = await import("react");
  return {
    useLive: (listener: (() => void) | null) => {
      useEffect(() => {
        if (!listener) return;
        live.listeners.add(listener);
        return () => {
          live.listeners.delete(listener);
        };
      }, [listener]);
      return true;
    },
    liveConnected: () => true,
    watchLive: () => () => {},
  };
});

interface Pending {
  url: string;
  answer: (status: number, body: unknown, headers?: Record<string, string>) => void;
  init?: RequestInit;
}

let pending: Pending[] = [];

beforeEach(() => {
  pending = [];
  live.listeners.clear();
  vi.stubGlobal(
    "fetch",
    vi.fn(
      (url: string, init?: RequestInit) =>
        new Promise((resolve, reject) => {
          // An abort rejects, as a browser's fetch does.
          init?.signal?.addEventListener("abort", () => reject(new DOMException("The operation was aborted.", "AbortError")));
          pending.push({
            url,
            answer: (status, body, headers?: Record<string, string>) =>
              resolve(new Response(status === 304 ? null : JSON.stringify(body), { status, headers })),
            init,
          });
        }),
    ),
  );
});

afterEach(() => {
  cleanup();
  forgetKept();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function answer(i: number, status: number, body: unknown, headers?: Record<string, string>) {
  await act(async () => {
    pending[i].answer(status, body, headers);
    await new Promise((r) => setTimeout(r, 0));
  });
}

describe("singleFlight", () => {
  it("runs one load at a time, and one more for everything asked meanwhile", async () => {
    let runs = 0;
    let release!: () => void;
    const load = singleFlight(async () => {
      runs++;
      if (runs === 1) await new Promise<void>((r) => (release = r));
    });
    const first = load();
    for (let i = 0; i < 10; i++) void load();
    expect(runs).toBe(1);
    release();
    await first;
    expect(runs).toBe(2);
  });
});

describe("useDetail", () => {
  it("keeps one request in flight however often it is asked, and one more after it", async () => {
    const { result } = renderHook(() => useDetail<{ n: number }>("/api/thing"));
    expect(pending).toHaveLength(1);
    act(() => {
      for (let i = 0; i < 5; i++) void result.current.refresh();
    });
    expect(pending).toHaveLength(1);
    await answer(0, 200, { n: 1 });
    await waitFor(() => expect(pending).toHaveLength(2));
    await answer(1, 200, { n: 2 });
    expect(result.current.data).toEqual({ n: 2 });
    expect(pending).toHaveLength(2);
  });

  it("drops a response for the endpoint it has since left", async () => {
    const { result, rerender } = renderHook(({ url }) => useDetail<{ which: string }>(url), {
      initialProps: { url: "/api/a" },
    });
    rerender({ url: "/api/b" });
    await waitFor(() => expect(pending.map((p) => p.url)).toEqual(["/api/a", "/api/b"]));
    await answer(1, 200, { which: "b" });
    await answer(0, 200, { which: "a" });
    expect(result.current.data).toEqual({ which: "b" });
  });

  it("keeps the same object when the response has not changed", async () => {
    const { result } = renderHook(() => useDetail<{ list: number[] }>("/api/thing"));
    await answer(0, 200, { list: [1] });
    const first = result.current.data;
    act(() => void result.current.refresh());
    await answer(1, 200, { list: [1] });
    expect(result.current.data).toBe(first);
  });

  it("is missing only on a 404, and found again on the next success", async () => {
    const { result } = renderHook(() => useDetail<{ n: number }>("/api/thing"));
    await answer(0, 200, { n: 1 });
    act(() => void result.current.refresh());
    await answer(1, 500, { error: "boom" });
    expect(result.current.missing).toBe(false);
    expect(result.current.data).toEqual({ n: 1 });
    act(() => void result.current.refresh());
    await answer(2, 404, { error: "gone" });
    expect(result.current.missing).toBe(true);
    act(() => void result.current.refresh());
    await answer(3, 200, { n: 2 });
    expect(result.current.missing).toBe(false);
    expect(result.current.data).toEqual({ n: 2 });
  });

  it("reports why its first read failed, in failureLine's words, until a read succeeds (AFK-4090)", async () => {
    const replies: (() => Promise<Response>)[] = [
      async () => new Response("upstream request timeout", { status: 504, headers: { "content-type": "text/plain" } }),
      async () => new Response(null, { status: 502 }),
      async () => new Response("<html><body>oops</body></html>", { status: 500, headers: { "content-type": "text/html" } }),
      async () => new Response(JSON.stringify({ error: "the plan couldn't be worked out" }), { status: 500, headers: { "content-type": "application/json" } }),
      async () => Promise.reject(new TypeError("Load failed")),
      async () => new Response(JSON.stringify({ n: 1 }), { status: 200 }),
    ];
    vi.stubGlobal("fetch", vi.fn(() => replies.shift()!()));
    const { result } = renderHook(() => useDetail<{ n: number }>("/api/failing"));
    await waitFor(() => expect(result.current.failure).toBe("afk answered 504: upstream request timeout. It may still go through."));
    const next = async (line: string) => {
      await act(async () => void (await result.current.refresh()));
      await waitFor(() => expect(result.current.failure).toBe(line));
      expect(result.current.data).toBeNull();
      expect(result.current.missing).toBe(false);
    };
    await next("afk answered 502 with nothing more.");
    await next("afk answered 500.");
    await next("the plan couldn't be worked out");
    await next("afk couldn't be reached.");
    // The next read that succeeds clears it and sets the data.
    await act(async () => void (await result.current.refresh()));
    await waitFor(() => expect(result.current.data).toEqual({ n: 1 }));
    expect(result.current.failure).toBeNull();
  });

  it("reports nothing when a refetch fails with an answer on screen (AFK-4090)", async () => {
    const { result } = renderHook(() => useDetail<{ n: number }>("/api/thing"));
    await answer(0, 200, { n: 1 });
    act(() => void result.current.refresh());
    await answer(1, 504, "upstream request timeout");
    expect(result.current.data).toEqual({ n: 1 });
    expect(result.current.failure).toBeNull();
  });

  it("reports a new endpoint's failed first read while the last endpoint's answer stands in for it (AFK-4652)", async () => {
    const { result, rerender } = renderHook(({ url }) => useDetail<{ n: number }>(url), { initialProps: { url: "/api/pace" } });
    await answer(0, 200, { n: 1 });
    rerender({ url: "/api/pace?try=5" });
    await answer(1, 504, { error: "the what-if couldn't be worked out" }, { "content-type": "application/json" });
    await waitFor(() => expect(result.current.failure).toBe("the what-if couldn't be worked out"));
    expect(result.current.data).toEqual({ n: 1 });
  });

  it("draws a tried pace another ask made moot as still loading, and a plain 409 as a failure (AFK-11366)", async () => {
    const replies: (() => Promise<Response>)[] = [
      async () => Response.json({ error: "a later pace was tried" }, { status: 409, headers: { [SUPERSEDED_HEADER]: "1" } }),
      async () => Response.json({ error: "a later pace was tried" }, { status: 409 }),
    ];
    const fetched = vi.fn(() => replies.shift()!());
    vi.stubGlobal("fetch", fetched);
    const { result } = renderHook(() => useDetail<{ n: number }>("/api/pace?try=7"));
    await waitFor(() => expect(fetched).toHaveBeenCalledTimes(1));
    await act(async () => {});
    expect(result.current).toMatchObject({ data: null, missing: false, failure: null });
    await act(async () => void (await result.current.refresh()));
    await waitFor(() => expect(result.current.failure).toBe("a later pace was tried"));
  });

  it("fetches a URL once however many components show it, and shares what came back (AFK-729)", async () => {
    const a = renderHook(() => useDetail<{ n: number }>("/api/shared"));
    const b = renderHook(() => useDetail<{ n: number }>("/api/shared"));
    expect(pending).toHaveLength(1);
    await answer(0, 200, { n: 1 });
    expect(a.result.current.data).toEqual({ n: 1 });
    expect(b.result.current.data).toBe(a.result.current.data);
    b.unmount();
    act(() => void a.result.current.refresh());
    await answer(1, 200, { n: 2 });
    expect(a.result.current.data).toEqual({ n: 2 });
  });

  it("fetches once for a nudge however many of a URL's hooks hear it", async () => {
    renderHook(() => useDetail<{ n: number }>("/api/nudged"));
    renderHook(() => useDetail<{ n: number }>("/api/nudged"));
    await answer(0, 200, { n: 1 });
    act(() => {
      for (const listener of live.listeners) listener();
    });
    expect(pending).toHaveLength(2);
  });

  it("sends back the ETag it holds, and keeps its data on a 304", async () => {
    const { result } = renderHook(() => useDetail<{ n: number }>("/api/tagged"));
    await answer(0, 200, { n: 1 }, { ETag: '"one"' });
    const first = result.current.data;
    act(() => void result.current.refresh());
    expect(new Headers(pending[1].init?.headers).get("If-None-Match")).toBe('"one"');
    await answer(1, 304, null, { ETag: '"one"' });
    expect(result.current.data).toBe(first);
    expect(result.current.missing).toBe(false);
  });

  it("forgets the ETag on an optimistic write, so the next answer is set whatever it says", async () => {
    const { result } = renderHook(() => useDetail<{ n: number }>("/api/optimistic"));
    await answer(0, 200, { n: 1 }, { ETag: '"one"' });
    act(() => result.current.setData({ n: 9 }));
    act(() => void result.current.refresh());
    expect(new Headers(pending[1].init?.headers).get("If-None-Match")).toBeNull();
    await answer(1, 200, { n: 1 }, { ETag: '"one"' });
    expect(result.current.data).toEqual({ n: 1 });
  });
});

// AFK-3083: a page you go back to draws its last answer at once, and its
// mount refetches with the ETag, so what changed swaps in.
describe("the keep", () => {
  /** A reader of `url` that has had its answer, then unmounted. */
  async function leave(url: string, body: unknown, etag: string) {
    const first = renderHook(() => useDetail<unknown>(url));
    const i = pending.length - 1;
    await answer(i, 200, body, { ETag: etag });
    first.unmount();
  }

  /** What a reader mounting on `url` draws in its first render. */
  function firstRender(url: string) {
    const renders: unknown[] = [];
    renderHook(() => {
      const { data } = useDetail<unknown>(url);
      renders.push(data);
    });
    return renders[0];
  }

  it("draws a left URL's last answer in the next reader's first render, and refetches with its ETag", async () => {
    await leave("/api/back", { rows: [1, 2] }, '"rows"');
    expect(firstRender("/api/back")).toEqual({ rows: [1, 2] });
    expect(pending).toHaveLength(2);
    expect(new Headers(pending[1].init?.headers).get("If-None-Match")).toBe('"rows"');
  });

  it("swaps in what changed when the refetch answers", async () => {
    await leave("/api/back", { n: 1 }, '"one"');
    const { result } = renderHook(() => useDetail<{ n: number }>("/api/back"));
    expect(result.current.data).toEqual({ n: 1 });
    await answer(1, 200, { n: 2 }, { ETag: '"two"' });
    expect(result.current.data).toEqual({ n: 2 });
  });

  it("drops an answer kept past KEEP_MS (5 minutes)", async () => {
    expect(KEEP_MS).toBe(5 * 60_000);
    vi.useFakeTimers({ shouldAdvanceTime: true });
    await leave("/api/old", { n: 1 }, '"one"');
    vi.advanceTimersByTime(KEEP_MS - 1);
    expect(firstRender("/api/old")).toEqual({ n: 1 });
    cleanup();
    vi.advanceTimersByTime(KEEP_MS);
    expect(firstRender("/api/old")).toBeNull();
    expect(new Headers(pending.at(-1)?.init?.headers).get("If-None-Match")).toBeNull();
  });

  it("keeps at most KEEP_MAX (20) URLs, dropping the one left longest ago", async () => {
    expect(KEEP_MAX).toBe(20);
    for (let i = 0; i <= KEEP_MAX; i++) await leave(`/api/page/${i}`, { i }, `"${i}"`);
    expect(firstRender("/api/page/0")).toBeNull();
    expect(firstRender("/api/page/1")).toEqual({ i: 1 });
    expect(firstRender(`/api/page/${KEEP_MAX}`)).toEqual({ i: KEEP_MAX });
  });

  it("empties on the person's own write, so going back never shows the write undone", async () => {
    await leave("/api/back", { open: true }, '"open"');
    const written = mutate("/api/todos/1", { body: { state: "closed" } });
    pending.at(-1)?.answer(200, {});
    await act(async () => void (await written));
    expect(firstRender("/api/back")).toBeNull();
  });

  it("keeps a reader's answer standing through a write, since it hears the nudge", async () => {
    const { result } = renderHook(() => useDetail<{ n: number }>("/api/shown"));
    await answer(0, 200, { n: 1 });
    const written = mutate("/api/todos/1");
    pending.at(-1)?.answer(200, {});
    await act(async () => void (await written));
    expect(result.current.data).toEqual({ n: 1 });
  });

  it("forgets one URL's failed read, so its next reader asks again with nothing drawn meanwhile (AFK-11914)", async () => {
    const first = renderHook(() => useDetail<unknown>("/api/wider"));
    await answer(0, 504, "upstream request timeout");
    await waitFor(() => expect(first.result.current.failure).not.toBeNull());
    first.unmount();
    forget("/api/wider");
    const { result } = renderHook(() => useDetail<{ n: number }>("/api/wider"));
    expect(result.current).toMatchObject({ data: null, failure: null });
    expect(pending).toHaveLength(2);
    await answer(1, 200, { n: 1 });
    expect(result.current.data).toEqual({ n: 1 });
  });

  it("leaves a URL something still reads where it is forgotten", async () => {
    const { result } = renderHook(() => useDetail<{ n: number }>("/api/shown"));
    await answer(0, 200, { n: 1 });
    forget("/api/shown");
    expect(result.current.data).toEqual({ n: 1 });
    act(() => void result.current.refresh());
    await answer(1, 200, { n: 2 });
    expect(result.current.data).toEqual({ n: 2 });
  });

  it("empties when the person signed in changes, and not when the same person draws again", async () => {
    keepFor("p-1");
    await leave("/api/back", { mine: "p-1" }, '"p-1"');
    keepFor("p-1");
    expect(firstRender("/api/back")).toEqual({ mine: "p-1" });
    cleanup();
    keepFor("p-2");
    expect(firstRender("/api/back")).toBeNull();
  });
});

// AFK-14736: a write re-reads another view on the page, and nothing it isn't showing.
describe("reread", () => {
  it("reads a URL again for every hook showing it", async () => {
    const one = renderHook(() => useDetail<{ n: number }>("/api/view", { pollMs: null }));
    const two = renderHook(() => useDetail<{ n: number }>("/api/view", { pollMs: null }));
    await answer(0, 200, { n: 1 });
    act(() => void reread("/api/view"));
    expect(pending.map((p) => p.url)).toEqual(["/api/view", "/api/view"]);
    await answer(1, 200, { n: 2 });
    expect(one.result.current.data).toEqual({ n: 2 });
    expect(two.result.current.data).toEqual({ n: 2 });
  });

  it("reads nothing for a URL never read, nor for one only kept", async () => {
    await reread("/api/never");
    const left = renderHook(() => useDetail<unknown>("/api/left", { pollMs: null }));
    await answer(0, 200, { n: 1 });
    left.unmount();
    await reread("/api/left");
    expect(pending.map((p) => p.url)).toEqual(["/api/left"]);
  });
});

// AFK-4707: the UX standard's *A failure reads in afk's words, never the browser's*.
describe("failureLine", () => {
  const reply = (status: number, body: string, type: string) => new Response(body || null, { status, headers: { "content-type": type } });

  it("words the door's 504 by its first line, and says it may still go through", async () => {
    expect(await failureLine(reply(504, "upstream request timeout\nmore", "text/plain"))).toBe(
      "afk answered 504: upstream request timeout. It may still go through.",
    );
  });

  it("says a reply with nothing in it is that", async () => {
    expect(await failureLine(reply(502, "", "text/plain"))).toBe("afk answered 502 with nothing more.");
  });

  it("gives a page of HTML as its status alone", async () => {
    expect(await failureLine(reply(500, "<!doctype html><html><body>Oops</body></html>", "text/html"))).toBe("afk answered 500.");
  });

  it("reads afk's own JSON error as it is, with no door's words after it", async () => {
    expect(await failureLine(Response.json({ error: "session is gone" }, { status: 504 }))).toBe("session is gone");
  });

  it("says afk couldn't be reached where fetch rejected, with none of the browser's words", async () => {
    expect(await failureLine(new TypeError("Load failed"))).toBe("afk couldn't be reached.");
  });
});

// AFK-4706: every press's failure, built by `mutate` through the one place.
describe("mutate's failure line", () => {
  const answering = (reply: () => Promise<Response>) => vi.stubGlobal("fetch", vi.fn(reply));
  const said = vi.fn();
  beforeEach(() => {
    said.mockReset();
    vi.stubGlobal("alert", said);
  });
  afterEach(() => vi.unstubAllGlobals());

  it.each([
    ["a 504 with a text body", () => new Response("upstream request timeout", { status: 504, headers: { "content-type": "text/plain" } }), 504, "afk answered 504: upstream request timeout. It may still go through."],
    ["a 502 with none", () => new Response(null, { status: 502 }), 502, "afk answered 502 with nothing more."],
    ["an HTML 500", () => new Response("<!doctype html><html><body>Oops</body></html>", { status: 500, headers: { "content-type": "text/html" } }), 500, "afk answered 500."],
    ["afk's JSON { error }", () => Response.json({ error: "the ceiling is below the load line" }, { status: 400 }), 400, "the ceiling is below the load line"],
  ])("words %s in afk's words", async (_, reply, status, line) => {
    answering(async () => reply());
    expect(await mutate("/api/cells/local", { method: "PATCH", body: { ceiling: 1 } })).toEqual(expect.objectContaining({ ok: false, status, line }));
  });

  it("returns rather than throws where fetch rejects, saying afk couldn't be reached", async () => {
    answering(() => Promise.reject(new TypeError("Load failed")));
    await expect(mutate("/api/cells/local", { method: "PATCH", body: { ceiling: 1 } })).resolves.toEqual({ ok: false, status: 0, data: {}, line: "afk couldn't be reached." });
  });

  it("raises no dialog of its own where a write fails, leaving the line to the press (AFK-11246)", async () => {
    answering(async () => Response.json({ error: "no such cell" }, { status: 404 }));
    expect(await mutate("/api/cells/x", { method: "PATCH" })).toEqual(expect.objectContaining({ ok: false, line: "no such cell" }));
    answering(() => Promise.reject(new TypeError("Load failed")));
    expect(await mutate("/api/cells/x", { method: "PATCH" })).toEqual(expect.objectContaining({ ok: false, line: "afk couldn't be reached." }));
    expect(said).not.toHaveBeenCalled();
  });

  it("leads a press's line with its own words, and a door's 504 alone, with no Could not before it", async () => {
    answering(async () => Response.json({ error: "no such cell" }, { status: 404 }));
    expect(pressFailure("Couldn't pause the cell", await mutate("/api/cells/x", { method: "PATCH" }) as { status: number; line: string })).toBe("Couldn't pause the cell: no such cell");
    answering(() => Promise.reject(new TypeError("Load failed")));
    expect(pressFailure("Couldn't pause the cell", await mutate("/api/cells/x", { method: "PATCH" }) as { status: number; line: string })).toBe("Couldn't pause the cell: afk couldn't be reached.");
    answering(async () => new Response("upstream request timeout", { status: 504, headers: { "content-type": "text/plain" } }));
    expect(pressFailure("Couldn't pause the cell", await mutate("/api/cells/x", { method: "PATCH" }) as { status: number; line: string })).toBe("afk answered 504: upstream request timeout. It may still go through.");
  });

  it("carries no line where afk took the write", async () => {
    answering(async () => Response.json({ ok: true }));
    expect(await mutate("/api/cells/x", { method: "PATCH" })).toEqual({ ok: true, status: 200, data: { ok: true } });
  });
});

// AFK-6307: a fetch of an answer the entry already draws, at a nudge, the
// poll or a kept answer's remount, carries the refetch mark; a first look and
// a fetch `refresh()` asks for, which a press may await, never do.
describe("the refetch mark", () => {
  const marked = (i: number) => new Headers(pending[i].init?.headers).get("x-afk-refetch") === "1";
  const nudge = () =>
    act(() => {
      for (const listener of live.listeners) listener();
    });

  it("leaves a view's first look unmarked, and marks a nudge's fetch once an answer is drawn", async () => {
    renderHook(() => useDetail<{ n: number }>("/api/marked"));
    expect(marked(0)).toBe(false);
    await answer(0, 200, { n: 1 }, { ETag: '"one"' });
    nudge();
    expect(marked(1)).toBe(true);
    expect(new Headers(pending[1].init?.headers).get("If-None-Match")).toBe('"one"');
  });

  it("marks the poll's fetch, and a kept answer's remount", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const first = renderHook(() => useDetail<{ n: number }>("/api/polled", { pollMs: 1000 }));
    await answer(0, 200, { n: 1 });
    await act(async () => void vi.advanceTimersByTime(1100));
    expect(pending).toHaveLength(2);
    expect(marked(1)).toBe(true);
    await answer(1, 200, { n: 1 });
    first.unmount();
    renderHook(() => useDetail<{ n: number }>("/api/polled", { pollMs: 1000 }));
    expect(marked(2)).toBe(true);
  });

  it("leaves a nudge unmarked while a 404 or a failure is all there is to show, but a 404 drawn is an answer", async () => {
    renderHook(() => useDetail<{ n: number }>("/api/failing"));
    await answer(0, 500, { error: "no" });
    nudge();
    expect(marked(1)).toBe(false);
    await answer(1, 404, { error: "gone" });
    nudge();
    expect(marked(2)).toBe(true);
  });

  it("never marks a fetch refresh() asks for", async () => {
    const { result } = renderHook(() => useDetail<{ n: number }>("/api/pressed"));
    await answer(0, 200, { n: 1 });
    act(() => void result.current.refresh());
    expect(marked(1)).toBe(false);
  });

  it("makes the fetch after a marked one unmarked where refresh() asked while it ran", async () => {
    const { result } = renderHook(() => useDetail<{ n: number }>("/api/merged"));
    await answer(0, 200, { n: 1 });
    nudge();
    expect(marked(1)).toBe(true);
    let settled = false;
    act(() => {
      void result.current.refresh().then(() => (settled = true));
    });
    // Merged into the flight on its way: one fetch, then one more after it.
    expect(pending).toHaveLength(2);
    await answer(1, 200, { n: 1 });
    await waitFor(() => expect(pending).toHaveLength(3));
    expect(marked(2)).toBe(false);
    expect(settled).toBe(false);
    await answer(2, 200, { n: 2 });
    expect(settled).toBe(true);
    expect(result.current.data).toEqual({ n: 2 });
  });
});

// AFK-9351: a place's own read that failed tries again one request at a
// time, never while its last is out, and backs off from a second to the
// minute, so a route that keeps failing is asked at most once a minute by
// each place, and a slow one never has two of a place's requests on it.
describe("a one-shot read that failed (AFK-9351)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  /** Time passing, with what it lets settle. */
  const pass = (ms: number) =>
    act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });
  /** A nudge of the live channel, as `tellAll` makes one. */
  const nudge = () =>
    act(async () => {
      for (const listener of [...live.listeners]) listener();
      await vi.advanceTimersByTimeAsync(0);
    });
  const reply = (i: number, status: number, body: unknown) =>
    act(async () => {
      pending[i].answer(status, body);
      await vi.advanceTimersByTimeAsync(0);
    });

  it("starts no second request while a try is out, however many nudges come", async () => {
    const { result } = renderHook(() => useReadOnce<{ n: number }>("/api/thing"));
    await reply(0, 500, { error: "no" });
    expect(result.current.failure).not.toBeNull();
    await pass(FIRST_GAP_MS);
    await nudge();
    expect(pending).toHaveLength(2);
    for (let i = 0; i < 5; i++) await nudge();
    // Short of the try's deadline, which would end it.
    await pass(ATTEMPT_DEADLINE_MS - 1000);
    await nudge();
    expect(pending).toHaveLength(2);
    expect(result.current.failure).not.toBeNull();
  });

  it("tries again at the first nudge past the gap once the last try has ended, and recovers when the route answers", async () => {
    const { result } = renderHook(() => useReadOnce<{ n: number }>("/api/thing"));
    await reply(0, 500, { error: "no" });
    // Inside the first gap, a nudge asks nothing.
    await nudge();
    expect(pending).toHaveLength(1);
    await pass(FIRST_GAP_MS);
    await nudge();
    expect(pending).toHaveLength(2);
    await reply(1, 200, { n: 1 });
    expect(result.current.data).toEqual({ n: 1 });
    expect(result.current.failure).toBeNull();
    // Answered, it hears no nudge and asks nothing more.
    expect(live.listeners.size).toBe(0);
    await pass(POLL_MS);
    expect(pending).toHaveLength(2);
  });

  it("doubles the gap at each failure in a row, up to the minute", async () => {
    renderHook(() => useReadOnce<{ n: number }>("/api/thing"));
    await reply(0, 500, { error: "no" });
    let gap = FIRST_GAP_MS;
    for (let i = 1; i <= 8; i++) {
      // Just short of the gap, a nudge asks nothing; at it, the next try goes.
      await pass(gap - 10);
      await nudge();
      expect(pending).toHaveLength(i);
      await pass(10);
      await nudge();
      expect(pending).toHaveLength(i + 1);
      await reply(i, 500, { error: "no" });
      gap = Math.min(POLL_MS, gap * 2);
    }
    expect(gap).toBe(POLL_MS);
  });

  it("starts the gaps again at a new URL", async () => {
    const { result, rerender } = renderHook(({ url }) => useReadOnce<{ n: number }>(url), { initialProps: { url: "/api/a" } });
    await reply(0, 500, { error: "no" });
    for (let i = 1; i <= 4; i++) {
      await pass(POLL_MS);
      await reply(i, 500, { error: "no" });
    }
    rerender({ url: "/api/b" });
    expect(pending).toHaveLength(6);
    await reply(5, 500, { error: "no" });
    await pass(FIRST_GAP_MS);
    await nudge();
    expect(pending).toHaveLength(7);
    expect(pending[6].url).toBe("/api/b");
    await reply(6, 200, { n: 1 });
    expect(result.current.data).toEqual({ n: 1 });
  });

  it("starts the gaps again once the read stops failing, a success or a reopen, with the key the same", async () => {
    const { result, rerender } = renderHook(({ failed }) => useAgainWhile(failed, "/api/thing"), { initialProps: { failed: true } });
    const tryOnce = () =>
      act(async () => {
        await result.current.reading(Promise.resolve());
      });
    await tryOnce();
    // Four failures in a row: the gap is now 16 seconds.
    for (let i = 1; i <= 4; i++) {
      await pass(FIRST_GAP_MS * 2 ** (i - 1));
      await nudge();
      expect(result.current.tries).toBe(i);
      await tryOnce();
    }
    rerender({ failed: false });
    rerender({ failed: true });
    await tryOnce();
    await pass(FIRST_GAP_MS);
    await nudge();
    expect(result.current.tries).toBe(5);
  });

  it("gives a try that never answers up at its deadline, says so, and tries again", async () => {
    const { result } = renderHook(() => useReadOnce<{ n: number }>("/api/thing"));
    await pass(ATTEMPT_DEADLINE_MS);
    expect(pending[0].init?.signal?.aborted).toBe(true);
    expect(result.current.failure).toBe("afk couldn't be reached.");
    await pass(FIRST_GAP_MS);
    await nudge();
    expect(pending).toHaveLength(2);
  });

  it("aborts the try that is out when the URL changes, so the new one never overlaps it", async () => {
    const { rerender } = renderHook(({ url }) => useReadOnce<{ n: number }>(url), { initialProps: { url: "/api/a" } });
    rerender({ url: "/api/b" });
    expect(pending).toHaveLength(2);
    expect(pending[0].init?.signal?.aborted).toBe(true);
    expect(pending[1].init?.signal?.aborted).toBe(false);
  });

  it("asks nothing more once the place unmounts, and aborts what is out", async () => {
    const { unmount } = renderHook(() => useReadOnce<{ n: number }>("/api/thing"));
    await reply(0, 500, { error: "no" });
    await pass(FIRST_GAP_MS);
    await nudge();
    unmount();
    expect(pending[1].init?.signal?.aborted).toBe(true);
    expect(live.listeners.size).toBe(0);
    await pass(POLL_MS * 2);
    expect(pending).toHaveLength(2);
  });
});
