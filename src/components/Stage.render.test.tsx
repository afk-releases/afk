// @vitest-environment jsdom
//
// AFK-2804, Q8. The demo's stage reads as accessible to axe: a deck under
// way on a recorded journey, with the slide strip, the asked bar, feedback
// and past decks; a question slide's options; an amendment's outcome
// controls; and a deck still being prepared.

import { act as actOn, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { StageDeck, StagePayload, StageSlide } from "@/lib/domain/demo-deck";
import { expectAccessible } from "./test-a11y";
import { expectNewTab } from "./test-link-marks";

// `read`: where set, the stage's read a press starts waits on it, so a test reads the press's word over it.
const page = vi.hoisted(() => ({ payload: null as StagePayload | null, sent: [] as [string, unknown][], refuse: false, read: null as Promise<void> | null }));

vi.mock("@/lib/client-data", async (actual) => ({
  ...(await actual<typeof import("@/lib/client-data")>()),
  useDetail: () => ({ data: page.payload, refresh: async () => page.read ?? undefined }),
  mutate: async (url: string, opts: { body?: unknown }) => {
    page.sent.push([url, opts.body]);
    await held;
    return page.refuse ? { ok: false, status: 0, data: {}, line: "afk couldn't be reached." } : { ok: true, status: 200, data: {} };
  },
}));
vi.mock("./you-context", () => ({ useYou: () => ({ id: "person-1", name: "Example Person" }) }));

const { default: Stage } = await import("./Stage");
const { SightProvider } = await import("./SightProvider");

/** Where set, a write waits on it, so a test reads the press while the write is out. */
let held: Promise<void> | null = null;

afterEach(() => {
  cleanup();
  held = null;
  page.sent.length = 0;
  page.refuse = false;
  page.read = null;
  vi.restoreAllMocks();
});

const slide = (over: Partial<StageSlide>): StageSlide => ({
  id: "slide-1",
  deckId: "deck-1",
  position: 1,
  kind: "journey",
  title: "Fixture basket checkout",
  line: "A shopper pays for a basket in two taps.",
  canvasUrl: null,
  design: null,
  steps: null,
  points: null,
  outcome: null,
  note: null,
  answeredAt: null,
  answeredBy: null,
  createdAt: "2026-10-20T08:00:00.000Z",
  carriedFromSlideId: null,
  clip: null,
  askedAt: null,
  amendment: null,
  question: null,
  journeys: null,
  journeysAddedAt: null,
  stillAssetId: null,
  designStill: false,
  carriedFrom: null,
  clipUrl: null,
  ...over,
});

const deck = (slides: StageSlide[], over: Partial<StageDeck> = {}): StageDeck => ({
  id: "deck-1",
  productId: "p1",
  assembledAt: "2026-10-20T07:50:00.000Z",
  presentingSessionId: null,
  currentSlideId: slides[0]?.id ?? null,
  endReachedAt: null,
  heldAt: null,
  createdAt: "2026-10-20T07:00:00.000Z",
  dueAt: null,
  assemblySessionId: "s-assembly",
  assemblyFailedAt: null,
  assemblyFailedReason: null,
  announcedAt: null,
  joinedAt: null,
  passesReleasedAt: null,
  slides,
  waiting: 0,
  ...over,
});

const payload = (current: StageDeck | null): StagePayload => ({
  current,
  assemblyLeadMs: 2 * 60 * 60 * 1000,
  managerSessionId: null,
  feedback: current ? [{ id: "f1", deckId: current.id, line: "Show the refund path next time.", createdAt: "2026-10-20T08:10:00.000Z" }] : [],
  past: [
    {
      id: "deck-0",
      heldAt: "2026-10-13T08:00:00.000Z",
      createdAt: "2026-10-13T07:00:00.000Z",
      slideCount: 6,
      counts: { accepted: 4, rejected: 1, redirected: 1, noted: 0, answered: 0, withdrawn: 0, waiting: 0 },
      carriedCount: 1,
    },
  ],
  kickOffHeld: false,
});

const journey = slide({
  id: "slide-2",
  position: 2,
  steps: ["Open the fixture till", "Add two items", "Pay by card"],
  clip: {
    durationMs: 30_000,
    marks: [
      { step: 1, offsetMs: 500 },
      { step: 2, offsetMs: 8100 },
      { step: 3, offsetMs: 19_000 },
    ],
    recordedAt: "2026-10-20T06:41:00.000Z",
    deletedAt: null,
  },
  clipUrl: "/api/slides/slide-2/clip?v=1",
  askedAt: "2026-10-20T08:05:00.000Z",
});

describe("Stage", () => {
  it("reads as accessible to axe on a recorded journey under way (Q8)", async () => {
    page.payload = payload(
      deck(
        [
          slide({ id: "slide-1", kind: "note", title: "Where we are", points: ["Two todos landed this week."], outcome: "accepted", answeredBy: { id: "person-2", name: "Sam Okafor" } }),
          journey,
          slide({ id: "slide-3", position: 3, kind: "still", title: "The receipt", outcome: "rejected" }),
          slide({ id: "slide-4", position: 4, kind: "proposal", title: "A loyalty stamp", outcome: "redirected", note: "Ask the fixture shop first" }),
        ],
        { currentSlideId: "slide-2" },
      ),
    );
    render(<Stage productId="p1" />);
    screen.getByRole("navigation", { name: "Slides" });
    screen.getByRole("button", { name: "Play" });
    screen.getByRole("button", { name: "Accept" });
    expect(screen.getByRole("status").textContent).toContain("asked about slide 2");
    // Each slide's button is named by what it shows, its number or its glyph's word, then the rest (AFK-6858).
    const slides = screen.getByRole("navigation", { name: "Slides" });
    expect(within(slides).getByRole("button", { name: "Accepted: slide 1, note" })).toBeTruthy();
    expect(within(slides).getByRole("button", { name: /^2: journey, showing now/ }).getAttribute("aria-label")).toBeNull();
    expect(within(slides).getByRole("button", { name: "Rejected: slide 3, still" })).toBeTruthy();
    expect(within(slides).getByRole("button", { name: "Redirected: slide 4, proposal" })).toBeTruthy();
    await expectAccessible(document.body, "Stage");
  });

  it("opens a slide's still in the image viewer, named by the slide's title (AFK-4966)", async () => {
    page.payload = payload(deck([slide({ id: "slide-s", kind: "still", title: "The fixture till at a desk", stillAssetId: "asset-1" })]));
    render(<Stage productId="p1" />);
    // A button named by the still, so Tab reaches it and Enter or Space opens it (AFK-5021).
    const open = screen.getByRole("button", { name: "The fixture till at a desk" });
    expect(open.getAttribute("type")).toBe("button");
    expect(open.getAttribute("aria-haspopup")).toBe("dialog");
    fireEvent.click(open);
    expect(await screen.findByRole("dialog", { name: "The fixture till at a desk" })).toBeTruthy();
    await expectAccessible(document.body, "Stage still viewer open");
  });

  it("ends a slide's Open the canvas in ↗, opening a new tab (AFK-3735)", () => {
    page.payload = payload(deck([slide({ id: "slide-c", kind: "note", title: "The canvas", canvasUrl: "https://canvas.example/c/1" })]));
    render(<Stage productId="p1" />);
    expectNewTab(screen.getByRole("link", { name: /Open the canvas/ }));
  });

  it("reads as accessible to axe on a question slide, a past sitting's record (Q8)", async () => {
    page.payload = payload(
      deck([
        slide({
          id: "slide-q",
          kind: "question",
          title: "Which receipt?",
          question: {
            id: "q1",
            asker: "do",
            ref: "FIX-12",
            title: "Fixture receipts",
            question: "Should the receipt print or email by default?",
            header: null,
            multiSelect: false,
            options: [
              { label: "Print", description: "The till prints one", recommended: true },
              { label: "Email", description: "Sent to the shopper" },
            ],
            forwardedBy: "the product manager",
            why: "It changes what the till needs.",
          },
        }),
      ]),
    );
    render(<Stage productId="p1" />);
    screen.getByText("Should the receipt print or email by default?");
    expect(screen.queryByRole("radio")).toBeNull();
    await expectAccessible(document.body, "Stage question");
  });

  it("reads as accessible to axe on an amendment slide (Q8)", async () => {
    page.payload = payload(
      deck([
        slide({
          id: "slide-a",
          kind: "amendment",
          title: "Let the till restart itself",
          amendment: {
            id: "am1",
            trustRef: "FIX-40",
            trustTitle: "Till restarts",
            oldString: "Restarts need a card.",
            newString: "The fixture till may restart itself once a day.",
            replaceAll: false,
          },
        }),
      ]),
    );
    render(<Stage productId="p1" />);
    screen.getByRole("button", { name: "Reject" });
    await expectAccessible(document.body, "Stage amendment");
  });

  it("reads as accessible to axe while a deck is prepared (Q8)", async () => {
    page.payload = payload(
      deck(
        [
          slide({ id: "slide-1", kind: "journey", clip: journey.clip, title: "Fixture basket checkout" }),
          slide({ id: "slide-2", kind: "still", title: "The receipt", carriedFromSlideId: "old-1", carriedFrom: { at: "2026-10-13T08:00:00.000Z" } }),
        ],
        { assembledAt: null, currentSlideId: null, waiting: 1 },
      ),
    );
    render(<Stage productId="p1" />);
    screen.getByText("Preparing · not ready to start");
    await expectAccessible(document.body, "Stage preparing");
  });
});

// AFK-2771: answering a slide and leaving feedback are a Member's of the product, as the sittings routes' needs say.
describe("Stage by role", () => {
  const as = (role: "viewer" | "member") => ({ all: null, clients: {}, products: { p1: role } });
  const draw = (role: "viewer" | "member") => {
    page.payload = payload(deck([journey], { currentSlideId: "slide-2" }));
    render(
      <SightProvider sight={as(role)}>
        <Stage productId="p1" />
      </SightProvider>,
    );
  };
  it("draws a Member Accept and Leave feedback", () => {
    draw("member");
    expect(screen.getByRole("button", { name: "Accept" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Leave feedback" })).toBeTruthy();
  });
  it("draws a Viewer the slide with neither", () => {
    draw("viewer");
    screen.getByRole("navigation", { name: "Slides" });
    expect(screen.queryByRole("button", { name: "Accept" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Leave feedback" })).toBeNull();
  });
});

// AFK-10591. Each press that sends turns to the act's own word while its
// write is out, locked but keeping focus, as the UX standard's *A press says
// what it is doing until afk answers* has it.
describe("Stage, a press while its write is out (AFK-10591)", () => {
  let answer = () => {};
  const hold = () => {
    held = new Promise((resolve) => (answer = resolve));
  };
  async function press(name: string, word: string, others: HTMLElement[] = []) {
    const button = screen.getByRole("button", { name });
    // Pressed by keyboard: Enter on the focused button, then the click a browser fires for it, which jsdom doesn't.
    button.focus();
    await actOn(async () => {
      fireEvent.keyDown(button, { key: "Enter" });
      fireEvent.click(button);
      fireEvent.keyUp(button, { key: "Enter" });
    });
    expect(button.textContent).toBe(word);
    expect(button.getAttribute("aria-disabled")).toBe("true");
    expect(document.activeElement).toBe(button);
    for (const other of others) {
      expect(other.getAttribute("aria-disabled")).toBe("true");
      expect(other.textContent).not.toMatch(/…$/);
    }
    await expectAccessible(document.body, `Stage ${word}`);
    await actOn(async () => answer());
  }

  it("reads Finishing… on Finish", async () => {
    hold();
    page.payload = payload(deck([slide({ id: "slide-n", kind: "note", title: "Where we are", points: ["Two todos landed."] })]));
    render(<Stage productId="p1" />);
    await press("Finish", "Finishing…");
  });

  for (const [name, word] of [
    ["Accept", "Accepting…"],
    ["Reject", "Rejecting…"],
    ["Redirect", "Redirecting…"],
  ] as const) {
    it(`reads ${word} on ${name}, the other answers locked but unchanged`, async () => {
      hold();
      page.payload = payload(deck([journey], { currentSlideId: "slide-2" }));
      render(<Stage productId="p1" />);
      fireEvent.change(screen.getByPlaceholderText("Anything to add? Redirect needs it."), { target: { value: "Ask the shop" } });
      const others = ["Accept", "Reject", "Redirect"].filter((n) => n !== name).map((n) => screen.getByRole("button", { name: n }));
      await press(name, word, others);
    });
  }

  it("reads Sending… on Send feedback", async () => {
    hold();
    page.payload = payload(deck([journey], { currentSlideId: "slide-2" }));
    render(<Stage productId="p1" />);
    fireEvent.click(screen.getByRole("button", { name: "Leave feedback" }));
    fireEvent.change(screen.getByPlaceholderText("What about this kick-off?"), { target: { value: "Slower, please" } });
    await press("Send feedback", "Sending…");
  });
});

// AFK-11245. Moving to a slide is a press afk only records: the stage moves
// at the press, a second move is sent after the first, and a refusal puts the
// stage back on the sitting's place with the reason under the slide strip.
describe("Stage, a move to a slide (AFK-11245)", () => {
  const three = () =>
    deck([slide({ id: "slide-1", title: "First" }), slide({ id: "slide-2", position: 2, title: "Second" }), slide({ id: "slide-3", position: 3, title: "Third" })], { currentSlideId: "slide-1" });
  const next = () => screen.getByRole("button", { name: "Next slide" }) as HTMLButtonElement;
  const places = () => page.sent.filter(([url]) => url.endsWith("/sittings/place")).map(([, body]) => body);
  let answer = () => {};

  it("moves at the press, keeps Next pressable and focused, and sends a second move after the first", async () => {
    held = new Promise((resolve) => (answer = resolve));
    page.payload = payload(three());
    render(<Stage productId="p1" />);
    next().focus();
    fireEvent.click(next());
    expect(screen.getByRole("heading", { name: "Second" })).toBeTruthy();
    expect(next().disabled).toBe(false);
    expect(document.activeElement).toBe(next());
    fireEvent.click(next());
    expect(screen.getByRole("heading", { name: "Third" })).toBeTruthy();
    expect(places()).toEqual([{ slide: "slide-2" }]);
    held = null;
    await actOn(async () => answer());
    await vi.waitFor(() => expect(places()).toEqual([{ slide: "slide-2" }, { slide: "slide-3" }]));
    expect(screen.getByRole("heading", { name: "Third" })).toBeTruthy();
  });

  it("stays on the slide moved to over a read that lands with the sitting's old place", async () => {
    held = new Promise((resolve) => (answer = resolve));
    page.payload = payload(three());
    const { rerender } = render(<Stage productId="p1" />);
    fireEvent.click(next());
    page.payload = payload(three());
    rerender(<Stage productId="p1" />);
    expect(screen.getByRole("heading", { name: "Second" })).toBeTruthy();
    await actOn(async () => answer());
    rerender(<Stage productId="p1" />);
    expect(screen.getByRole("heading", { name: "Second" })).toBeTruthy();
  });

  it("goes back to the sitting's place on a refusal, and says why under the slide strip", async () => {
    page.refuse = true;
    page.payload = payload(three());
    render(<Stage productId="p1" />);
    fireEvent.click(next());
    await vi.waitFor(() => expect(screen.getByRole("alert").textContent).toBe("Couldn't move to that slide: afk couldn't be reached."));
    expect(screen.getByRole("heading", { name: "First" })).toBeTruthy();
    await expectAccessible(document.body, "Stage move refused");
  });

  it("follows the sitting's place again for a Viewer once it reaches the slide they moved to", () => {
    page.payload = payload(three());
    const viewer = { all: null, clients: {}, products: { p1: "viewer" as const } };
    const stage = () => (
      <SightProvider sight={viewer}>
        <Stage productId="p1" />
      </SightProvider>
    );
    const { rerender } = render(stage());
    fireEvent.click(next());
    expect(screen.getByRole("heading", { name: "Second" })).toBeTruthy();
    expect(places()).toEqual([]);
    page.payload = payload({ ...three(), currentSlideId: "slide-2" });
    rerender(stage());
    page.payload = payload({ ...three(), currentSlideId: "slide-3" });
    rerender(stage());
    expect(screen.getByRole("heading", { name: "Third" })).toBeTruthy();
  });
});

// AFK-11246. A press's refusal reads in the stage, beside the control, as
// `role="alert"`, never the browser's alert(); a press whose result is the
// stage's own read holds its word until that read lands, and one whose
// result is afk's answer lets it go at the answer.
describe("Stage, a press's refusal and the read after it (AFK-11246)", () => {
  const noteDeck = () => payload(deck([slide({ id: "slide-n", kind: "note", title: "Where we are", points: ["Two todos landed."] })]));
  const openFeedback = () => {
    fireEvent.click(screen.getByRole("button", { name: "Leave feedback" }));
    fireEvent.change(screen.getByPlaceholderText("What about this kick-off?"), { target: { value: "Slower, please" } });
  };

  it("says Finish's refusal under Finish", async () => {
    const browserAlert = vi.spyOn(window, "alert").mockImplementation(() => {});
    page.refuse = true;
    page.payload = noteDeck();
    render(<Stage productId="p1" />);
    fireEvent.click(screen.getByRole("button", { name: "Finish" }));
    const line = await screen.findByRole("alert");
    expect(line.textContent).toBe("Couldn't finish the kick-off: afk couldn't be reached.");
    expect(within(line.parentElement!).getByRole("button", { name: "Finish" })).toBeTruthy();
    expect(browserAlert).not.toHaveBeenCalled();
  });

  it("says an answer's refusal under the three answers", async () => {
    const browserAlert = vi.spyOn(window, "alert").mockImplementation(() => {});
    page.refuse = true;
    page.payload = payload(deck([journey], { currentSlideId: "slide-2" }));
    render(<Stage productId="p1" />);
    fireEvent.click(screen.getByRole("button", { name: "Accept" }));
    const line = await screen.findByRole("alert");
    expect(line.textContent).toBe("Couldn't record that: afk couldn't be reached.");
    expect(within(line.parentElement!).getByRole("button", { name: "Reject" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Accept" }).textContent).toBe("Accept");
    expect(browserAlert).not.toHaveBeenCalled();
  });

  it("says Send feedback's refusal in the open box, keeping the line typed", async () => {
    const browserAlert = vi.spyOn(window, "alert").mockImplementation(() => {});
    page.refuse = true;
    page.payload = payload(deck([journey], { currentSlideId: "slide-2" }));
    render(<Stage productId="p1" />);
    openFeedback();
    fireEvent.click(screen.getByRole("button", { name: "Send feedback" }));
    const line = await screen.findByRole("alert");
    expect(line.textContent).toBe("Couldn't send that: afk couldn't be reached.");
    expect(within(line.parentElement!).getByPlaceholderText("What about this kick-off?")).toBeTruthy();
    expect((screen.getByPlaceholderText("What about this kick-off?") as HTMLTextAreaElement).value).toBe("Slower, please");
    expect(browserAlert).not.toHaveBeenCalled();
  });

  it("holds Finishing… until the stage's read after it lands", async () => {
    let land = () => {};
    page.read = new Promise((resolve) => (land = resolve));
    page.payload = noteDeck();
    render(<Stage productId="p1" />);
    fireEvent.click(screen.getByRole("button", { name: "Finish" }));
    await vi.waitFor(() => expect(page.sent.map(([url]) => url)).toEqual(["/api/products/p1/sittings/finish"]));
    await actOn(async () => {});
    expect(screen.getByRole("button", { name: "Finishing…" })).toBeTruthy();
    await actOn(async () => land());
    expect(await screen.findByRole("button", { name: "Finish" })).toBeTruthy();
  });

  it("holds Sending… until the stage's read after it lands, then closes the box", async () => {
    let land = () => {};
    page.read = new Promise((resolve) => (land = resolve));
    page.payload = payload(deck([journey], { currentSlideId: "slide-2" }));
    render(<Stage productId="p1" />);
    openFeedback();
    fireEvent.click(screen.getByRole("button", { name: "Send feedback" }));
    await vi.waitFor(() => expect(page.sent.some(([url]) => url.endsWith("/sittings/feedback"))).toBe(true));
    await actOn(async () => {});
    expect(screen.getByRole("button", { name: "Sending…" })).toBeTruthy();
    await actOn(async () => land());
    expect(await screen.findByRole("button", { name: "Leave feedback" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Sending…" })).toBeNull();
  });

  // AFK-11892: the stage's read carries the slide's outcome, so Accepting… stands past afk's answer until it lands.
  it("holds Accepting… past afk's answer until the stage's read lands, then moves on", async () => {
    let answer = () => {};
    held = new Promise((resolve) => (answer = resolve));
    let land = () => {};
    page.read = new Promise((resolve) => (land = resolve));
    page.payload = payload(deck([journey, slide({ id: "slide-3", position: 3, title: "The receipt" })], { currentSlideId: "slide-2" }));
    render(<Stage productId="p1" />);
    fireEvent.click(screen.getByRole("button", { name: "Accept" }));
    expect(screen.getByRole("button", { name: "Accepting…" })).toBeTruthy();
    await actOn(async () => answer());
    expect(screen.getByRole("button", { name: "Accepting…" })).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "The receipt" })).toBeNull();
    await actOn(async () => land());
    expect(await screen.findByRole("heading", { name: "The receipt" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Accepting…" })).toBeNull();
  });
});

// AFK-12524. Finishing puts the roadmap's milestones on Plan, so Finish's
// line, the end line and a proposal's Accept say so, and the end line no
// longer says *sitting* (AFK-12517).
describe("Stage, the words for putting milestones on Plan (AFK-12524)", () => {
  const note = slide({ id: "slide-n", kind: "note", title: "Nothing changes yet" });

  it("says under Finish that finishing puts the milestones on Plan", () => {
    page.payload = payload(deck([note]));
    render(<Stage productId="p1" />);
    screen.getByText("Finishing tells the product manager you've reached the end, and it puts the milestones on Plan.");
  });

  it("says at the end that the product manager puts the milestones on Plan, never closing a sitting", () => {
    page.payload = payload(deck([note], { endReachedAt: "2026-10-20T08:20:00.000Z" }));
    render(<Stage productId="p1" />);
    screen.getByText("That's the end. The product manager now puts the milestones on Plan and places the first one's work. Follow it in the conversation.");
    expect(document.body.textContent).not.toMatch(/sitting/);
  });

  it("says under a proposal's Accept that its work joins its milestone on Plan", () => {
    page.payload = payload(deck([slide({ id: "slide-p", kind: "proposal", title: "A launch checklist" })]));
    render(<Stage productId="p1" />);
    screen.getByText("As drawn. The product manager files the work, and it joins its milestone on Plan.");
  });
});

describe("Stage, a milestone's slide and the journeys it brings (AFK-12525)", () => {
  const two = [
    { title: "A member books a class and pays", roles: ["Member"], why: "Paying as they book is how a class fills." },
    { ref: "FIX-205", title: "A studio owner takes a first booking", roles: ["Studio owner", "Member"], why: "The first booking is the moment.", changed: true },
  ];
  const seven = Array.from({ length: 7 }, (_, i) => ({ title: `Journey ${i + 1}`, roles: ["Studio owner", "Member", "Instructor"], why: `Why ${i + 1}.` }));
  const milestone = (id: string, journeys: StageSlide["journeys"], over: Partial<StageSlide> = {}) =>
    slide({ id, kind: "roadmap", title: `Milestone ${id}`, points: ["Done when a member books."], journeys, ...over });
  const first = (slides: StageSlide[], current: string) => ({ ...payload(deck(slides, { currentSlideId: current })), past: [] });

  it("reads as accessible to axe with two journeys: the eyebrow counting milestones, the journeys part and the captions (Q8)", async () => {
    const opening = slide({ id: "slide-o", kind: "note", title: "What this proposes", outcome: "noted" });
    const redirected = milestone("m1", two, { outcome: "redirected", note: "Passes first" });
    const redrawn = milestone("m1b", two);
    page.payload = first([opening, redirected, redrawn, milestone("m2", null), milestone("m3", seven)], "m1b");
    render(<Stage productId="p1" />);
    // The redraw takes the redirected milestone's number, and the count is of milestones, not slides.
    screen.getByText("Milestone 1 of 3");
    const part = screen.getByRole("region", { name: "Journeys it brings" });
    expect(within(part).getAllByRole("listitem")).toHaveLength(2);
    within(part).getByText("New");
    within(part).getByText("Changed");
    expect(within(part).getByRole("link", { name: /FIX-205/ }).getAttribute("href")).toBe("/todos/FIX-205");
    expect(part.textContent).toContain("Who: Studio owner with Member. The first booking is the moment.");
    screen.getByText("As drawn. New journeys join Journeys now, being built, and the milestone joins Plan when you finish. Anything you add becomes a todo of its own.");
    screen.getByText("Not right. Say what fell short, or the product manager asks. No journey is added.");
    screen.getByText("Say what should change. The product manager redraws the milestone and its journeys on a new slide for you to answer.");
    expect(document.body.textContent).not.toContain("the Roadmap is rewritten");
    // The strip names a roadmap slide a milestone.
    const strip = screen.getByRole("navigation", { name: "Slides" });
    expect(strip.textContent).toContain("slide 2, milestone");
    expect(strip.textContent).not.toContain("roadmap");
    await expectAccessible(document.body, "Stage milestone slide");
  });

  it("says a milestone that brings none, and drops Accept's journeys clause", () => {
    page.payload = first([milestone("m1", two), milestone("m2", null)], "m2");
    render(<Stage productId="p1" />);
    screen.getByText("Milestone 2 of 2");
    screen.getByText("No journey comes with this milestone. Any it gains later come to you on What to place next, or at a kick-off you hold.");
    screen.getByText("As drawn. The milestone joins Plan when you finish. Anything you add becomes a todo of its own.");
  });

  it("lists seven journeys whole, and says at a rethink that changed ones are rewritten", () => {
    page.payload = payload(deck([milestone("m1", seven)], { currentSlideId: "m1" }));
    render(<Stage productId="p1" />);
    const part = screen.getByRole("region", { name: "Journeys it brings" });
    expect(within(part).getAllByRole("listitem")).toHaveLength(7);
    expect(within(part).getAllByRole("listitem")[6].textContent).toContain("Who: Studio owner with Member and Instructor. Why 7.");
    screen.getByText("As drawn. New journeys join Journeys now, being built, and changed ones are rewritten. Plan's milestone changes to match when you finish. Anything you add becomes a todo of its own.");
  });

  it("names a roadmap slide a milestone on the preparing row", () => {
    page.payload = payload(deck([milestone("m1", two)], { assembledAt: null, currentSlideId: null }));
    render(<Stage productId="p1" />);
    expect(screen.getAllByText("milestone").length).toBeGreaterThan(0);
    expect(screen.queryByText("roadmap")).toBeNull();
  });
});
