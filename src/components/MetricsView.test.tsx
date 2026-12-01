// @vitest-environment jsdom
//
// AFK-2052, Q8. Metrics reads as accessible to axe with six weeks recorded:
// the week stepper, Without anyone's tiles, bars and longest waits, Flow,
// Speed (AFK-2373), Unit cost, Verify and Asks.

import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SPEED_PARTS, type AsksWeek, type FlowWeek, type MetricsReading, type MetricsScreen, type MetricsUnread, type SpeedCheck, type SpeedDay, type SpeedFigures, type SpeedWeek, type VerifyWeek, type WithoutYouWeek } from "@/lib/domain/chrome-status";
import type { PageScope } from "@/lib/scope";
import { expectAccessible } from "./test-a11y";

const MONDAYS = ["2026-09-14", "2026-09-21", "2026-09-28", "2026-10-05", "2026-10-12", "2026-10-19"];
const HOUR = 3_600_000;
const last = MONDAYS.length - 1;

const withoutYou = (monday: string, i: number): WithoutYouWeek => ({
  monday,
  current: i === last,
  doEnded: 10 + i,
  handsOff: 7 + i,
  waitingMs: (6 - i) * HOUR,
  askedMs: (4 - i / 2) * HOUR,
  stuckMs: 2 * HOUR,
  answered: 5 + i,
  cameToYou: 3,
  cards: 6 + i,
  questionCards: 4,
  permissionCards: 2 + i,
});
const flow = (monday: string, i: number): FlowWeek => ({
  monday,
  current: i === last,
  filed: 12 + i,
  done: 9 + i,
  wontDo: 1,
  led: 8 + i,
  leadMs: (30 - i) * HOUR,
  waitingMs: 10 * HOUR,
  workingMs: (20 - i) * HOUR,
});
const verify = (monday: string, i: number): VerifyWeek => ({
  monday,
  current: i === last,
  rounds: 12 + i,
  sentBack: 3,
  passed: 9 + i,
  passedRounds: 11 + i,
  verifiedDone: 8 + i,
  costMedianUsd: 1.5 + i / 10,
});
const asks = (monday: string, i: number): AsksWeek => ({
  monday,
  current: i === last,
  filed: 4 + i,
  byWall: { none: 1, not_invited: 1, named_person: 1, identity_check: 1, physical: i },
  done: 3 + i,
  handedBack: 1,
  handedBackByYou: 0,
  sentBack: 1,
  declined: 0,
  handsPut: 2,
  handsByWall: { not_invited: 1, named_person: 1, identity_check: 0, physical: 0 },
});

const M = 60_000;
const figures = (i: number): SpeedFigures => ({
  done: 40 + i,
  startToCloseMs: (50 + 3 * i) * M,
  recorded: true,
  landed: 50 + i,
  conflict: 4,
  failed: 6,
  landToLandedMs: (9 + 2 * i) * M,
  queueMs: (5 + i) * M,
  firstTime: { todos: 40 + i, first: 25 + i },
  slowestCheck: { productId: "p1", repo: "app", name: "suite", medianMs: (6 * 60 + 52 + 20 * i) * 1000, passed: 50 + i },
});
// The first three weeks are before the lander kept records.
const speedWeek = (monday: string, i: number): SpeedWeek =>
  i < 3
    ? { ...figures(i), monday, current: false, recorded: false, landed: 0, conflict: 0, failed: 0, landToLandedMs: null, queueMs: null, firstTime: { todos: 0, first: 0 }, slowestCheck: null }
    : { ...figures(i), monday, current: i === last };
const DATES = ["2026-10-19", "2026-10-20", "2026-10-21", "2026-10-22", "2026-10-23", "2026-10-24", "2026-10-25"];
const speedDay = (date: string, i: number): SpeedDay => ({
  ...figures(i),
  date,
  today: i === 5,
  future: i === 6,
  installs:
    i === 5
      ? [
          { version: "0a1b2c3d", at: "2026-10-24T07:10:00.000Z" },
          { version: "1b2c3d4e", at: "2026-10-24T08:15:00.000Z" },
          { version: "2c3d4e5f", at: "2026-10-24T09:22:00.000Z" },
        ]
      : [],
});
const check = (productId: string, product: string, repo: string, name: string, weekMs: number): SpeedCheck => ({
  productId,
  product,
  repo,
  name,
  days: DATES.map((_, i) => (i < 6 ? weekMs + i * 1000 : null)),
  testFiles: DATES.map((_, i) => (name === "suite" && (i === 0 || i === 5) ? 480 + i * 10 : null)),
  weekMs,
  lastWeekMs: weekMs - 20_000,
  runs: 531,
  lost: name === "suite" ? 15 : 0,
});

const data: MetricsScreen = {
  week: { monday: MONDAYS[last], startsAt: "2026-10-19T00:00:00.000Z", endsAt: "2026-10-26T00:00:00.000Z", current: true },
  prev: MONDAYS[last - 1],
  next: null,
  scope: { kind: "product", name: "Fixture product" },
  withoutYou: {
    weeks: MONDAYS.map(withoutYou),
    byProduct: [
      { productId: "p1", name: "Fixture product", doEnded: 9, handsOff: 7, waitingMs: 3 * HOUR, cameToYou: 2 },
      { productId: "p2", name: "Example product", doEnded: 6, handsOff: 5, waitingMs: null, cameToYou: 1 },
    ],
    longestWaits: [
      {
        ref: "FIX-12",
        title: "Fixture basket totals",
        kind: "feature",
        hold: null,
        product: "Fixture product",
        href: "/todos/FIX-12",
        waitMs: 5 * HOUR,
        askedMs: 4 * HOUR,
        stuckMs: HOUR,
        mostly: "asked",
        waits: 2,
        latest: "Which currency should totals show?",
      },
      {
        ref: "FIX-13",
        title: "Example flaky check",
        kind: "defect",
        hold: "ask",
        product: "Example product",
        href: "/todos/FIX-13",
        waitMs: 2 * HOUR,
        askedMs: 0,
        stuckMs: 2 * HOUR,
        mostly: "stuck",
        waits: 1,
        latest: "Waiting on a fixture cell",
      },
      {
        ref: "FIX-14",
        title: "Example fixture App",
        kind: null,
        hold: "ask",
        clickOp: true,
        product: "Example product",
        href: "/todos/FIX-14",
        waitMs: HOUR,
        askedMs: HOUR,
        stuckMs: 0,
        mostly: "asked",
        waits: 1,
        latest: "Approve making the App",
      },
    ],
  },
  flow: { weeks: MONDAYS.map(flow), openNow: 23 },
  speed: {
    weeks: MONDAYS.map(speedWeek),
    days: DATES.map(speedDay),
    parts: {
      todos: 45,
      rows: SPEED_PARTS.map((part, i) => ({ part, todos: 45 - i * 5, medianMs: (5 + i * 6) * M, p90Ms: (20 + i * 30) * M })),
    },
    checks: [
      check("p1", "Fixture product", "app", "suite", 7 * 60_000 + 12_000),
      check("p1", "Fixture product", "app", "types", 14_000),
      check("p1", "Fixture product", "app", "secrets", 400),
      check("p1", "Fixture product", "app-deploy", "readme", 300),
    ],
  },
  unitCost: {
    kinds: [
      { kind: "feature", medians: [4, 3.5, null, 3, 2.8, 2.5], counts: [3, 4, 0, 5, 6, 4] },
      { kind: "defect", medians: [1, 1.2, 0.9, 1.1, 1, 0.8], counts: [5, 4, 6, 3, 4, 5] },
    ],
    overhead: { sessionsUsd: 120, otherUsd: 14, lastWeekShare: 0.1 },
  },
  verify: { weeks: MONDAYS.map(verify) },
  // Code health's own states are MetricsCodeHealth.test.tsx's (AFK-11279): here, a product before any record began.
  codeHealth: {
    weeks: MONDAYS.map((m) => ({ monday: m, current: m === MONDAYS[last], landed: null, asks: null, main: null, failed: null })),
    began: { counts: null, asks: null, readings: null },
    target: null,
    adopted: 0,
    expected: 0,
    unread: [],
    hotspots: { rows: [], changed: 0, withFindings: null, past: 0 },
    byProduct: [],
  },
  asks: { weeks: MONDAYS.map(asks) },
};

let shown: MetricsScreen | MetricsReading | MetricsUnread = data;
const refresh = vi.fn(() => Promise.resolve());
vi.mock("@/lib/client-data", () => ({
  useDetail: () => ({ data: shown, missing: false, refresh }),
  useUrlState: () => [null, () => {}],
  useDelayed: (flag: boolean) => flag,
}));
// The header carries the terminal, the gauge and the sidebar toggle, each of
// which wants the app's providers; its slots are what this page puts in it.
vi.mock("./PageHeader", () => ({
  default: ({ title, meta, controls }: { title: string; meta?: React.ReactNode; controls?: React.ReactNode }) => (
    <header>
      <h1>{title}</h1>
      {meta}
      {controls}
    </header>
  ),
}));

const { default: MetricsView, tileDuration, BY_PRODUCT_COLS, BY_PRODUCT_FLOORS, WITHOUT_YOU_SPLIT } = await import("./MetricsView");

afterEach(() => {
  cleanup();
  shown = data;
  refresh.mockClear();
  vi.useRealTimers();
});

const scope = { scope: { kind: "product", id: "p1", slug: "fixture", name: "Fixture product", clientId: "c1", clientName: "Example client" } } as PageScope;

describe("Metrics", () => {
  it("reads as accessible to axe: names, roles and labels (Q8)", async () => {
    render(<MetricsView scope={scope} />);
    await screen.findByText("Fixture basket totals");
    await expectAccessible(document.body, "MetricsView");
  });
});

describe("while the finished weeks are still being read (AFK-3862)", () => {
  it("says so in words, asks again every few seconds, and draws the figures once they come", async () => {
    vi.useFakeTimers();
    shown = { reading: true };
    const { rerender } = render(<MetricsView scope={scope} />);
    expect(screen.getByText("Metrics' finished weeks are still being read. They show here once they're in.")).toBeTruthy();
    expect(screen.queryByText("Loading…")).toBeNull();
    expect(screen.queryByRole("button", { name: "Previous week" })).toBeNull();
    await vi.advanceTimersByTimeAsync(3_000);
    expect(refresh).toHaveBeenCalledTimes(1);
    // An unchanged answer still asks again.
    await vi.advanceTimersByTimeAsync(3_000);
    expect(refresh).toHaveBeenCalledTimes(2);
    vi.useRealTimers();
    await expectAccessible(document.body, "MetricsView reading");

    shown = data;
    rerender(<MetricsView scope={scope} />);
    expect(screen.queryByText(/still being read/)).toBeNull();
    await screen.findByText("Fixture basket totals");
    refresh.mockClear();
    await new Promise((r) => setTimeout(r, 50));
    expect(refresh).not.toHaveBeenCalled();
  });
});

describe("while a finished week failed to read (AFK-8041)", () => {
  it("says the finished weeks couldn't be read and when afk reads them again, and asks again then", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 10, 18, 5, 11, 20));
    shown = { unread: true, retryAt: new Date(2026, 10, 18, 5, 12, 0).toISOString() };
    render(<MetricsView scope={scope} />);
    expect(screen.getByRole("status").textContent).toBe(
      "Metrics' finished weeks couldn't be read. afk reads them again at 05:12, and they show here once they're in.",
    );
    expect(screen.queryByText("Loading…")).toBeNull();
    // Not every few seconds: once the read can start again.
    await vi.advanceTimersByTimeAsync(30_000);
    expect(refresh).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(11_000);
    expect(refresh).toHaveBeenCalledTimes(1);
    vi.useRealTimers();
    await expectAccessible(document.body, "MetricsView unread");
  });
});

describe("Longest waits (AFK-1837)", () => {
  it("leads an ask's row with the ask's icon, its hover saying the kind, and a todo's with its kind", async () => {
    render(<MetricsView scope={scope} />);
    const ask = (await screen.findByText("Example flaky check")).closest("a")!;
    const mark = within(ask).getByRole("img", { name: "Ask" });
    expect(mark.getAttribute("title")).toBe("Ask");
    expect(mark.querySelector("svg")!.getAttribute("class")).toContain("text-kind-proof");
    const todo = screen.getByText("Fixture basket totals").closest("a")!;
    expect(within(todo).getByRole("img", { name: "Feature" })).toBeTruthy();
  });

  it("leads a click op's row with its own mark, titled Click op, and a plain ask's with the ask's (AFK-10492)", async () => {
    render(<MetricsView scope={scope} />);
    const op = (await screen.findByText("Example fixture App")).closest("a")!;
    const mark = within(op).getByRole("img", { name: "Click op" });
    expect(mark.getAttribute("title")).toBe("Click op");
    expect(mark.querySelector("svg")!.getAttribute("class")).toContain("lucide-mouse-pointer-click");
    const ask = screen.getByText("Example flaky check").closest("a")!;
    expect(within(ask).getByRole("img", { name: "Ask" }).querySelector("svg")!.getAttribute("class")).toContain("lucide-list-checks");
  });
});

describe("Speed (AFK-2373)", () => {
  it("draws its four tiles, where the time went, by day and the checks, accessible to axe (Q8)", async () => {
    render(<MetricsView scope={scope} />);
    const speed = await screen.findByRole("heading", { name: "Speed" });
    expect(speed.closest("#speed")).not.toBeNull();

    const start = screen.getByRole("region", { name: "Start to close · median" });
    expect(within(start).getByText("1.1 h")).toBeTruthy();
    expect(within(start).getByText("Up from 1 h last week")).toBeTruthy();
    // A phone's short keeps the "from" of a move.
    expect(within(start).getByText("Up from 1 h")).toBeTruthy();
    expect(within(start).getByText("First Do to closed, over 45 todos done.")).toBeTruthy();
    const slowest = screen.getByRole("region", { name: "Slowest check · median" });
    expect(within(slowest).getByText("8 min 32 s")).toBeTruthy();
    expect(within(slowest).getByText("Up 20 s")).toBeTruthy();
    expect(within(slowest).getByText("The suite in app, over 55 runs that passed.")).toBeTruthy();
    expect(within(screen.getByRole("region", { name: "Landed first time" })).getByText("30 of 45 todos landed at their first try.")).toBeTruthy();
    // AFK-7231: the figure is questions to you, never cards.
    expect(screen.getByRole("region", { name: "Questions to you" })).toBeTruthy();
    expect(screen.queryByText(/\bcards?\b/i)).toBeNull();

    const parts = screen.getByRole("region", { name: "Where the time went" });
    expect(within(parts).getAllByRole("rowheader").map((h) => h.textContent)).toEqual([
      "A Do at work",
      "Verify",
      "In the lander's queue",
      "Landing",
      "Landing againAfter a conflict or a failed check",
      "Waiting on you",
      "HeldOn a delivery, another todo or a time",
    ]);
    // AFK-9679: below lg the phone's rows, a part wrapping with its bar beneath and its median on its first line.
    const head = within(parts).getAllByRole("rowheader")[2];
    expect(head.className).toContain("lg:whitespace-nowrap");
    expect(head.className).not.toMatch(/(^| )whitespace-nowrap/);
    expect((head.nextElementSibling as HTMLElement).className).toContain("max-lg:hidden");
    expect(within(parts).getByRole("columnheader", { name: "9 in 10 within" }).className).toContain("max-lg:hidden");
    expect(within(parts).getAllByRole("row")[1].querySelectorAll("td")[1].className).toContain("max-lg:align-top");

    const days = screen.getByRole("region", { name: "By day" });
    const rows = within(days).getAllByRole("row");
    expect(rows).toHaveLength(8);
    // Today, so far, with its installs latest first, two then the rest counted.
    expect(rows[6].textContent).toContain("So far");
    expect(rows[6].textContent).toContain("and 1 more");
    expect(within(rows[6]).getAllByText(/^Installed /).map((x) => x.textContent)).toEqual([
      expect.stringMatching(/^Installed 2c3d4e5f at \d\d:\d\d$/),
      expect.stringMatching(/^Installed 1b2c3d4e at \d\d:\d\d$/),
    ]);
    // A day still to come shows dashes.
    expect(within(rows[7]).getAllByText("—")).toHaveLength(8);
    // AFK-9831: below lg the two figures wrap at their spaces, each number held to its unit, and a row reads from the top.
    const figures = rows.slice(1, 7).flatMap((r) => [...r.querySelectorAll("td")].filter((td) => !td.className.includes("max-lg:hidden")));
    expect(figures).toHaveLength(12);
    for (const td of figures) {
      expect(td.className).toContain("lg:whitespace-nowrap");
      expect(td.className).not.toMatch(/(^| )whitespace-nowrap/);
      expect(td.textContent).not.toMatch(/\d (min|h)\b/);
    }
    expect(figures.some((td) => /\d\u00a0(min|h)$/.test(td.textContent ?? ""))).toBe(true);
    for (const r of rows.slice(1)) {
      expect(r.className).toContain("align-top");
      expect(r.className).toContain("lg:align-middle");
    }

    const checks = screen.getByRole("region", { name: "Checks, median by day" });
    expect(within(checks).getByText(/^Lost: runs ended by an error, a timeout, a stop or a lost worker/)).toBeTruthy();
    expect(within(checks).getByText("15 of 531")).toBeTruthy();
    expect(within(checks).getByText(/530 test files on Saturday, 480 on Monday/)).toBeTruthy();
    expect(within(checks).getByText("2 more checks, in app and app-deploy, finish in under a second.")).toBeTruthy();
    // At a product, nothing groups by product.
    expect(within(checks).queryByRole("columnheader", { name: "Fixture product" })).toBeNull();

    await expectAccessible(document.body, "MetricsView, Speed");
  });

  it("says a week before 11 Oct isn't recorded, rather than zero", async () => {
    shown = { ...data, speed: { ...data.speed, weeks: data.speed.weeks.map((w, i) => (i === last ? { ...data.speed.weeks[0], current: true } : w)) } };
    render(<MetricsView scope={scope} />);
    const land = await screen.findByRole("region", { name: "Land to landed · median" });
    expect(within(land).getAllByText("Not recorded before 11 Oct.")).toHaveLength(2);
  });

  it("says a level week is Level on a phone, not \"Level with\" (AFK-2759)", async () => {
    const level = (w: SpeedWeek, i: number): SpeedWeek =>
      i === last ? { ...w, startToCloseMs: data.speed.weeks[i - 1].startToCloseMs, landToLandedMs: data.speed.weeks[i - 1].landToLandedMs } : w;
    shown = { ...data, speed: { ...data.speed, weeks: data.speed.weeks.map(level) } };
    render(<MetricsView scope={scope} />);
    for (const name of ["Start to close · median", "Land to landed · median"]) {
      const tile = await screen.findByRole("region", { name });
      expect(within(tile).getByText("Level with last week")).toBeTruthy();
      expect(within(tile).getByText("Level")).toBeTruthy();
      expect(within(tile).queryByText("Level with")).toBeNull();
    }
    await expectAccessible(document.body, "MetricsView, Speed level");
  });

  it("keeps a tile's figure to one line under a minute, and a check under a second reads as such", async () => {
    const quick = (w: SpeedWeek): SpeedWeek => ({
      ...w,
      startToCloseMs: 40_000,
      landToLandedMs: 30_000,
      slowestCheck: w.slowestCheck && { ...w.slowestCheck, medianMs: 300 },
    });
    shown = { ...data, speed: { ...data.speed, weeks: data.speed.weeks.map(quick) } };
    render(<MetricsView scope={scope} />);
    const start = await screen.findByRole("region", { name: "Start to close · median" });
    expect(within(start).getByText("< 1 min")).toBeTruthy();
    expect(within(screen.getByRole("region", { name: "Land to landed · median" })).getByText("< 1 min")).toBeTruthy();
    expect(within(screen.getByRole("region", { name: "Slowest check · median" })).getByText("< 1 s")).toBeTruthy();
    // Held together, so a narrow tile never wraps the "<" from its figure.
    expect(within(start).getByText("< 1 min").textContent).toBe("<\u00a01\u00a0min");
    expect(within(screen.getByRole("region", { name: "Slowest check · median" })).getByText("< 1 s").textContent).toBe("<\u00a01\u00a0s");
    // In a table there is room for the words.
    const parts = screen.getByRole("region", { name: "Where the time went" });
    expect(within(parts).queryByText("< 1 min")).toBeNull();
  });

  it("words Lead time · median and Waiting on you as Speed's tiles, under a minute and on the move (AFK-3734)", async () => {
    shown = {
      ...data,
      flow: { ...data.flow, weeks: data.flow.weeks.map((w, i) => ({ ...w, leadMs: i === last ? 20_000 : 26 * HOUR })) },
      withoutYou: {
        ...data.withoutYou,
        weeks: data.withoutYou.weeks.map((w, i) => (i === last ? { ...w, waitingMs: 40 * 60_000 } : { ...w, waitingMs: 5.5 * HOUR })),
      },
    };
    render(<MetricsView scope={scope} />);
    const lead = await screen.findByRole("region", { name: "Lead time · median" });
    expect(within(lead).getByText("< 1 min")).toBeTruthy();
    expect(within(lead).getAllByText(/Down from 26 h/).length).toBeGreaterThan(0);
    const waiting = screen.getByRole("region", { name: "Waiting on you" });
    expect(within(waiting).getByText("40 min")).toBeTruthy();
    expect(within(waiting).getAllByText(/Down 4\.8 h/).length).toBeGreaterThan(0);
  });

  it("groups the checks by product at All clients", async () => {
    shown = {
      ...data,
      scope: null,
      speed: { ...data.speed, checks: [...data.speed.checks, check("p2", "Example product", "web", "suite", 3 * 60_000)] },
    };
    render(<MetricsView scope={scope} />);
    const checks = await screen.findByRole("region", { name: "Checks, median by day" });
    expect(within(checks).getAllByRole("columnheader").filter((h) => h.getAttribute("scope") === "colgroup").map((h) => h.textContent)).toEqual([
      "Fixture product",
      "Example product",
    ]);
    await expectAccessible(document.body, "MetricsView, Speed at All");
  });
});

describe("Flow's card (AFK-2373)", () => {
  it("draws only Waiting to start, under a title that says so", async () => {
    render(<MetricsView scope={scope} />);
    const card = await screen.findByRole("region", { name: "Waiting to start by week" });
    expect(within(card).getByRole("heading", { name: "Waiting to start · median" })).toBeTruthy();
    expect(within(card).getAllByText("10 h")).toHaveLength(6);
    expect(within(card).queryByText(/Working/)).toBeNull();
    expect(screen.queryByRole("region", { name: "Waiting and working by week" })).toBeNull();
    await expectAccessible(card, "MetricsView, Flow's card");
  });
});

describe("landing on a section's anchor (AFK-2374)", () => {
  it("brings #speed to the top once it draws, as Overview's Start to close links to it from the client", async () => {
    const scrolled: string[] = [];
    const was = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = function (this: Element) {
      scrolled.push(this.id);
    };
    window.history.replaceState(null, "", "#speed");
    try {
      // The client navigation arrives before the data: nothing to land on yet.
      shown = null as unknown as MetricsScreen;
      const { rerender } = render(<MetricsView scope={scope} />);
      expect(document.getElementById("speed")).toBeNull();
      expect(scrolled).toEqual([]);
      shown = data;
      rerender(<MetricsView scope={scope} />);
      await screen.findByRole("heading", { name: "Speed" });
      await vi.waitFor(() => expect(scrolled).toContain("speed"));
      // Once the reader moves the page, a later redraw leaves it where they put it.
      const at = scrolled.length;
      document.querySelector(".overflow-y-auto")!.dispatchEvent(new Event("wheel"));
      document.getElementById("speed")!.setAttribute("data-section", "Speed");
      await new Promise((r) => setTimeout(r, 0));
      expect(scrolled).toHaveLength(at);
    } finally {
      Element.prototype.scrollIntoView = was;
      window.history.replaceState(null, "", window.location.pathname);
    }
  });
});

describe("a section's title beside its blurb (AFK-2477)", () => {
  it("keeps every title on one line from sm up, and lets the blurb wrap", async () => {
    render(<MetricsView scope={scope} />);
    await screen.findByRole("heading", { level: 2, name: "Unit cost" });
    for (const name of ["Without anyone", "Flow", "Speed", "Unit cost", "Verify", "Asks"]) {
      const title = screen.getByRole("heading", { level: 2, name });
      expect(title.className.split(" ")).toEqual(expect.arrayContaining(["sm:whitespace-nowrap", "sm:shrink-0"]));
      expect(title.className).not.toMatch(/(^| )(whitespace-nowrap|shrink-0)( |$)/);
      expect(title.nextElementSibling!.className).not.toContain("nowrap");
    }
  });
});

describe("tileDuration", () => {
  it("words a tile's duration with its unit spelled, days and hours past 48 hours (AFK-3734)", () => {
    expect(tileDuration(0)).toBe("0 min");
    expect(tileDuration(25_000)).toBe("<\u00a01\u00a0min");
    expect(tileDuration(40 * 60_000)).toBe("40 min");
    expect(tileDuration(59 * 60_000 + 50_000)).toBe("1 h");
    expect(tileDuration(5.5 * HOUR)).toBe("5.5 h");
    expect(tileDuration(9.97 * HOUR)).toBe("10 h");
    expect(tileDuration(26 * HOUR)).toBe("26 h");
    expect(tileDuration((6 * 24 + 12) * HOUR)).toBe("6\u00a0d 12\u00a0h");
    expect(tileDuration(48 * HOUR)).toBe("2\u00a0d");
    expect(tileDuration(47.6 * HOUR)).toBe("2\u00a0d");
  });
});

describe("By week beside By product (AFK-9678)", () => {
  it("sits side by side only where Metrics' column holds By week's 32rem, the gap and By product at its floors", () => {
    const desk = /@min-\[(\d+)px\]\/byproduct:grid-cols-\[([^\]]+)\]/.exec(BY_PRODUCT_COLS)!;
    const tracks = desk[2].split("_");
    expect(tracks.length).toBe(BY_PRODUCT_FLOORS.length);
    const split = /^@min-\[(\d+)px\]\/metrics:grid-cols-\[minmax\(0,(\d+)rem\)_minmax\(0,1fr\)\]$/.exec(WITHOUT_YOU_SPLIT)!;
    // By product's desk row, its panel's sm:p-4 and 1px border a side, and sm:gap-4 between the two (AFK-11775).
    expect(Number(split[1])).toBe(Number(split[2]) * 16 + 16 + Number(desk[1]) + 2 * 16 + 2);
  });
});
