// @vitest-environment jsdom
//
// AFK-1866. A todo's still in the Inbox: its Still line, the screenshot, Open
// the todo, and Accept or Redirect along the foot. It reads as accessible to axe (Q8).

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { StillPanePayload } from "@/lib/domain/journeys";
import { expectAccessible } from "./test-a11y";
import { expectHere } from "./test-link-marks";

const page: StillPanePayload = {
  id: "s1",
  productName: "fixture",
  todoRef: "FIX-31",
  todoTitle: "The order form reads whole while empty",
  line: "the order form, empty, at a desk",
  sha: "1234567890abcdef",
  takenAt: "2026-10-29T13:05:00.000Z",
  image: "/api/products/p1/stills/s1/image",
  answered: null,
  redirectTo: "product_manager",
};

let shown: StillPanePayload = page;
let compact = false;
const sent: { url: string; body: unknown }[] = [];
// afk's answer to a press, and the still's read again after it, as a test sets them (AFK-11246).
let reply: object = { ok: true, status: 200, data: {} };
let reread: () => Promise<void> = () => Promise.resolve();

vi.mock("@/lib/client-data", async (actual) => ({
  ...(await actual<typeof import("@/lib/client-data")>()),
  useDetail: () => ({ data: shown, missing: false, refresh: () => reread() }),
  useCompactViewport: () => compact,
}));
vi.mock("next/navigation", () => ({
  usePathname: () => "/inbox",
  useSearchParams: () => new URLSearchParams(),
  useRouter: () => ({ push: () => {}, replace: () => {} }),
}));
vi.mock("./you-context", () => ({ useYou: () => ({ id: "p-avery", name: "Avery Quinn" }) }));
vi.mock("./useWrite", () => ({
  useWrite: (_method: string, url: string) => async (opts: { body?: unknown } = {}) => {
    sent.push({ url, body: opts.body });
    return reply;
  },
}));

afterEach(() => {
  cleanup();
  shown = page;
  compact = false;
  sent.length = 0;
  reply = { ok: true, status: 200, data: {} };
  reread = () => Promise.resolve();
});

const { StillPane } = await import("./StillPane");
const item = { product: { id: "p1", name: "fixture" }, still: { id: "s1", todoRef: "FIX-31", line: page.line } };

describe("a still's pane", () => {
  it("shows the Still line, the screenshot and when it was taken, and opens the todo", async () => {
    render(<StillPane item={item} readOnly={false} onActed={() => {}} />);
    expect(screen.getByText("the order form, empty, at a desk")).toBeTruthy();
    expect(screen.getByRole("img").getAttribute("src")).toBe("/api/products/p1/stills/s1/image");
    expect(screen.getByText((_, el) => el?.tagName === "P" && /^taken .* at 1234567, after FIX-31 landed$/.test(el.textContent ?? ""))).toBeTruthy();
    expect(screen.getByRole("link", { name: /Open FIX-31/ }).getAttribute("href")).toBe("/todos/FIX-31");
    expectHere(screen.getByRole("link", { name: /Open FIX-31/ }));
    expect(screen.getByText((_, el) => el?.tagName === "P" && el.textContent === "Accept records 1234567 as the version you saw.")).toBeTruthy();
    // A commit reads as its short hash, the whole of it in its title.
    for (const el of screen.getAllByText("1234567")) expect(el.getAttribute("title")).toBe("1234567890abcdef");
    await expectAccessible(document.body, "StillPane");
  });

  it("says a still taken before landing was taken before its todo lands (AFK-5870)", () => {
    shown = { ...page, redirectTo: "do" };
    render(<StillPane item={item} readOnly={false} onActed={() => {}} />);
    expect(screen.getByText((_, el) => el?.tagName === "P" && /^taken .* at 1234567, before FIX-31 lands$/.test(el.textContent ?? ""))).toBeTruthy();
  });

  it("opens the screenshot full screen on a click, named by its description (AFK-4966)", async () => {
    render(<StillPane item={item} readOnly={false} onActed={() => {}} />);
    const still = screen.getByRole("button", { name: "The still: the order form, empty, at a desk" });
    expect(still.className).toContain("cursor-zoom-in");
    fireEvent.click(still);
    expect(await screen.findByRole("dialog", { name: "The still: the order form, empty, at a desk" })).toBeTruthy();
    await expectAccessible(document.body, "StillPane viewer open");
  });

  it("accepts the still it shows", async () => {
    let acted = false;
    render(<StillPane item={item} readOnly={false} onActed={() => (acted = true)} />);
    fireEvent.click(screen.getByRole("button", { name: "Accept" }));
    await vi.waitFor(() => expect(acted).toBe(true));
    expect(sent).toEqual([{ url: "/api/products/p1/stills/s1/accept", body: {} }]);
  });

  it("redirects with the words, to the product manager, or starts an exploration where it is off", async () => {
    render(<StillPane item={item} readOnly={false} onActed={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: /Redirect…/ }));
    await screen.findByRole("dialog");
    fireEvent.change(screen.getByRole("textbox", { name: "What should change" }), { target: { value: "The total hides the form" } });
    fireEvent.click(screen.getByRole("button", { name: "Send to the product manager" }));
    await vi.waitFor(() => expect(sent).toEqual([{ url: "/api/products/p1/stills/s1/redirect", body: { words: "The total hides the form" } }]));
    cleanup();
    shown = { ...page, redirectTo: "exploration" };
    render(<StillPane item={item} readOnly={false} onActed={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: /Redirect…/ }));
    await screen.findByRole("dialog");
    expect(screen.getByRole("button", { name: "Start an exploration" })).toBeTruthy();
  });

  it("on a phone, puts Open the todo under the title and Redirect and Accept along the foot at 44pt", () => {
    compact = true;
    render(<StillPane item={item} readOnly={false} onActed={() => {}} />);
    expect(screen.getByRole("link", { name: /Open FIX-31/ }).className).toContain("min-h-11");
    for (const b of [screen.getByRole("button", { name: /Redirect…/ }), screen.getByRole("button", { name: "Accept" })]) expect(b.className).toContain("min-h-11");
  });

  it("offers no press once answered, and says how", () => {
    shown = { ...page, answered: { how: "accepted", at: "2026-10-29T14:00:00.000Z", by: "Avery Quinn", words: null, sentTo: null, session: null } };
    render(<StillPane item={item} readOnly={false} onActed={() => {}} />);
    expect(screen.queryByRole("button", { name: "Accept" })).toBeNull();
    expect(screen.getByText((_, el) => el?.tagName === "P" && /you accepted it/.test(el.textContent ?? "") && el.children.length > 0)).toBeTruthy();
  });

  // AFK-11246: Sending… stands until the still's read after Accept lands, and a failure reads in the pane as role="alert", never the browser's alert().
  describe("Accept until afk answers (AFK-11246)", () => {
    /** The still's read after the press, held until the test lands it. */
    function held() {
      let land: () => void = () => {};
      reread = () => new Promise<void>((r) => (land = r));
      return () => land();
    }

    it("says in the pane, as an alert, that afk couldn't be reached, with Sending… until the read after it lands", async () => {
      const alert = vi.spyOn(window, "alert").mockImplementation(() => {});
      reply = { ok: false, status: 0, data: {}, line: "afk couldn't be reached." };
      const land = held();
      const onActed = vi.fn();
      render(<StillPane item={item} readOnly={false} onActed={onActed} />);
      fireEvent.click(screen.getByRole("button", { name: "Accept" }));
      expect(await screen.findByRole("button", { name: "Sending…" })).toHaveProperty("disabled", true);
      land();
      const line = await screen.findByRole("alert");
      expect(line.textContent).toBe("afk couldn't be reached.");
      expect(line.closest("figure")).toBeNull();
      expect(line.parentElement!.contains(screen.getByRole("img"))).toBe(true);
      expect(screen.getByRole("button", { name: "Accept" })).toHaveProperty("disabled", false);
      expect(onActed).not.toHaveBeenCalled();
      expect(alert).not.toHaveBeenCalled();
      alert.mockRestore();
    });

    it("keeps Sending… until the still's read after an accepted press lands, then hands on", async () => {
      const land = held();
      const onActed = vi.fn();
      render(<StillPane item={item} readOnly={false} onActed={onActed} />);
      fireEvent.click(screen.getByRole("button", { name: "Accept" }));
      await vi.waitFor(() => expect(sent).toHaveLength(1));
      expect(screen.getByRole("button", { name: "Sending…" })).toBeTruthy();
      expect(onActed).not.toHaveBeenCalled();
      land();
      await vi.waitFor(() => expect(onActed).toHaveBeenCalled());
      expect(screen.getByRole("button", { name: "Accept" })).toBeTruthy();
      expect(screen.queryByRole("alert")).toBeNull();
    });
  });
});
