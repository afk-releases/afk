// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PaceHorizon, PaceView } from "@/lib/pace-view-types";
import { expectAccessible } from "./test-a11y";

const DAY = 86_400_000;
const NOW = Date.parse("2026-10-29T09:00:00.000Z");
const on = (days: number) => new Date(NOW + days * DAY).toISOString();

function horizon(perDay: number, rowEnds: Record<string, string>): PaceHorizon {
  return { perDay, today: [], week: [], runOutAt: null, starts: {}, rowEnds, todayUsd: 8, weekUsd: 40, poolHold: null };
}

/** The fixture's pace: $30 a day, or `pace` where a test sets another, as a quiet product's $1.66 (AFK-3282). */
let pace = 30;
/** The account line, where a test sets another: a Kiro seat's month of credits (AFK-6742). */
let account: PaceView["account"] = { name: "Acme", kind: "subscription", usedPercent: 42, throughPercent: 50 };

/** Where set, the product has chosen no pace, so the popover offers Use at the last seven days' (AFK-10591). */
let unchosen = false;

/** The kept schedule's age (AFK-5094): fresh, or past its backstop where a test sets it. */
let age: PaceView["age"] = { readAt: new Date().toISOString(), oldAt: new Date(Date.now() + 15 * 60_000).toISOString() };

function view(tried: number | null): PaceView {
  return {
    age,
    productId: "p1",
    productName: "Fixture",
    clientName: "Acme",
    chosen: unchosen ? null : pace,
    lastWeek: 24,
    perDay: pace,
    sevenDays: { todosUsd: 90, overheadUsd: 60 },
    account,
    now: horizon(pace, { r1: on(3), r2: on(4) }),
    // From $60 a day the fixture pool's meter guard holds the first start (AFK-3149).
    // A $0 try projects nothing, as paceView answers it (AFK-11299).
    tried:
      tried === null || tried === 0
        ? null
        : {
            ...horizon(tried, { r1: on(tried < pace ? 4 : 3), r2: on(4) }),
            poolHold: tried >= 60 ? { kind: "meter", clause: "Acme's subscriptions are 12 points ahead of their weeks", untilAt: null } : null,
          },
    placed: [
      { key: "r1", name: "Fixture row" },
      { key: "r2", name: "Second row" },
    ],
    cell: { name: "acme-cell", slots: 2, used: 2, fullUsdPerDay: 50 },
    lander: null,
    poolRefillPerDay: 400,
  };
}

// The pace's read held unanswered (AFK-4708), for the tests that say so.
let held = false;
// Why the held read failed, where a test says it did (AFK-4708).
let failed: string | null = null;
/** Where set, a write waits on it, so a test reads the press while the write is out (AFK-10591). */
let pending: Promise<void> | null = null;
/** The pace's read after a write: where set, refresh() waits on it (AFK-11892). */
let reading: () => unknown = () => {};
// Where set, a press goes through the real sender, to a fetch that rejects (AFK-4706).
const through = { unreached: false };
vi.mock("@/lib/client-data", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/client-data")>()),
  mutate: vi.fn(async (url: string, opts: Parameters<typeof import("@/lib/client-data").mutate>[1]) => {
    await pending;
    if (!through.unreached) return { ok: true };
    vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new TypeError("Load failed"))));
    return (await vi.importActual<typeof import("@/lib/client-data")>("@/lib/client-data")).mutate(url, opts);
  }),
  useDelayed: () => true,
  useDetail: (endpoint: string) => {
    const tried = /try=([\d.]+)/.exec(endpoint);
    return { data: held ? null : view(tried ? Number(tried[1]) : null), failure: held ? failed : null, refresh: () => reading() };
  },
}));

const { default: PacePopover } = await import("./PacePopover");
const { SightProvider } = await import("./SightProvider");

afterEach(() => {
  cleanup();
  through.unreached = false;
  vi.unstubAllGlobals();
  held = false;
  pending = null;
  reading = () => {};
  unchosen = false;
  pace = 30;
  account = { name: "Acme", kind: "subscription", usedPercent: 42, throughPercent: 50 };
  age = { readAt: new Date().toISOString(), oldAt: new Date(Date.now() + 15 * 60_000).toISOString() };
});

async function opened() {
  render(<PacePopover productId="p1" />);
  fireEvent.click(screen.getByRole("button", { name: /a day/ }));
  return screen.findByRole("dialog", { name: "Pace" });
}

describe("PacePopover", () => {
  it("reads as accessible to axe, open and trying a pace, with the dates it moves (Q8)", async () => {
    await opened();
    await expectAccessible(document.body, "PacePopover open");
    fireEvent.click(screen.getByRole("button", { name: "Lower by $1.00" }));
    expect(await screen.findByRole("button", { name: "Use $29 a day" })).toBeTruthy();
    const moved = await screen.findByRole("list", { name: "Dates at $29 a day" });
    expect(moved.textContent).toContain("Fixture row");
    expect(moved.textContent).not.toContain("Second row");
    await expectAccessible(document.body, "PacePopover trying");
  });

  it("splits the last seven days against a week at the pace, and the account's week beside them (AFK-3595)", async () => {
    await opened();
    expect(screen.getByText("Counted over any seven days.")).toBeTruthy();
    expect(screen.getByText("$150 of $210 a week")).toBeTruthy();
    expect(screen.getByRole("img", { name: "$150 of $210 a week spent in the last 7 days" })).toBeTruthy();
    const figure = (term: string) => screen.getByText(term).nextElementSibling?.textContent;
    expect(figure("Dos and Verify")).toBe("$90");
    expect(figure("Explorations and roles")).toBe("$60");
    expect(figure("Left")).toBe("$60");
    expect(screen.getByText("42% used · 50% of the week gone")).toBeTruthy();
    // A tried pace is a what-if for what is left too.
    fireEvent.click(screen.getByRole("button", { name: "Raise by $1.00" }));
    await screen.findByRole("button", { name: "Use $31 a day" });
    expect(figure("Left")).toBe("$67");
    expect(await screen.findByText("No dates move at $31 a day.")).toBeTruthy();
  });

  it("says the dates' age once the kept schedule is past its backstop, and nothing while it is fresh (AFK-5094)", async () => {
    await opened();
    expect(screen.queryByText(/Not read for/)).toBeNull();
    cleanup();
    age = { readAt: new Date(Date.now() - 20 * 60_000).toISOString(), oldAt: new Date(Date.now() - 5 * 60_000).toISOString() };
    await opened();
    expect(screen.getByText("Not read for 20m: these dates are from the last reading, since a fresh one hasn't come back.")).toBeTruthy();
    await expectAccessible(document.body, "PacePopover with an old reading");
  });

  it("shows a quiet product's pace in cents, never the stepper's whole dollars (AFK-3282)", async () => {
    pace = 1.66;
    await opened();
    expect(screen.getByRole("status").textContent).toBe("$1.66 a day");
    expect(screen.getByText("$150 of $12 a week")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Raise by $0.05" }));
    expect(await screen.findByRole("button", { name: "Use $1.70 a day" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Keep $1.66" })).toBeTruthy();
  });

  const HELD = "At $0 a day no new Do starts, incidents included. Dos already running carry on.";
  /** What the popover reads at the pace it shows: the figure, whether Lower is off, and whether it says Dos are held. */
  const reading = () => ({
    figure: screen.getByRole("status").textContent,
    lowerOff: (screen.getByRole("button", { name: /^Lower by/ }) as HTMLButtonElement).disabled,
    held: screen.queryByText(HELD) !== null,
  });

  it("lowers a pace to $0, which holds every Do and is never No pace (AFK-11299)", async () => {
    pace = 0.02;
    await opened();
    const lower = screen.getByRole("button", { name: "Lower by $0.01" });
    fireEvent.click(lower);
    fireEvent.click(lower);
    expect(reading()).toEqual({ figure: "$0 a day", lowerOff: true, held: true });
    expect(screen.queryByText(/Working it out|No dates move|No pace/)).toBeNull();
    expect(await screen.findByRole("button", { name: "Use $0 a day" })).toBeTruthy();
    await expectAccessible(document.body, "PacePopover trying $0");
  });

  it("reads a chosen $0 pace as Dos held, with Run unpaced beside it (AFK-11299)", async () => {
    pace = 0;
    render(<PacePopover productId="p1" />);
    const button = screen.getByRole("button", { name: /^Dos held/ });
    expect(button.textContent).toBe("Dos held · $0 a day");
    fireEvent.click(button);
    await screen.findByRole("dialog", { name: "Pace" });
    expect(reading()).toEqual({ figure: "$0 a day", lowerOff: true, held: true });
    expect([screen.queryByRole("button", { name: "Run unpaced" }) !== null, screen.queryByRole("button", { name: /^Use / })]).toEqual([true, null]);
  });

  it("offers Use $0 a day where nothing is chosen and nothing was spent, not No pace (AFK-11299)", async () => {
    pace = 0;
    unchosen = true;
    render(<PacePopover productId="p1" />);
    fireEvent.click(screen.getByRole("button", { name: "No pace yet" }));
    await screen.findByRole("dialog", { name: "Pace" });
    expect(reading()).toEqual({ figure: "No pace", lowerOff: true, held: false });
    fireEvent.click(screen.getByRole("button", { name: "Raise by $1.00" }));
    fireEvent.click(screen.getByRole("button", { name: "Lower by $1.00" }));
    expect(reading()).toEqual({ figure: "$0 a day", lowerOff: true, held: true });
    expect(await screen.findByRole("button", { name: "Use $0 a day" })).toBeTruthy();
  });

  it("names the subscriptions' refill in the cell's place where the pool holds the starts (AFK-3149)", async () => {
    await opened();
    expect(screen.queryByText(/can spend about/)).toBeNull();
    for (let i = 0; i < 25; i++) fireEvent.click(screen.getByRole("button", { name: "Raise by $1.00" }));
    expect(await screen.findByText(/acme-cell, Fixture can spend about \$50 a day/)).toBeTruthy();
    for (let i = 0; i < 5; i++) fireEvent.click(screen.getByRole("button", { name: "Raise by $1.00" }));
    expect(await screen.findByText("Your subscriptions refill about $400 a day for every product on them: a higher pace changes nothing.")).toBeTruthy();
    expect(screen.queryByText(/can spend about/)).toBeNull();
  });
});

describe("PacePopover on a Kiro seat (AFK-6742)", () => {
  it("says how much of the month's credits the seat has used, and how far through the month it is", async () => {
    account = { name: "Studio seat", kind: "credits", usedPercent: 31.6, throughPercent: 40 };
    await opened();
    expect(screen.getByText("Studio seat's Kiro seat has used 32% of the month's credits")).toBeTruthy();
    expect(screen.getByText("40% of the month gone")).toBeTruthy();
  });
});

// AFK-2771: setting a pace is an Admin's of the product, as PUT …/pace's need says; anyone else tries one and sets none.
describe("PacePopover by role", () => {
  const as = (role: "viewer" | "member" | "admin") => ({ all: null, clients: {}, products: { p1: role } });
  async function tried(role: "viewer" | "member" | "admin") {
    render(
      <SightProvider sight={as(role)}>
        <PacePopover productId="p1" />
      </SightProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: /a day/ }));
    await screen.findByRole("dialog", { name: "Pace" });
    fireEvent.click(screen.getByRole("button", { name: "Raise by $1.00" }));
  }

  it("ends a try once the button holding it goes, as the pace changes place (AFK-9831)", async () => {
    const onTrying = vi.fn();
    const { unmount } = render(<PacePopover productId="p1" onTrying={onTrying} />);
    fireEvent.click(screen.getByRole("button", { name: /a day/ }));
    fireEvent.click(await screen.findByRole("button", { name: "Raise by $1.00" }));
    expect(onTrying).toHaveBeenLastCalledWith(31);
    unmount();
    expect(onTrying).toHaveBeenLastCalledWith(null);
  });

  it("lets the product's Admin use a tried pace", async () => {
    await tried("admin");
    expect(await screen.findByRole("button", { name: "Use $31 a day" })).toBeTruthy();
  });

  it.each([
    ["Use $31 a day", true],
    ["Run unpaced", false],
  ])("unlocks %s and says so in afk's words, inside the popover, when the pace never reaches afk (AFK-4706, AFK-11246)", async (name, trying) => {
    if (trying) await tried("admin");
    else {
      render(
        <SightProvider sight={as("admin")}>
          <PacePopover productId="p1" />
        </SightProvider>,
      );
      fireEvent.click(screen.getByRole("button", { name: /a day/ }));
    }
    through.unreached = true;
    const said = vi.fn();
    vi.stubGlobal("alert", said);
    fireEvent.click(await screen.findByRole("button", { name }));
    const line = await screen.findByRole("alert");
    expect(line.textContent).toBe("Couldn't set the pace: afk couldn't be reached.");
    expect(screen.getByRole("dialog", { name: "Pace" }).contains(line)).toBe(true);
    await vi.waitFor(() => expect((screen.getByRole("button", { name }) as HTMLButtonElement).disabled).toBe(false));
    expect(said).not.toHaveBeenCalled();
  });

  it.each(["viewer", "member"] as const)("lets a %s try a pace and set none", async (role) => {
    await tried(role);
    expect(await screen.findByText("No dates move at $31 a day.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^Use / })).toBeNull();
    expect(screen.getByText(/An Admin of this product sets it\./)).toBeTruthy();
  });

  // AFK-4708: until the pace answers, the button reads Loading… and the popover claims no pace and nothing to move.
  it("reads Loading… before the pace answers, never No pace yet or Nothing is placed to move.", async () => {
    held = true;
    render(<PacePopover productId="p1" />);
    const button = screen.getByRole("button", { name: /Loading…/ });
    expect(button.textContent).not.toContain("No pace yet");
    fireEvent.click(button);
    const dialog = await screen.findByRole("dialog", { name: "Pace" });
    expect(dialog.textContent).toContain("Loading…");
    expect(dialog.textContent).not.toMatch(/No pace|Nothing is placed to move\./);
    expect((screen.getByRole("button", { name: /^Raise by/ }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("says the pace couldn't be read where its first read failed, not Loading…", async () => {
    held = true;
    failed = "afk answered 504: upstream request timeout. It may still go through.";
    render(<PacePopover productId="p1" />);
    // The trigger names itself plainly; the failure stands beside it, in the popover, never inside the control.
    const button = screen.getByRole("button", { name: "Pace" });
    expect(button.textContent).not.toMatch(/Loading…|No pace/);
    fireEvent.click(button);
    expect(await screen.findByText("The pace couldn't be read. afk answered 504: upstream request timeout. It may still go through.")).toBeTruthy();
    const dialog = screen.getByRole("dialog", { name: "Pace" });
    expect(dialog.textContent).not.toMatch(/Loading…|No pace/);
    expect(dialog.querySelector("output")!.textContent).toBe("—");
    expect((screen.getByRole("button", { name: /^Raise by/ }) as HTMLButtonElement).disabled).toBe(true);
    failed = null;
  });
});

// AFK-10591. Each press that sets the pace turns to the act's own word while
// its write is out, locked but keeping focus, as the UX standard's *A press
// says what it is doing until afk answers* has it.
describe("a PacePopover press while its write is out (AFK-10591)", () => {
  let answer = () => {};
  const hold = () => {
    pending = new Promise((resolve) => (answer = resolve));
  };
  async function press(name: string, word: string) {
    const button = await screen.findByRole("button", { name });
    // The popover puts focus in itself as it opens; the press takes it from there.
    await waitFor(() => expect(screen.getByRole("dialog", { name: "Pace" }).contains(document.activeElement)).toBe(true));
    // Pressed by keyboard: Enter on the focused button, then the click a browser fires for it, which jsdom doesn't.
    button.focus();
    await act(async () => {
      fireEvent.keyDown(button, { key: "Enter" });
      fireEvent.click(button);
      fireEvent.keyUp(button, { key: "Enter" });
    });
    expect(button.textContent).toBe(word);
    expect(button.getAttribute("aria-disabled")).toBe("true");
    expect(document.activeElement).toBe(button);
    await expectAccessible(document.body, `PacePopover ${word}`);
    await act(async () => answer());
  }

  it("reads Running unpaced… on Run unpaced", async () => {
    hold();
    await opened();
    await press("Run unpaced", "Running unpaced…");
  });

  it("reads Using… on Use at a tried pace", async () => {
    hold();
    await opened();
    fireEvent.click(screen.getByRole("button", { name: "Raise by $1.00" }));
    await press("Use $31 a day", "Using…");
  });

  it("keeps Using… until afk answers, then closes on the pace afk took (AFK-11246)", async () => {
    hold();
    await opened();
    fireEvent.click(screen.getByRole("button", { name: "Raise by $1.00" }));
    fireEvent.click(await screen.findByRole("button", { name: "Use $31 a day" }));
    expect(screen.getByRole("button", { name: "Using…" })).toBeTruthy();
    await act(async () => answer());
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Pace" })).toBeNull());
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("reads Using… on Use at the last seven days' pace, where none is chosen", async () => {
    hold();
    unchosen = true;
    await opened();
    await press("Use $30 a day", "Using…");
  });
});

// AFK-11892. Using… stands past the write's answer until the pace is read back.
it("keeps Using… until the read after the write lands, then closes on the new pace (AFK-11892)", async () => {
  let land = () => {};
  reading = () => new Promise<void>((resolve) => (land = resolve));
  await opened();
  fireEvent.click(screen.getByRole("button", { name: "Raise by $1.00" }));
  const use = await screen.findByRole("button", { name: "Use $31 a day" });
  await act(async () => fireEvent.click(use));
  // The write has answered; its read is out.
  expect(use.textContent).toBe("Using…");
  expect(use.getAttribute("aria-disabled")).toBe("true");
  expect(screen.getByRole("dialog", { name: "Pace" })).toBeTruthy();
  await act(async () => {
    pace = 31;
    land();
  });
  await waitFor(() => expect(screen.queryByRole("dialog", { name: "Pace" })).toBeNull());
  expect(screen.queryByRole("button", { name: "Using…" })).toBeNull();
  expect(screen.getByRole("button", { name: /a day/ }).textContent).toContain("$31 a day");
});
