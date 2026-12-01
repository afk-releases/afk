// @vitest-environment jsdom
//
// AFK-1952. What to place next's Inbox pane: the run-out, the list in order
// with each row Ready or waiting on its proposal, which links to that
// proposal's item, and since AFK-12526 the milestone each row names, the
// milestones it adds or changes with their journeys, and the roadmap's list
// of milestones. Place in this order and Redirect sit along the foot, with
// the line saying what the press does. It is held to axe at a desk and on a
// phone; one redirected and waiting on its redraw offers no press, and a
// past one that carried a drawing of the roadmap opens it.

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
    milestones: MILESTONES,
    applied: null,
    designId: null,
    designVersion: null,
    redirects: [],
    placed: [],
    waiting: [],
    creatorSessionId: null,
    createdAt: at,
    updatedAt: at,
    settledAt: null,
    settledBy: null,
    settledNote: null,
    ...over,
  };
}

const MILESTONES: PlaceNext["milestones"] = [
  {
    todoId: null,
    ref: null,
    title: "Venues sell passes",
    delivers: "Second, after Sign-in. A venue sets its prices and sells a pass alone.",
    doneWhen: ["A venue sells a pass with nobody's help."],
    journeys: [
      { title: "A venue owner sets prices", roles: ["Venue owner"], why: "A pass is how most venues sell." },
      { title: "A guest buys a pass", roles: ["Guest"], why: "It fills a class." },
    ],
    roadmapPosition: 2,
  },
  {
    todoId: "m-3",
    ref: "FIX-3",
    title: "Payments at the door",
    delivers: "Passes move out, so this is card payments at the desk alone.",
    doneWhen: ["A walk-in pays by card."],
    journeys: [{ ref: "FIX-9", title: "A walk-in pays at the desk", roles: ["Front desk", "Walk-in"], why: "No second till.", changed: true }],
    roadmapPosition: 3,
  },
];

const ROWS = [
  { position: 1, epicId: "e1", proposalId: null, milestone: "Sign-in", milestoneId: "m-1", line: "A visitor signs in with a magic link.", epic: { ref: "FIX-7", title: "Signing in" }, proposal: null, plan: { ref: "FIX-1", title: "Sign-in" }, status: "ready" },
  { position: 2, epicId: null, proposalId: "prop-1", milestone: "Venues sell passes", milestoneId: null, addsMilestone: true, line: "Where a venue sees what it pays.", epic: null, proposal: { id: "prop-1", title: "Account", state: "open" }, plan: null, status: "waits" },
];

const none = { done: 0, proof: 0, proofRunning: 0, running: 0, ready: 0, waiting: 0 };
const ROADMAP = [
  { ref: "FIX-1", title: "Sign-in", stands: { kind: "placed" }, status: { ...none, ready: 2 }, journeys: [] },
  { ref: "FIX-3", title: "Payments at the door", stands: { kind: "waiting" }, status: null, journeys: ["being_built"] },
];

function show(p: PlaceNext) {
  state.detail = { placeNext: p, rows: ROWS, roadmap: ROADMAP, held: { milestones: [], journeys: [] } };
  const item = { key: `place_next:${p.id}`, kind: "place_next", product: { id: p.productId, name: "fixture-shop" }, placeNext: { id: p.id } } as unknown as InboxItem;
  return render(<PlaceNextPane item={item} readOnly={false} onActed={() => {}} />);
}

describe("What to place next's pane", () => {
  it("is accessible at a desk, shows the list, the milestones it adds or changes and the roadmap, and Place in this order sends the person's press", async () => {
    show(placeNext());
    expect(screen.getByText("Signing in")).toBeTruthy();
    expect(screen.getByText("Ready")).toBeTruthy();
    const waits = screen.getByRole("link", { name: "Proposal ready for you" });
    expect(waits.getAttribute("href")).toBe(`?item=${encodeURIComponent("proposal:prop-1")}`);
    // Each row's milestone: Plan's Flag, its ref chip and title, or New and the title of one it adds (AFK-12526).
    const rows = within(screen.getByRole("region", { name: "Next, in this order" })).getAllByRole("listitem");
    expect(rows.map((r) => [within(r).getAllByRole("img", { name: "Milestone" }).length, r.textContent?.includes("FIX-1Sign-in"), r.textContent?.includes("NewVenues sell passes")])).toEqual([
      [1, true, false],
      [1, false, true],
    ]);
    expect(document.body.textContent).not.toMatch(/Milestone:/);
    const changes = screen.getByRole("region", { name: "Milestones this adds or changes" });
    expect({
      hint: !!within(changes).queryByText("Added or changed when you place"),
      added: within(changes).getAllByText("New milestone").length,
      changed: within(changes).getAllByText("Changed").length,
      journeys: within(changes).getAllByRole("heading", { name: "Journeys it brings" }).length,
    }).toEqual({ hint: true, added: 1, changed: 2, journeys: 2 });
    const roadmap = screen.getByRole("region", { name: "The roadmap" });
    expect(within(roadmap).getByRole("list", { name: "Milestones, in the roadmap's order" })).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/the Roadmap|drawing/);
    expect(
      screen.getByText(
        "FIX-7 is placed now, in Sign-in. Venues sell passes is added with its 2 journeys and waits for work until you accept the proposal. Payments at the door changes, and FIX-9 is rewritten.",
      ),
    ).toBeTruthy();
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

  it("on a phone shows the run-out, the list, the milestones it adds or changes and the roadmap, Open the Plan, and is accessible", async () => {
    state.compact = true;
    show(placeNext());
    expect(screen.getByRole("link", { name: /Open the Plan/ }).getAttribute("href")).toBe("/p/fixture-shop/plan");
    expect(screen.getByText(/Placed work runs out around/)).toBeTruthy();
    const order = ["Next, in this order", "Milestones this adds or changes", "The roadmap"].map((name) => screen.getByRole("region", { name }));
    expect(order.every((r, i) => i === 0 || !!(order[i - 1].compareDocumentPosition(r) & Node.DOCUMENT_POSITION_FOLLOWING))).toBe(true);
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
    expect(screen.getByText(/The product manager is rewriting the roadmap/)).toBeTruthy();
  });

  it("opens a past item's drawing of the roadmap from its header, and an open one's never (AFK-12526)", () => {
    show(placeNext({ state: "placed", settledAt: at, designId: "design-1", designVersion: 3 }));
    const drawn = screen.getByRole("link", { name: /Open the roadmap as drawn/ });
    expect(drawn.getAttribute("href")).toBe("/designs/design-1?v=3");
    expectNewTab(drawn);
    expect(screen.queryByText("Added or changed when you place")).toBeNull();
    cleanup();
    show(placeNext({ designId: "design-1", designVersion: 3 }));
    expect(screen.queryByRole("link", { name: /Open the roadmap as drawn/ })).toBeNull();
  });

  it("at a desk, Open the Plan goes to the product's Plan (AFK-3592)", () => {
    show(placeNext());
    expect(screen.getByRole("link", { name: /Open the Plan/ }).getAttribute("href")).toBe("/p/fixture-shop/plan");
    expectHere(screen.getByRole("link", { name: /Open the Plan/ }));
  });
});
