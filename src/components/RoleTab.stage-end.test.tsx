// @vitest-environment jsdom
//
// AFK-8506: the stage's End on a product manager's tab acts on nothing the
// transcript hasn't said. Until the stream's first frame, and while a failed
// first open stands, the session's status is only the hook's default, so End
// asks first, as for one mid-turn, and sends nothing until the ask is
// answered; a frame saying the session has ended closes the ask.

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Product } from "@/lib/domain/products";
import type { SessionStatus } from "@/lib/domain/sessions";

const stream = vi.hoisted(() => {
  let view = { status: "starting" as SessionStatus, loading: true, heard: false, failure: null as string | null };
  const listeners = new Set<() => void>();
  return {
    get: () => view,
    set: (next: Partial<typeof view>) => {
      view = { ...view, ...next };
      for (const l of listeners) l();
    },
    reset: () => {
      view = { status: "starting", loading: true, heard: false, failure: null };
    },
    subscribe: (l: () => void) => {
      listeners.add(l);
      return () => void listeners.delete(l);
    },
  };
});
// `refuse`: End is refused as unreachable; `read`: the deck's read End starts after it is held (AFK-11246).
const sent = vi.hoisted(() => ({ ends: [] as string[], refuse: false, read: null as Promise<void> | null }));

vi.mock("@/lib/client-data", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/client-data")>()),
  // s1 presents the open kick-off, so it opens beside the stage (AFK-12512).
  useDetail: () => ({ data: { current: { heldAt: null, currentSlideId: "x", presentingSessionId: "s1", slides: [] } }, failure: null, missing: false, refresh: async () => sent.read ?? undefined, setData: () => {} }),
}));
vi.mock("./useWrite", () => ({
  useWrite: (_method: string, url: string) => async () => {
    sent.ends.push(url);
    return sent.refuse ? { ok: false, status: 0, data: {}, line: "afk couldn't be reached." } : { ok: true, status: 200, data: {} };
  },
  useWriter: () => () => null,
}));
vi.mock("@/lib/session-client", async () => {
  const { useSyncExternalStore } = await import("react");
  return { useLiveSession: () => useSyncExternalStore(stream.subscribe, stream.get) };
});
vi.mock("@/lib/session-pages-client", () => ({
  useOlderSessions: () => ({ merge: <T,>(s: T[]) => s, more: null }),
}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: () => {} }),
  usePathname: () => "/p/fixture/product-manager",
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock("./Explorations", () => ({
  SessionWithDetails: () => null,
  StageSession: ({ header }: { header: (toggle: React.ReactNode) => React.ReactNode }) => <div>{header(null)}</div>,
  explorationWord: () => "working",
}));
vi.mock("./Screens", () => ({
  useSessionScreens: () => ({ screens: [], folded: true, toggle: () => {} }),
  ScreensButton: () => null,
  ScreenStrip: () => null,
}));

const { default: RoleTab } = await import("./RoleTab");

const product = { id: "p1", name: "Fixture", slug: "fixture", ask: "", rolesOn: ["product_manager"] } as unknown as Product;

function stage() {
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
}

afterEach(() => {
  cleanup();
  stream.reset();
  sent.ends.length = 0;
  sent.refuse = false;
  sent.read = null;
  vi.restoreAllMocks();
});

describe("the stage's End before the transcript answers", () => {
  it("asks first with no frame yet, and sends nothing until the ask is answered", async () => {
    stage();
    fireEvent.click(screen.getByRole("button", { name: "End" }));
    screen.getByRole("dialog", { name: "End this kick-off?" });
    // No lede: the status it would name isn't known yet.
    expect(screen.queryByText(/mid-turn/)).toBeNull();
    expect(sent.ends).toEqual([]);
    await act(async () => void fireEvent.click(screen.getByRole("button", { name: "End kick-off" })));
    expect(sent.ends).toEqual(["/api/sessions/s1/end"]);
  });

  it("asks first on a page opened hidden, where loading ends with no frame (AFK-9115)", () => {
    stream.set({ loading: false });
    stage();
    fireEvent.click(screen.getByRole("button", { name: "End" }));
    screen.getByRole("dialog", { name: "End this kick-off?" });
    expect(sent.ends).toEqual([]);
  });

  it("asks first while a failed first open stands", () => {
    stream.set({ loading: false, failure: "afk couldn't be reached." });
    stage();
    fireEvent.click(screen.getByRole("button", { name: "End" }));
    screen.getByRole("dialog", { name: "End this kick-off?" });
    expect(sent.ends).toEqual([]);
  });

  it("closes the ask once a frame says the session has ended, and End no longer applies", () => {
    stage();
    fireEvent.click(screen.getByRole("button", { name: "End" }));
    screen.getByRole("dialog", { name: "End this kick-off?" });
    act(() => stream.set({ loading: false, heard: true, status: "ended" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    const end = screen.getByRole("button", { name: "End" });
    expect(end.hasAttribute("disabled")).toBe(true);
    expect(end.getAttribute("title")).toBe("This session has ended");
    expect(sent.ends).toEqual([]);
  });

  it("ends an idle session on the press once the stream has said so", async () => {
    stream.set({ loading: false, heard: true, status: "idle" });
    stage();
    await act(async () => void fireEvent.click(screen.getByRole("button", { name: "End" })));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(sent.ends).toEqual(["/api/sessions/s1/end"]);
  });
});

// AFK-11246. End's refusal reads beside it in the stage's header, as
// `role="alert"`, never the browser's alert(); Ending… holds until the
// deck's read End starts after it lands.
describe("the stage's End, refused or read back (AFK-11246)", () => {
  it("says End's refusal beside it", async () => {
    const browserAlert = vi.spyOn(window, "alert").mockImplementation(() => {});
    sent.refuse = true;
    stream.set({ loading: false, heard: true, status: "idle" });
    stage();
    fireEvent.click(screen.getByRole("button", { name: "End" }));
    const line = await screen.findByRole("alert");
    expect(line.textContent).toBe("Could not end the kick-off: afk couldn't be reached.");
    expect(line.nextElementSibling?.textContent).toBe("End");
    expect(browserAlert).not.toHaveBeenCalled();
  });

  it("holds Ending… until the deck's read after End lands", async () => {
    let land = () => {};
    sent.read = new Promise((resolve) => (land = resolve));
    stream.set({ loading: false, heard: true, status: "idle" });
    stage();
    await act(async () => void fireEvent.click(screen.getByRole("button", { name: "End" })));
    expect(sent.ends).toEqual(["/api/sessions/s1/end"]);
    expect(screen.getByRole("button", { name: "Ending…" })).toBeTruthy();
    await act(async () => land());
    expect(await screen.findByRole("button", { name: "End" })).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });
});
