// @vitest-environment jsdom
//
// AFK-1951. A proposal's Inbox pane: it leads with the design, then its
// versions and what changed, then the conversation and the box, with
// Accept, Redirect and Reject along the foot. It is held to axe at a desk
// and on a phone; a redirected version waiting on its redraw offers no
// press, and a wordless Reject the product manager asked about offers the box.
// AFK-2432: one that changes the product's shape carries its Architecture
// change after its boards, and its Accept line says it is accepted with it.
// AFK-2434: the architect's own proposal, a split or a merge, has no design:
// it is from the architect, shows the figures, then its Architecture alone.

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { InboxItem, Proposal, ProposalArchitecture } from "@/lib/domain/activity";
import { NOTE_MAX, tooLongWords } from "@/lib/typed-bounds";
import { expectAccessible } from "./test-a11y";
import { expectNewTab } from "./test-link-marks";

const state = vi.hoisted(() => ({ compact: false, detail: null as unknown, sent: [] as { url: string; body: unknown }[], reply: {} as unknown, refused: null as unknown, reread: null as Promise<void> | null }));

vi.mock("@/lib/client-data", () => ({
  // The pane's own read waits on `state.reread` where a test sets it (AFK-11892).
  useDetail: () => ({ data: state.detail, missing: false, refresh: async () => void (await state.reread) }),
  useCompactViewport: () => state.compact,
}));
vi.mock("./useWrite", () => ({
  useWrite: (_method: string, url: string) => async (opts: { body?: unknown } = {}) => {
    state.sent.push({ url, body: opts.body });
    return state.refused ?? { ok: true, status: 200, data: state.reply };
  },
}));

const { ProposalPane } = await import("./ProposalPane");

afterEach(() => {
  cleanup();
  state.sent = [];
  state.compact = false;
  state.reply = {};
  state.refused = null;
  state.reread = null;
});

const at = "2026-10-25T09:40:00.000Z";

function proposal(over: Partial<Proposal> = {}): Proposal {
  return {
    id: "prop-1",
    productId: "prod-1",
    title: "Account: a venue sees what it pays",
    line: "Where a venue sees its tier, card and invoices.",
    points: ["Its tier and card on one page"],
    designId: "design-1",
    version: 2,
    versions: [
      { version: 1, changed: [], at, answer: "redirected", note: "Show the invoices too.", answeredAt: at, answeredBy: { id: "p1", name: "Sam Okafor" } },
      { version: 2, changed: ["Invoices are listed below the card"], at, answer: null, note: null, answeredAt: null, answeredBy: null },
    ],
    messages: [{ id: "m1", version: 2, from: "agent", body: "Redrawn as version 2.", at, by: null }],
    state: "open",
    placePosition: null,
    epicId: null,
    slideId: null,
    architectureTrustTodoId: null,
    fromJob: "product_manager",
    figures: null,
    createdAt: at,
    updatedAt: at,
    settledAt: null,
    settledBy: null,
    settledNote: null,
    ...over,
  };
}

function show(p: Proposal, architecture: ProposalArchitecture | null = null) {
  state.detail = {
    proposal: p,
    boards: Object.fromEntries(p.versions.map((v) => [String(v.version), [{ file: "page.html", title: "The account page", frame: "desk" }, { file: "phone.html", title: "On a phone", frame: "phone" }]])),
    epic: null,
    architecture,
  };
  const item = { key: `proposal:${p.id}`, kind: "proposal", product: { id: p.productId, name: "fixture-shop" }, proposal: { id: p.id } } as unknown as InboxItem;
  return render(<ProposalPane item={item} readOnly={false} onActed={() => {}} />);
}

describe("a proposal's pane", () => {
  it("is accessible at a desk, and Accept sends the person's answer", async () => {
    show(proposal());
    expect(screen.getByText("Compare with 1")).toBeTruthy();
    expect(screen.getByText("Invoices are listed below the card")).toBeTruthy();
    expect(screen.getByText("Show the invoices too.")).toBeTruthy();
    expectNewTab(screen.getByRole("link", { name: /Open the design/ }));
    await expectAccessible(document.body, "ProposalPane");
    fireEvent.click(screen.getByRole("button", { name: /Accept/ }));
    await waitFor(() => expect(state.sent).toEqual([{ url: "/api/products/prod-1/proposals/prop-1/answer", body: { outcome: "accepted" } }]));
  });

  it("reads a refused Accept in the pane above its foot as an alert, never the browser's (AFK-11246)", async () => {
    state.refused = { ok: false, status: 0, data: {}, line: "afk couldn't be reached." };
    const alerted = vi.spyOn(window, "alert").mockImplementation(() => {});
    const { container } = show(proposal());
    const press = screen.getByRole("button", { name: /Accept/ });
    fireEvent.click(press);
    const line = await screen.findByRole("alert");
    expect({
      words: line.textContent,
      inPane: container.contains(line),
      abovePress: !!(line.compareDocumentPosition(press) & Node.DOCUMENT_POSITION_FOLLOWING),
      destructive: line.classList.contains("text-destructive"),
      status: screen.queryByRole("status"),
      alerted: alerted.mock.calls.length,
    }).toEqual({ words: "afk couldn't be reached.", inPane: true, abovePress: true, destructive: true, status: null, alerted: 0 });
    alerted.mockRestore();
  });

  it("is accessible on a phone, with Reject as a named icon along the foot", async () => {
    state.compact = true;
    show(proposal());
    expect(screen.getByRole("button", { name: "Reject" })).toBeTruthy();
    await expectAccessible(document.body, "ProposalPane");
  });

  it("offers no press while a redirect is being redrawn", () => {
    const p = proposal();
    p.versions[1] = { ...p.versions[1], answer: "redirected", note: "Smaller", answeredAt: at };
    show(p);
    expect(screen.queryByRole("button", { name: /Accept/ })).toBeNull();
    expect(screen.getByText(/The product manager is redrawing it/)).toBeTruthy();
  });

  it("offers the box after a wordless Reject, and sends the why", async () => {
    show(proposal({ state: "rejected", settledAt: at, settledNote: null }));
    expect(screen.queryByRole("button", { name: /Accept/ })).toBeNull();
    fireEvent.change(screen.getByRole("textbox", { name: "Say why you rejected it" }), { target: { value: "Too costly for now." } });
    fireEvent.click(screen.getByRole("button", { name: "Send to the product manager" }));
    await waitFor(() => expect(state.sent).toEqual([{ url: "/api/products/prod-1/proposals/prop-1/messages", body: { body: "Too costly for now." } }]));
  });

  // AFK-11892: the ask stands, locked with its words in the box, until the conversation is read back.
  it("holds the box and its send locked, words kept, until the read after the message lands (AFK-11892)", async () => {
    let land = () => {};
    state.reread = new Promise((resolve) => (land = resolve));
    show(proposal());
    const box = screen.getByRole("textbox", { name: "Ask the product manager about this" }) as HTMLTextAreaElement;
    fireEvent.change(box, { target: { value: "Is the card first?" } });
    const ask = screen.getByRole("button", { name: "Send to the product manager" }) as HTMLButtonElement;
    fireEvent.click(ask);
    await waitFor(() => expect(state.sent).toEqual([{ url: "/api/products/prod-1/proposals/prop-1/messages", body: { body: "Is the card first?" } }]));
    await act(async () => {});
    expect({ box: box.value, boxLocked: box.disabled, askLocked: ask.disabled }).toEqual({ box: "Is the card first?", boxLocked: true, askLocked: true });
    await act(async () => land());
    await waitFor(() => expect(box.value).toBe(""));
    expect(box.disabled).toBe(false);
  });

  it("says at the box and in each sheet when the words run past their most, and sends nothing until they don't (AFK-8984)", async () => {
    const long = "x".repeat(NOTE_MAX + 1);
    const words = tooLongWords(NOTE_MAX + 1, NOTE_MAX)!;
    show(proposal());
    // The box under the conversation.
    const box = screen.getByRole("textbox", { name: "Ask the product manager about this" });
    fireEvent.change(box, { target: { value: long } });
    expect(screen.getByText(words)).toBeTruthy();
    const ask = screen.getByRole("button", { name: "Send to the product manager" }) as HTMLButtonElement;
    expect(ask.disabled).toBe(true);
    await expectAccessible(document.body, "ProposalPane");
    fireEvent.change(box, { target: { value: "Is the card first?" } });
    expect(screen.queryByText(/Shorten it to send it/)).toBeNull();
    fireEvent.click(ask);
    await waitFor(() => expect(state.sent).toEqual([{ url: "/api/products/prod-1/proposals/prop-1/messages", body: { body: "Is the card first?" } }]));
    // Each sheet Redirect… and Reject open, handed its most.
    for (const [press, send, outcome] of [
      [/Redirect…/, "Send to the product manager", "redirected"],
      [/Reject/, "Reject", "rejected"],
    ] as const) {
      state.sent = [];
      fireEvent.click(screen.getByRole("button", { name: press }));
      const sheet = await screen.findByRole("dialog");
      const note = within(sheet).getByRole("textbox", { name: "What should change" });
      fireEvent.change(note, { target: { value: long } });
      expect(within(sheet).getByText(words)).toBeTruthy();
      const go = within(sheet).getByRole("button", { name: send }) as HTMLButtonElement;
      expect(go.disabled).toBe(true);
      fireEvent.change(note, { target: { value: "Smaller" } });
      expect(within(sheet).queryByText(/Shorten it to send it/)).toBeNull();
      fireEvent.click(go);
      await waitFor(() => expect(state.sent).toEqual([{ url: "/api/products/prod-1/proposals/prop-1/answer", body: { outcome, note: "Smaller" } }]));
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    }
  });

  it("shows no Architecture where it changes no shape", () => {
    show(proposal());
    expect(screen.queryByRole("region", { name: "Architecture" })).toBeNull();
    expect(screen.queryByText(/Accept also accepts the architecture change/)).toBeNull();
  });

  it("draws the Architecture change it carries after its boards, and Accept says it accepts both", async () => {
    const before = ["## Context", "```mermaid", "C4Context", '  Person(staff, "Staff", "takes orders")', '  System(shop, "fixture-shop", "the till")', '  Rel(staff, shop, "orders")', "```"].join("\n");
    const after = before.replace('  Rel(staff', '  Person(guest, "Guest", "on their own phone")\n  Rel(guest, shop, "orders and pays")\n  Rel(staff');
    show(proposal({ architectureTrustTodoId: "trust-1" }), { trust: { ref: "FIX-9", title: "Guests order from their phones" }, state: "pending", views: { before, after } });
    const section = screen.getByRole("region", { name: "Architecture" });
    expect(section.textContent).toContain("drawn by fixture-shop architect");
    expect(screen.getByText("Adds Guest.")).toBeTruthy();
    expect(screen.getByText(/Accept also accepts the architecture change\./)).toBeTruthy();
    await expectAccessible(document.body, "ProposalPane");
    state.reply = { waiting: "1 of 2 approved · Sam Okafor" };
    fireEvent.click(screen.getByRole("button", { name: /Accept/ }));
    await waitFor(() => expect(screen.getByText(/Your Accept is counted: 1 of 2 approved/)).toBeTruthy());
  });

  it("reads a counted Accept that waits for more approvals as a muted status, never an alert (AFK-11795)", async () => {
    show(proposal({ architectureTrustTodoId: "trust-1" }), { trust: { ref: "FIX-9", title: "Guests order from their phones" }, state: "pending", views: { before: "## Context", after: "## Context" } });
    state.reply = { waiting: "1 of 2 approved · Sam Okafor" };
    fireEvent.click(screen.getByRole("button", { name: /Accept/ }));
    const note = await screen.findByRole("status");
    expect({
      words: note.textContent,
      muted: note.classList.contains("text-muted-foreground"),
      destructive: note.classList.contains("text-destructive"),
      alert: screen.queryByRole("alert"),
    }).toEqual({
      words: "Your Accept is counted: 1 of 2 approved · Sam Okafor. The architecture change needs more approvals before either goes ahead.",
      muted: true,
      destructive: false,
      alert: null,
    });
    await expectAccessible(document.body, "ProposalPane");
  });

  it("draws the architect's split as from the architect, with its figures and no design, at a desk and on a phone", async () => {
    const before = ["## Containers", "```mermaid", "C4Container", '  Container(web, "Server", "Node", "the app")', "```"].join("\n");
    const after = before.replace('  Container(web', '  Container(agent, "Agent", "Node", "the cell agent")\n  Container(web');
    const split = proposal({
      designId: null,
      fromJob: "architect",
      architectureTrustTodoId: "trust-1",
      versions: [{ version: 1, changed: [], at, answer: null, note: null, answeredAt: null, answeredBy: null }],
      version: 1,
      messages: [],
      figures: {
        kind: "split",
        step: "repo",
        at,
        changes: 120,
        lane: { repo: "app", busyHours: 20, over: 8, peak: 14, holdMs: 7.3 * 60_000, queue: { nowMs: 13 * 60_000, thenMs: 10 * 60_000 }, pressed: true },
        part: { key: "image:app/agent/Dockerfile", kind: "image", name: "agent", repo: "app", dir: "agent", touching: 40, crossed: 2 },
      },
    });
    const arch = { trust: { ref: "FIX-9", title: "The agent gets a repo of its own" }, state: "pending" as const, views: { before, after } };
    state.detail = { proposal: split, boards: {}, epic: null, architecture: arch };
    const item = { key: "proposal:prop-1", kind: "proposal", product: { id: "prod-1", name: "fixture-shop" }, proposal: { id: "prop-1" } } as unknown as InboxItem;
    render(<ProposalPane item={item} readOnly={false} onActed={() => {}} />);
    expect(screen.getByText("fixture-shop architect")).toBeTruthy();
    expect(screen.queryByText(/Open the design/)).toBeNull();
    expect(screen.queryByRole("region", { name: "The design" })).toBeNull();
    const figures = screen.getByRole("region", { name: "The figures" });
    expect(figures.textContent).toContain("into a repo of its own in this product");
    expect(figures.textContent).toContain("over in 8 of the 20 busy hours in the last 7 days");
    expect(figures.textContent).toContain("2 of the 40 recent changes to agent also changed something outside it");
    expect(screen.getByRole("region", { name: "Architecture" })).toBeTruthy();
    expect(screen.getByText(/the architect files the work that builds it/)).toBeTruthy();
    await expectAccessible(document.body, "ProposalPane");
    cleanup();
    state.compact = true;
    render(<ProposalPane item={item} readOnly={false} onActed={() => {}} />);
    expect(screen.getByRole("button", { name: "Reject" })).toBeTruthy();
    await expectAccessible(document.body, "ProposalPane");
  });

  it("draws the architect's merge with the share of changes both repos took", () => {
    const merge = proposal({ designId: null, fromJob: "architect", figures: { kind: "merge", at, changes: 30, pair: { a: "app", b: "ops", either: 30, both: 12 } } });
    show(merge);
    expect(screen.getByRole("region", { name: "The figures" }).textContent).toContain("12 of the 30 recent changes to either also changed the other");
  });

  it("says when its Architecture change no longer applies, and doesn't promise to accept it", () => {
    show(proposal({ architectureTrustTodoId: "trust-1" }), { trust: { ref: "FIX-9", title: "Guests order from their phones" }, state: "pending", views: null });
    expect(screen.getByText(/it no longer applies/)).toBeTruthy();
    expect(screen.queryByText(/Accept also accepts the architecture change/)).toBeNull();
  });
});
