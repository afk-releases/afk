// @vitest-environment jsdom
//
// AFK-1952. What to place next's Inbox pane: the run-out, the list in order
// with each row Ready or waiting on its proposal, which links to that
// proposal's item, and at a desk the Roadmap as drawn. Place in this order
// and Redirect sit along the foot. It is held to axe at a desk and on a
// phone; one redirected and waiting on its redraw offers no press.

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { InboxItem, PlaceNext } from "@/lib/domain/activity";
import { NOTE_MAX, tooLongWords } from "@/lib/typed-bounds";
import { expectAccessible } from "./test-a11y";
import { expectHere, expectNewTab } from "./test-link-marks";

const OK = { ok: true, status: 200, data: {} };
const state = vi.hoisted(() => ({ compact: false, detail: null as unknown, sent: [] as { url: string; body: unknown }[], answer: null as unknown }));

vi.mock("@/lib/client-data", () => ({
  useDetail: () => ({ data: state.detail, missing: false, refresh: async () => {} }),
  useCompactViewport: () => state.compact,
}));
vi.mock("./useWrite", () => ({
  useWrite: (_method: string, url: string) => async (opts: { body?: unknown } = {}) => {
    state.sent.push({ url, body: opts.body });
    return state.answer ?? { ok: true, status: 200, data: {} };
  },
}));
vi.mock("./StatusProvider", () => ({
  useAppStatus: () => ({ nav: { clients: [{ products: [{ id: "prod-1", slug: "fixture-shop" }] }] } }),
}));

const { PlaceNextPane } = await import("./PlaceNextPane");

afterEach(() => {
  cleanup();
  state.sent = [];
  state.compact = false;
  state.answer = OK;
});

const at = "2026-10-28T09:12:00.000Z";

function placeNext(over: Partial<PlaceNext> = {}): PlaceNext {
  return {
    id: "pn-1",
    productId: "prod-1",
    state: "open",
    requestedAt: at,
    runOutAt: "2026-11-02T12:00:00.000Z",
    perDay: 150,
    version: 1,
    preparedAt: at,
    rows: [],
    designId: "design-1",
    designVersion: 3,
    redirects: [],
    placed: [],
    waiting: [],
    createdAt: at,
    updatedAt: at,
    settledAt: null,
    settledBy: null,
    settledNote: null,
    ...over,
  };
}

const ROWS = [
  { position: 1, epicId: "e1", proposalId: null, milestone: "Sign-in", line: "A visitor signs in with a magic link.", epic: { ref: "FIX-7", title: "Signing in" }, proposal: null, status: "ready" },
  { position: 2, epicId: null, proposalId: "prop-1", milestone: "Payments", line: "Where a venue sees what it pays.", epic: null, proposal: { id: "prop-1", title: "Account", state: "open" }, status: "waits" },
];

function show(p: PlaceNext) {
  state.detail = { placeNext: p, rows: ROWS, boards: [{ file: "milestones.html", title: "Milestone by milestone", frame: "desk" }] };
  const item = { key: `place_next:${p.id}`, kind: "place_next", product: { id: p.productId, name: "fixture-shop" }, placeNext: { id: p.id } } as unknown as InboxItem;
  return render(<PlaceNextPane item={item} readOnly={false} onActed={() => {}} />);
}

describe("What to place next's pane", () => {
  it("is accessible at a desk, shows the list and the drawing, and Place in this order sends the person's press", async () => {
    show(placeNext());
    expect(screen.getByText("Signing in")).toBeTruthy();
    expect(screen.getByText("Ready")).toBeTruthy();
    const waits = screen.getByRole("link", { name: "Proposal ready for you" });
    expect(waits.getAttribute("href")).toBe(`?item=${encodeURIComponent("proposal:prop-1")}`);
    expect(screen.getByText("The Roadmap, as drawn")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Open the drawing" }).getAttribute("href")).toBe("/designs/design-1?v=3");
    expectNewTab(screen.getByRole("link", { name: "Open the drawing" }));
    expect(screen.getByText(/FIX-7 is placed now\. The other one goes in when you accept the proposal\./)).toBeTruthy();
    await expectAccessible(document.body, "PlaceNextPane");
    fireEvent.click(screen.getByRole("button", { name: /Place in this order/ }));
    await waitFor(() => expect(state.sent).toEqual([{ url: "/api/products/prod-1/place-next/pn-1/answer", body: { outcome: "placed" } }]));
  });

  it("reads a refused Place in this order in the pane above its foot as an alert, never the browser's (AFK-11246)", async () => {
    state.answer = { ok: false, status: 0, data: {}, line: "afk couldn't be reached." };
    const alerted = vi.spyOn(window, "alert").mockImplementation(() => {});
    const { container } = show(placeNext());
    const press = screen.getByRole("button", { name: /Place in this order/ });
    fireEvent.click(press);
    const line = await screen.findByRole("alert");
    expect({
      words: line.textContent,
      inPane: container.contains(line),
      abovePress: !!(line.compareDocumentPosition(press) & Node.DOCUMENT_POSITION_FOLLOWING),
      alerted: alerted.mock.calls.length,
    }).toEqual({ words: "afk couldn't be reached.", inPane: true, abovePress: true, alerted: 0 });
    alerted.mockRestore();
  });

  it("on a phone shows the run-out and the list, the drawing behind Open the Roadmap, and is accessible", async () => {
    state.compact = true;
    show(placeNext());
    expect(screen.queryByText("The Roadmap, as drawn")).toBeNull();
    expect(screen.getByRole("link", { name: /Open the Roadmap/ }).getAttribute("href")).toBe("/designs/design-1?v=3");
    expectNewTab(screen.getByRole("link", { name: /Open the Roadmap/ }));
    expect(screen.getByText(/Placed work runs out around/)).toBeTruthy();
    // Each press grows from a basis of 0, so its minimum is its words' width, not the Button's 44px (AFK-8488).
    for (const name of ["Redirect…", "Place in this order"]) expect(screen.getByRole("button", { name }).className).toMatch(/\bmin-w-min\b/);
    await expectAccessible(document.body, "PlaceNextPane");
  });

  it("says in the Redirect sheet when the words run past their most, and sends nothing until they don't (AFK-8984)", async () => {
    show(placeNext());
    fireEvent.click(screen.getByRole("button", { name: /Redirect…/ }));
    const sheet = await screen.findByRole("dialog");
    const note = within(sheet).getByRole("textbox", { name: "What should change" });
    fireEvent.change(note, { target: { value: "x".repeat(NOTE_MAX + 1) } });
    expect(within(sheet).getByText(tooLongWords(NOTE_MAX + 1, NOTE_MAX)!)).toBeTruthy();
    const go = within(sheet).getByRole("button", { name: "Send to the product manager" }) as HTMLButtonElement;
    expect(go.disabled).toBe(true);
    await expectAccessible(document.body, "PlaceNextPane");
    fireEvent.change(note, { target: { value: "Put the till first." } });
    expect(within(sheet).queryByText(/Shorten it to send it/)).toBeNull();
    fireEvent.click(go);
    await waitFor(() => expect(state.sent).toEqual([{ url: "/api/products/prod-1/place-next/pn-1/answer", body: { outcome: "redirected", note: "Put the till first." } }]));
  });

  it("offers no press while a redirect is redrawn, and shows the words", () => {
    show(placeNext({ redirects: [{ note: "Put the till first.", at, version: 1, by: null }] }));
    expect(screen.getByText("Put the till first.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Place in this order/ })).toBeNull();
    expect(screen.getByText(/The product manager is rewriting the Roadmap/)).toBeTruthy();
  });

  it("at a desk, Open the Plan goes to the product's Plan (AFK-3592)", () => {
    show(placeNext());
    expect(screen.getByRole("link", { name: /Open the Plan/ }).getAttribute("href")).toBe("/p/fixture-shop/plan");
    expectHere(screen.getByRole("link", { name: /Open the Plan/ }));
  });
});
