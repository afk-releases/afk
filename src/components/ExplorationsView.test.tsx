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
    /** What `/api/explorations` answers: nothing, unless a test gives it rows. */
    data: null as unknown,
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
      return { data: endpoint.startsWith("/api/explorations") ? page.data : null, refresh: vi.fn() };
    },
    useDoc: () => ({ doc: null, selectedDocId: null, setSelectedDocId: vi.fn() }),
  };
});
vi.mock("@/lib/session-pages-client", () => ({
  useOlderSessions: () => ({ merge: <T,>(s: T[]) => s, more: vi.fn() }),
}));
vi.mock("./SessionPane", () => ({ useSessionUrlState: () => [null] }));
const reader = vi.hoisted(() => ({ you: null as { id: string; name: string; signOut: string } | null }));
vi.mock("./you-context", () => ({ useYou: () => reader.you }));
vi.mock("./PageHeader", () => ({ default: ({ meta }: { meta?: React.ReactNode }) => <p>{meta}</p> }));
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

// AFK-13950: the header counts what waits on the reader, the person a stored question names in its owner's place.
describe("Explorations' count of what needs you", () => {
  const sam = { id: "p-sam", name: "Sam Okafor" };
  const bo = { id: "p-bo", name: "Bo Lind" };
  const row = (askee: { id: string; name: string } | null) => ({
    id: "s1", altitude: "product", attachId: "p1", ref: "FIX-152", title: "A loyalty stamp card", status: "idle", rest: null, cliSessionId: null, mode: null, job: "explore",
    createdAt: "2026-12-11T18:00:00.000Z", owner: sam, askee, asks: 1, where: { id: "p1", name: "Fixture", altitude: "product" }, prompt: null,
    lastActivityAt: "2026-12-11T18:00:00.000Z", epics: [], filed: [], created: [], place: "open", lastRest: null, here: [], wake: null, wokenBy: null,
  });
  const drawn = (askee: { id: string; name: string } | null, you: { id: string; name: string }) => {
    page.data = { sessions: [row(askee)], places: [], counts: { p1: { open: 1, delivering: 0, done: 0 } }, more: { delivering: null, done: null } };
    reader.you = { ...you, signOut: "/sign-out" };
    render(<ExplorationsView scope={scope} />);
  };
  afterEach(() => {
    cleanup();
    page.data = null;
    reader.you = null;
  });

  it("counts a session whose question names the reader, and not one naming someone else", () => {
    drawn(bo, bo);
    expect(screen.getByText(/1 needs you/)).toBeTruthy();
    cleanup();
    drawn(bo, sam);
    expect(screen.queryByText(/needs you/)).toBeNull();
  });

  it("counts it for its owner where its questions name nobody", () => {
    drawn(null, sam);
    expect(screen.getByText(/1 needs you/)).toBeTruthy();
  });
});
