// @vitest-environment jsdom
//
// AFK-14902: the hosts that own a session's stream render the transcript on
// each frame and leave the rest. A frame that only moves rows renders neither
// the session header nor Details on Explorations (and each role's tab, through
// `SessionWithDetails`), nor the slides and their header on a product
// manager's stage; Details renders again when a value it shows changes.

import { rendersDuring } from "./test-renders";
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DocWithWriter } from "@/lib/domain/documents";
import type { Product } from "@/lib/domain/products";
import type { LiveSessionView } from "@/lib/session-client";

const stream = vi.hoisted(() => {
  const first = () => ({
    items: [{ kind: "user", id: "u1", text: "Why do basket totals round differently?" }] as unknown[],
    itemsVersion: 1,
    status: "running",
    model: null,
    engine: null,
    startedOn: null,
    models: [],
    usage: { totalTokens: 100, contextWindow: 1000, maxOutputTokens: 10 },
    here: [] as unknown[],
    reader: null,
    loading: false,
    heard: true,
    failure: null,
  });
  let view = first();
  const listeners = new Set<() => void>();
  return {
    get: () => view,
    set: (next: Partial<ReturnType<typeof first>>) => {
      view = { ...view, ...next };
      for (const l of listeners) l();
    },
    reset: () => {
      view = first();
    },
    subscribe: (l: () => void) => {
      listeners.add(l);
      return () => void listeners.delete(l);
    },
  };
});

vi.mock("@/lib/session-client", async () => {
  const { useSyncExternalStore } = await import("react");
  return { useLiveSession: () => useSyncExternalStore(stream.subscribe, stream.get) };
});
vi.mock("@/lib/client-data", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/client-data")>()),
  // The product manager's session presents the open kick-off, so it opens beside the stage (AFK-12512).
  useDetail: (url: string) => ({
    data: url.endsWith("/decks") ? { current: { heldAt: null, currentSlideId: "x", presentingSessionId: "s1", slides: [] } } : null,
    failure: null,
    missing: false,
    refresh: async () => {},
    setData: () => {},
  }),
}));
vi.mock("./useWrite", () => ({ useWrite: () => null, useWriter: () => () => null }));
vi.mock("./you-context", () => ({ useYou: () => ({ id: "person-1", name: "Example Person" }) }));
vi.mock("@/lib/session-pages-client", () => ({ useOlderSessions: () => ({ merge: <T,>(s: T[]) => s, more: null }) }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: () => {}, replace: () => {}, back: () => {} }),
  usePathname: () => "/p/fixture/product-manager",
  useSearchParams: () => new URLSearchParams(),
}));
// One answer, as the real hook's state holds one while no screen changes.
const screens = vi.hoisted(() => ({ screens: [], folded: true, toggle: () => {} }));
vi.mock("./Screens", () => ({
  useSessionScreens: () => screens,
  ScreensButton: () => null,
  ScreenStrip: () => null,
  ScreenHost: () => null,
}));
// The transcript reads the frame; its own renders are SessionPanel's tests'.
vi.mock("./SessionPanel", () => ({
  default: function Transcript({ live }: { live: LiveSessionView }) {
    return <p>{live.items.length} rows</p>;
  },
}));
vi.mock("./Stage", () => ({
  default: function Stage() {
    return <p>Slides</p>;
  },
  summaryLine: () => "",
}));

const { SessionWithDetails } = await import("./Explorations");
const { default: RoleTab } = await import("./RoleTab");

function SessionHeader({ actions }: { actions: React.ReactNode }) {
  return <div>{actions}</div>;
}
const header = (toggle: React.ReactNode) => <SessionHeader actions={toggle} />;

/** A frame that grows the newest row and nothing else, as a streamed delta does. */
function rowsOnly() {
  const items = stream.get().items;
  stream.set({ items: [...items.slice(0, -1), { ...(items.at(-1) as object), text: "grown" }] });
}

afterEach(() => {
  cleanup();
  stream.reset();
});

describe("an exploration's page", () => {
  function opened() {
    render(
      <SessionWithDetails sessionId="s1" row={null} rowRead={{ loaded: true, failure: null }} header={header} onRevived={() => {}} doc={null} onSelectDoc={() => {}} />,
    );
  }

  it("renders the transcript on a frame that only moves rows, and neither its header nor Details", () => {
    opened();
    const renders = rendersDuring(() => act(rowsOnly));
    expect(renders).toContain("Transcript");
    expect(renders).not.toContain("SessionHeader");
    expect(renders).not.toContain("DetailsToggle");
    expect(renders).not.toContain("ExplorationDetailsPane");
  });

  it("renders none of a document of its own, open in the transcript's place, on such a frame", () => {
    const doc = { id: "d1", sessionId: "s1", title: "Plan: basket totals", content: "The plan.", description: "", folder: "", updatedAt: "2026-12-23T00:00:00.000Z", createdAt: "2026-12-23T00:00:00.000Z" } as unknown as DocWithWriter;
    render(<SessionWithDetails sessionId="s1" row={null} rowRead={{ loaded: true, failure: null }} header={header} onRevived={() => {}} doc={doc} onSelectDoc={() => {}} />);
    const renders = rendersDuring(() => act(rowsOnly));
    expect(renders).toContain("Transcript");
    expect(renders).not.toContain("KeptDocument");
  });

  it("renders Details again where a value it shows changes", () => {
    opened();
    const renders = rendersDuring(() => act(() => stream.set({ usage: { totalTokens: 400, contextWindow: 1000, maxOutputTokens: 10 } })));
    expect(renders).toContain("ExplorationDetailsPane");
    expect(renders).not.toContain("SessionHeader");
  });
});

describe("a product manager's stage", () => {
  const product = { id: "p1", name: "Fixture", slug: "fixture", ask: "", rolesOn: ["product_manager"] } as unknown as Product;

  it("renders the transcript on a frame that only moves rows, and neither the slides nor their header", () => {
    render(
      <RoleTab
        product={product}
        role="product_manager"
        sessions={null}
        sessionId="s1"
        onOpenSession={() => {}}
        onSwitchSession={() => {}}
        onChanged={() => {}}
        onSessionsChanged={() => {}}
        doc={null}
        onSelectDoc={() => {}}
      />,
    );
    const renders = rendersDuring(() => act(rowsOnly));
    expect(renders).toContain("Transcript");
    expect(renders).not.toContain("Stage");
    expect(renders).not.toContain("StageTabs");
    expect(renders).not.toContain("StageEnd");
  });
});
