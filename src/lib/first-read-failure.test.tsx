// @vitest-environment jsdom
//
// AFK-4652: the reads outside `useDetail` that a region waits on (a todo's
// pane, an open document) say why their first read failed, in failureLine's
// words, and clear it once a read brings the answer.

import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useDoc } from "./client-data";
import { useTodoPane } from "./todo-pane-client";

vi.mock("next/navigation", () => ({
  usePathname: () => "/p/fixture/docs",
  useSearchParams: () => new URLSearchParams("doc=d1"),
  useRouter: () => ({ push: () => {}, replace: () => {} }),
}));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const DOOR = "afk answered 504: upstream request timeout. It may still go through.";

/** Answers the door's 504 until `ok` is set, then `body`. */
function server(body: unknown) {
  const state = { ok: false };
  vi.stubGlobal(
    "fetch",
    vi.fn(async () =>
      state.ok
        ? new Response(JSON.stringify(body), { status: 200 })
        : new Response("upstream request timeout", { status: 504, headers: { "content-type": "text/plain" } }),
    ),
  );
  return state;
}

describe("a todo's pane (useTodoPane)", () => {
  it("says why its first read failed, then shows the pane a later read brings", async () => {
    const at = server({ todo: { ref: "FIX-41", title: "A todo" } });
    const { result } = renderHook(() => useTodoPane("FIX-41"));
    await waitFor(() => expect(result.current.failure).toBe(DOOR));
    expect(result.current.pane).toBeNull();
    at.ok = true;
    await act(async () => void (await result.current.refresh()));
    expect(result.current.pane?.todo.ref).toBe("FIX-41");
    expect(result.current.failure).toBeNull();
  });

  it("says nothing when a refetch fails with the pane on screen", async () => {
    const at = server({ todo: { ref: "FIX-42", title: "A todo" } });
    at.ok = true;
    const { result } = renderHook(() => useTodoPane("FIX-42"));
    await waitFor(() => expect(result.current.pane?.todo.ref).toBe("FIX-42"));
    at.ok = false;
    await act(async () => void (await result.current.refresh()));
    expect(result.current.pane?.todo.ref).toBe("FIX-42");
    expect(result.current.failure).toBeNull();
  });
});

describe("an open document (useDoc)", () => {
  it("says why its first load failed, as docFailure, until a load brings the article", async () => {
    const at = server({ doc: { id: "d1", title: "A doc", content: "", updatedAt: "2026-11-19T00:00:00.000Z" } });
    const { result } = renderHook(() => useDoc());
    await waitFor(() => expect(result.current.docFailure).toBe(DOOR));
    expect(result.current.docLoading).toBe(true);
    at.ok = true;
    await waitFor(() => expect(result.current.doc?.id).toBe("d1"), { timeout: 15_000 });
    expect(result.current.docFailure).toBeNull();
  });
});
