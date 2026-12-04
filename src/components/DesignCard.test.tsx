// @vitest-environment jsdom
//
// AFK-2052, Q8. What a `design:` link draws reads as accessible to axe: the
// card with its still, one whose board has no still yet, a design not
// found, and a pinned design on a question card.

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DesignCard } from "@/lib/design-ref";
import DesignCardLink, { DesignInlineLink, PinnedDesign } from "./DesignCard";
import { expectAccessible } from "./test-a11y";
import { expectNewTab } from "./test-link-marks";
import { aMinuteOn, expectFailureLine, FAILURES } from "./test-failures";

/** The design ids whose read fails, and how, where a test says (AFK-8509). */
const failing = new Map<string, () => Promise<Response>>();

const WITH_STILL = "11111111-1111-4111-8111-111111111111";
const NO_STILL = "22222222-2222-4222-8222-222222222222";
const GONE = "33333333-3333-4333-8333-333333333333";
const PINNED = "44444444-4444-4444-8444-444444444444";

const card = (id: string, over: Partial<DesignCard> = {}): DesignCard => ({
  id,
  title: "Fixture checkout",
  version: 2,
  latest: 3,
  pinned: true,
  board: { file: "basket.html", title: "Basket", w: 390, h: 844 },
  boards: 4,
  still: `/api/designs/${id}/still.png`,
  href: `/designs/${id}?v=2`,
  updatedAt: "2026-10-20T08:00:00.000Z",
  ...over,
});

beforeEach(() => {
  // No network: each design's metadata is answered here, and one is a 404.
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      const id = /\/api\/designs\/([^?]+)/.exec(url)?.[1];
      const fail = id ? failing.get(id) : undefined;
      if (fail) return fail();
      if (id === GONE) return new Response("", { status: 404 });
      const body = id === NO_STILL ? card(id, { still: null, pinned: false, version: 3 }) : card(id!);
      return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
    }),
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  failing.clear();
});

describe("a design link's card", () => {
  it("reads as accessible to axe: names, roles and labels (Q8)", async () => {
    render(
      <div>
        <DesignCardLink link={{ id: WITH_STILL, version: 2, board: "basket.html" }} />
        <DesignCardLink link={{ id: NO_STILL }} />
        <DesignCardLink link={{ id: GONE }} label="The old basket" />
        <PinnedDesign link={{ id: PINNED, version: 2 }} open="Open design" />
      </div>,
    );
    await screen.findByText(/design not found/);
    await screen.findByText("No still yet");
    await screen.findByText("Open design");
    await screen.findAllByAltText("Basket");
    await expectAccessible(document.body, "DesignCard");
  });

  // AFK-3735: a slide's Open the design ends in ↗; a question card's stays as AGENTS.md leaves it.
  it("ends a pinned design's link in ↗ only where it asks to", async () => {
    render(
      <div>
        <PinnedDesign link={{ id: PINNED, version: 2 }} open="Open the design" newTabMark />
        <PinnedDesign link={{ id: PINNED, version: 2 }} open="Open design" />
      </div>,
    );
    expectNewTab((await screen.findByText("Open the design")).closest("a")!);
    const card = (await screen.findByText("Open design")).closest("a")!;
    expect(card.getAttribute("target")).toBe("_blank");
    expect(card.querySelector("svg.lucide-external-link")).toBeNull();
  });
});

// AFK-11927: a link naming a board opens the design page at that board's
// section, from the first render, before the design's metadata lands.
describe("a design link that names a board", () => {
  it("opens the page at the board inline, before the card lands", () => {
    render(<DesignInlineLink link={{ id: WITH_STILL, version: 2, board: "screens/the basket.html" }} label="the basket" />);
    expect(screen.getByRole("link", { name: "the basket" }).getAttribute("href")).toBe(`/designs/${WITH_STILL}?v=2#screens/the%20basket.html`);
  });

  it("opens the page at the top where the link names no board", () => {
    render(<DesignInlineLink link={{ id: WITH_STILL, version: 2 }} label="the design" />);
    expect(screen.getByRole("link", { name: "the design" }).getAttribute("href")).toBe(`/designs/${WITH_STILL}?v=2`);
  });

  it("opens a pinned design whose read fails at its board", async () => {
    const id = "77777777-7777-4777-8777-777777777777";
    failing.set(id, FAILURES[0].reply);
    render(<PinnedDesign link={{ id, version: 2, board: "basket.html" }} open="Open design" />);
    await screen.findByText(/This design couldn't be read/);
    expect(screen.getByRole("link", { name: "Open design" }).getAttribute("href")).toBe(`/designs/${id}?v=2#basket.html`);
  });
});

describe("a design whose read fails (AFK-8509)", () => {
  const ids = ["55555555-5555-4555-8555-55555555555", "66666666-6666-4666-8666-66666666666"];

  it.each(FAILURES.map((f, i) => ({ ...f, id: `${ids[0]}${i}` })))("fed $name, a card says why, and draws the design once a read answers", async ({ reply, words, id }) => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    failing.set(id, reply);
    render(<DesignCardLink link={{ id }} />);
    const line = await screen.findByText(`This design couldn't be read. ${words}`);
    expectFailureLine(line);
    expect(line.closest("[data-asset]")).not.toBeNull();
    failing.clear();
    await aMinuteOn();
    expect(await screen.findByText("Fixture checkout")).toBeTruthy();
    expect(screen.queryByRole("status")).toBeNull();
  });

  it.each(FAILURES.map((f, i) => ({ ...f, id: `${ids[1]}${i}` })))("fed $name, a pinned design says why beside its open link, at the pinned version", async ({ reply, words, id }) => {
    failing.set(id, reply);
    render(<PinnedDesign link={{ id, version: 2 }} open="Open design" />);
    expectFailureLine(await screen.findByText(`This design couldn't be read. ${words}`));
    expect(screen.getByRole("link", { name: "Open design" }).getAttribute("href")).toBe(`/designs/${id}?v=2`);
    expect(screen.queryByText("The design this was about is gone.")).toBeNull();
  });
});
