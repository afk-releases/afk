// @vitest-environment jsdom
//
// Explorations' search reads the server once typing settles (AFK-1727): the
// box writes `?q=` at every key, but a typed word costs one read of
// `/api/explorations`, not one per key, and clearing the box reads the
// unsearched list at once.

import { useSyncExternalStore } from "react";
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PageScope } from "@/lib/scope";
import { SEARCH_SETTLE_MS } from "@/hooks/use-settled";
import ExplorationsView from "./ExplorationsView";
import { expectAccessible } from "./test-a11y";

/** `?q=` as the page URL holds it, and every endpoint the view has read. */
const page = vi.hoisted(() => {
  let q: string | null = null;
  const listeners = new Set<() => void>();
  return {
    reads: [] as string[],
    get: () => q,
    set: (next: string | null) => {
      q = next;
      for (const l of listeners) l();
    },
    reset: () => {
      q = null;
      listeners.clear();
    },
    subscribe: (l: () => void) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
  };
});

vi.mock("@/lib/client-data", async () => {
  const { useEffect } = await import("react");
  return {
    useUrlState: () => [useSyncExternalStore(page.subscribe, page.get), page.set],
    // A read is an endpoint the view starts on, as `useDetail` fetches it.
    useDetail: (endpoint: string) => {
      useEffect(() => void page.reads.push(endpoint), [endpoint]);
      return { data: null, refresh: vi.fn() };
    },
    useDoc: () => ({ doc: null, selectedDocId: null, setSelectedDocId: vi.fn() }),
  };
});
vi.mock("@/lib/session-pages-client", () => ({
  useOlderSessions: () => ({ merge: <T,>(s: T[]) => s, more: vi.fn() }),
}));
vi.mock("./SessionPane", () => ({ useSessionUrlState: () => [null] }));
vi.mock("./you-context", () => ({ useYou: () => null }));
vi.mock("./PageHeader", () => ({ default: () => null }));
vi.mock("./TabTitle", () => ({ default: () => null, TAB_RANK: { doc: 1 } }));
vi.mock("./Explorations", () => ({
  default: ({ search }: { search: { value: string; onChange: (q: string) => void } }) => (
    <input aria-label="Search" value={search.value} onChange={(e) => search.onChange(e.target.value)} />
  ),
}));

const scope = { scope: { kind: "all" } } as PageScope;

/** Types one key the way the box does: the whole value so far, through `onChange`. */
function type(word: string) {
  for (let i = 1; i <= word.length; i++) {
    act(() => page.set(word.slice(0, i)));
    act(() => void vi.advanceTimersByTime(80));
  }
}

describe("Explorations' search", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    page.reads.length = 0;
    page.reset();
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it("reads as accessible to axe: names, roles and labels (Q8)", async () => {
    render(<ExplorationsView scope={scope} />);
    await expectAccessible(document.body, "ExplorationsView");
  });

  it("reads once for a typed word, not once per key", () => {
    render(<ExplorationsView scope={scope} />);
    expect(page.reads).toEqual(["/api/explorations"]);

    type("roadmap");
    // Every key is on the page's URL, so a reload keeps it.
    expect((screen.getByLabelText("Search") as HTMLInputElement).value).toBe("roadmap");
    expect(page.reads).toEqual(["/api/explorations"]);

    act(() => void vi.advanceTimersByTime(SEARCH_SETTLE_MS));
    expect(page.reads).toEqual(["/api/explorations", "/api/explorations?q=roadmap"]);
  });

  it("goes back to the unsearched list at once when the box is cleared", () => {
    render(<ExplorationsView scope={scope} />);
    type("roadmap");
    act(() => void vi.advanceTimersByTime(SEARCH_SETTLE_MS));
    page.reads.length = 0;

    act(() => page.set(null));
    expect(page.reads).toEqual(["/api/explorations"]);
  });
});
