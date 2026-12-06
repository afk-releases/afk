// @vitest-environment jsdom
//
// AFK-11930. A board full screen over the design page, at the board's own
// address: Full screen pushes it, Previous and Next replace it, and back, Esc
// and Close leave it for the page at that board, focus on its Full screen.
// Opened cold, the address draws the page with the board full screen, and
// Close goes up to the page with a push marked going up.

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { DesignPageData } from "@/lib/design-page";
import { backFrom } from "@/lib/back";
import DesignView, { boardOfPath } from "./DesignView";
import { stubViewport } from "./test-viewport";
import { expectAccessible } from "./test-a11y";
import { usePathnameOfLocation, watchHistory } from "./test-location";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }), usePathname: () => usePathnameOfLocation() }));
vi.mock("./PageHeader", () => ({ default: ({ title }: { title: string }) => <h1>{title}</h1> }));

const data: DesignPageData = {
  id: "plan-7",
  title: "Checkout",
  version: 3,
  latest: 3,
  versions: [{ version: 3, note: "Totals", createdAt: "2026-11-02T00:00:00.000Z" }],
  note: "Totals",
  manifest: {
    title: "Checkout",
    boards: [
      { file: "cart.html", title: "Cart", frame: "desk", w: 1440, h: 900 },
      { file: "phone/pay.html", title: "Pay", frame: "phone", w: 390, h: 844 },
      { file: "paper/receipt & copy.html", title: "Receipt", frame: "page", w: 794, h: 1123 },
    ],
    notes: [{ board: "cart.html", text: "The cart's rows **stack** below lg." }],
  },
  base: "https://designs.example/d/TOKEN/",
  parent: { href: "/todos/FIX-3", label: "FIX-3" },
  owner: { label: "Draw checkout", ref: "FIX-3", href: "/todos/FIX-3" },
  drawnBy: null,
  scope: null,
  pdf: null,
};

let unwatch: () => void;
beforeEach(() => {
  stubViewport();
  // A fresh entry at the end of the tab's history, so a push in any case grows it whatever the cases before it left.
  window.history.pushState(null, "", "/designs/plan-7?v=3");
  unwatch = watchHistory();
});
afterEach(() => {
  unwatch();
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const dialog = () => screen.queryByRole("dialog");
const title = () => dialog()!.querySelector("h2")!.textContent;
const opener = (name: string) => screen.getByRole("button", { name: `Full screen: ${name}` });
const at = () => window.location.pathname + window.location.search + window.location.hash;
/** Long enough for jsdom's history traversal, its popstate, and Base UI's focus after the dialog goes. */
const settle = () => act(async () => void (await new Promise((r) => setTimeout(r, 50))));

describe("a board full screen", () => {
  it("opens over the page with its bar, walk and notes, pushing the board's own address", async () => {
    render(<DesignView data={data} />);
    const length = window.history.length;
    fireEvent.click(opener("Cart"));
    expect(at()).toBe("/designs/plan-7/boards/cart.html?v=3");
    expect(window.history.length).toBe(length + 1);
    expect(title()).toBe("Cart");
    expect(dialog()!.textContent).toContain("Checkout · version 3 · 1440 × 900");
    expect(dialog()!.textContent).toContain("1 of 3");
    expect(screen.getByRole("button", { name: "Previous board" }).hasAttribute("disabled")).toBe(true);
    expect(dialog()!.querySelector("strong")!.textContent).toBe("stack");
    await expectAccessible(document.body, "BoardFullScreen");
  });

  it("makes the page beneath inert while it is open, and gives it back on leaving", async () => {
    const { container } = render(<DesignView data={data} />);
    const page = container as HTMLElement;
    fireEvent.click(opener("Cart"));
    await settle();
    const popup = dialog()!;
    const beside = [...document.body.children].filter((c) => !c.contains(popup)) as HTMLElement[];
    expect(beside).toContain(page);
    expect(beside.every((c) => c.inert)).toBe(true);
    expect([...document.body.children].some((c) => c.contains(popup) && (c as HTMLElement).inert)).toBe(false);
    fireEvent.click(screen.getAllByRole("button", { name: "Close" })[0]);
    await settle();
    expect(page.inert).toBe(false);
  });

  it("lets a keyboard scroll notes taller than their cap, as a region named for them", async () => {
    // jsdom lays nothing out: every box here reads as holding three times its height.
    const tall = vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockReturnValue(900);
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(300);
    render(<DesignView data={data} />);
    fireEvent.click(opener("Cart"));
    const notes = screen.getByRole("region", { name: "Notes on Cart" });
    expect(notes.tabIndex).toBe(0);
    expect(notes.id).toBe(screen.getByRole("button", { name: "Hide notes" }).getAttribute("aria-controls"));
    await expectAccessible(dialog()!, "BoardFullScreen notes that scroll");
    tall.mockRestore();
  });

  it("walks with Next and Previous, replacing the address in place", () => {
    render(<DesignView data={data} />);
    fireEvent.click(opener("Cart"));
    const length = window.history.length;
    fireEvent.click(screen.getByRole("button", { name: "Next board" }));
    expect(at()).toBe("/designs/plan-7/boards/phone/pay.html?v=3");
    expect(title()).toBe("Pay");
    expect(dialog()!.textContent).toContain("2 of 3");
    // A board with no notes draws no notes, nor Hide notes.
    expect(screen.queryByRole("button", { name: "Hide notes" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    expect(title()).toBe("Receipt");
    expect(screen.getByRole("button", { name: "Next board" }).hasAttribute("disabled")).toBe(true);
    expect(screen.getByRole("button", { name: "Next" }).hasAttribute("disabled")).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Previous" }));
    expect(at()).toBe("/designs/plan-7/boards/phone/pay.html?v=3");
    expect(window.history.length).toBe(length);
  });

  /* AFK-13313: the tab names the board, then its design, on a cold load and from board to board. */
  it("names the tab by the open board then its design, cold and walking, and lets it go on leaving", async () => {
    window.history.replaceState(null, "", "/designs/plan-7/boards/phone/pay.html?v=3");
    render(<DesignView data={data} />);
    expect(document.title).toBe("Pay · Checkout");
    fireEvent.click(screen.getByRole("button", { name: "Next board" }));
    expect(document.title).toBe("Receipt · Checkout");
    fireEvent.click(screen.getByRole("button", { name: "Previous board" }));
    expect(document.title).toBe("Pay · Checkout");
    fireEvent.click(screen.getAllByRole("button", { name: "Close" })[0]);
    await settle();
    expect(document.title).not.toContain("Checkout");
  });

  it("hides and shows the notes, and keeps them hidden from board to board", () => {
    render(<DesignView data={data} />);
    fireEvent.click(opener("Cart"));
    const hide = screen.getByRole("button", { name: "Hide notes" });
    const notes = () => document.getElementById(hide.getAttribute("aria-controls")!)!;
    expect(hide.getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(hide);
    expect(notes().hidden).toBe(true);
    expect(screen.getByRole("button", { name: "Show notes" }).getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(screen.getByRole("button", { name: "Next board" }));
    fireEvent.click(screen.getByRole("button", { name: "Previous board" }));
    expect(notes().hidden).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Show notes" }));
    expect(notes().hidden).toBe(false);
  });

  it("steps back on Esc where Full screen pushed, and focuses the open board's Full screen after Next", async () => {
    render(<DesignView data={data} />);
    fireEvent.click(opener("Cart"));
    fireEvent.click(screen.getByRole("button", { name: "Next board" }));
    const length = window.history.length;
    fireEvent.keyDown(screen.getByRole("button", { name: "Next board" }), { key: "Escape" });
    await settle();
    expect(at()).toBe("/designs/plan-7?v=3");
    expect(window.history.length).toBe(length);
    expect(dialog()).toBeNull();
    expect(document.activeElement).toBe(opener("Pay"));
  });

  it("puts the page at the board it leaves, and shows the notes again the next time it opens", async () => {
    // jsdom has no scrollIntoView: this one records which element was brought into view.
    const scrolled: string[] = [];
    Element.prototype.scrollIntoView = function (this: Element) {
      scrolled.push(this.id);
    };
    onTestFinished(() => void delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView);
    render(<DesignView data={data} />);
    fireEvent.click(opener("Cart"));
    fireEvent.click(screen.getByRole("button", { name: "Hide notes" }));
    fireEvent.click(screen.getByRole("button", { name: "Next board" }));
    fireEvent.keyDown(screen.getByRole("button", { name: "Next board" }), { key: "Escape" });
    await settle();
    expect(scrolled).toEqual(["phone/pay.html"]);
    fireEvent.click(opener("Cart"));
    expect(screen.getByRole("button", { name: "Hide notes" }).getAttribute("aria-expanded")).toBe("true");
  });

  it("leaves on the browser's back and on Close alike", async () => {
    render(<DesignView data={data} />);
    fireEvent.click(opener("Cart"));
    await act(async () => window.history.back());
    await settle();
    expect(at()).toBe("/designs/plan-7?v=3");
    expect(dialog()).toBeNull();

    fireEvent.click(opener("Receipt"));
    fireEvent.click(screen.getAllByRole("button", { name: "Close" })[0]);
    await settle();
    expect(at()).toBe("/designs/plan-7?v=3");
    expect(dialog()).toBeNull();
    expect(document.activeElement).toBe(opener("Receipt"));
  });

  it("opens cold at a board's address, and Close goes up to the page at that board with a push marked going up", async () => {
    window.history.replaceState(null, "", "/designs/plan-7/boards/phone/pay.html?v=3");
    render(<DesignView data={data} />);
    expect(title()).toBe("Pay");
    const length = window.history.length;
    fireEvent.click(screen.getAllByRole("button", { name: "Close" })[0]);
    expect(at()).toBe("/designs/plan-7?v=3#phone/pay.html");
    expect(window.history.length).toBe(length + 1);
    // Going up records no way back down to the board.
    expect(backFrom((window.history.state as { __afkBack: string }).__afkBack)).toBeNull();
    await settle();
    expect(dialog()).toBeNull();
    expect(document.activeElement).toBe(opener("Pay"));
  });

  it("leaves a cold open by Esc the same way, its board encoded in the fragment as the Boards list links it", async () => {
    window.history.replaceState(null, "", "/designs/plan-7/boards/paper/receipt%20%26%20copy.html?v=3");
    render(<DesignView data={data} />);
    fireEvent.keyDown(screen.getAllByRole("button", { name: "Close" })[0], { key: "Escape" });
    await settle();
    expect(at()).toBe("/designs/plan-7?v=3#paper/receipt%20%26%20copy.html");
    expect(dialog()).toBeNull();
  });

  it("reads the open board from the address, its segments decoded, and nothing from another design's", () => {
    expect(boardOfPath("/designs/plan-7/boards/cart.html", "plan-7")).toBe("cart.html");
    expect(boardOfPath("/designs/plan-7/boards/phone/a%20b.html", "plan-7")).toBe("phone/a b.html");
    expect(boardOfPath("/designs/d%201/boards/x.html", "d 1")).toBe("x.html");
    expect(boardOfPath("/designs/other/boards/cart.html", "plan-7")).toBeNull();
    expect(boardOfPath("/designs/plan-7", "plan-7")).toBeNull();
    expect(boardOfPath("/designs/plan-7/boards/%E0", "plan-7")).toBeNull();
    expect(boardOfPath(null, "plan-7")).toBeNull();
  });
});
