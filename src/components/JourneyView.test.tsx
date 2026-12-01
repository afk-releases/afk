// @vitest-environment jsdom
//
// AFK-1856. A journey's page: its why, roles and test, the todos that changed
// it and the acceptances against it, with Retire drawn only where the route
// manifest's need for it is met. It reads as accessible to axe (Q8).
// AFK-1861: its newest recording plays with a tick per step, its steps are
// the clip's chapters, and a newer recording's state shows above it.
// AFK-1862: Redirect at a step sits beside Retire, and people's redirects
// are listed with their acceptances.

import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { JourneyPagePayload } from "@/lib/domain/journeys";
import { stepLines } from "@/lib/replay-step-words";
import { expectAccessible } from "./test-a11y";

const accepted: JourneyPagePayload = {
  recordingsKept: 5,
  productName: "fixture",
  productSlug: "fixture",
  ref: "FIX-12",
  title: "Prices changed from a phone reach the till",
  roles: ["Manager", "Server"],
  why: "A manager changes a price mid-service and the till charges it next round.",
  standing: { kind: "accepted", at: new Date("2026-10-21T08:00:00.000").toISOString() },
  declared: { repo: "app", test: { file: "e2e/prices.spec.ts", name: "prices reach the till" }, surfaces: [{ kind: "browser", name: "Phone" }] },
  changes: [{ ref: "FIX-13", title: "The size sheet shows the band", closedAt: new Date("2026-10-20T08:00:00.000").toISOString(), inFlight: false }],
  acceptances: [{ version: "0.1.598", recording: null, at: new Date("2026-10-21T08:00:00.000").toISOString(), by: "Avery Quinn" }],
  runs: [
    { todoRef: "FIX-13", result: "flaky", sha: "abcdef1234567", check: "e2e", at: new Date("2026-10-20T08:00:00.000").toISOString(), landed: true },
    { todoRef: null, result: "failed", sha: "0123456789abc", check: "e2e", at: new Date("2026-10-19T08:00:00.000").toISOString(), landed: false },
  ],
  retried: true,
  fix: "FIX-15",
  steps: ["Phone: the manager starts a deal for tonight", "Till: the bill charges the deal"],
  recording: null,
  pending: null,
  review: null,
  redirects: [],
  replays: [],
  replayFailed: null,
};

const recorded: JourneyPagePayload = {
  ...accepted,
  recording: {
    id: "r1",
    state: "recorded",
    reasons: ["its test changed (e2e/prices.spec.ts)"],
    sha: "1234567890abcdef",
    at: new Date("2026-10-21T07:40:00.000").toISOString(),
    durationMs: 32_000,
    steps: [
      { title: "Phone: the manager starts Hells 2 for £12", offsetMs: 0 },
      { title: "Till: Sam rings two pints", offsetMs: 7_000 },
    ],
    failedStep: null,
    error: null,
    clip: "/api/products/p1/journeys/FIX-12/recordings/r1",
    terminal: null,
    http: null,
  },
  pending: {
    id: "r2",
    state: "failed",
    reasons: ["FIX-14 landed"],
    sha: "fedcba0987654321",
    at: new Date("2026-10-22T07:40:00.000").toISOString(),
    durationMs: null,
    steps: [],
    failedStep: "2. Till: Sam rings two pints",
    error: "expect(locator).toBeVisible() failed",
    clip: null,
    terminal: null,
    http: null,
  },
  review: { recording: "r1", marks: [null, null], accepted: null, since: [], answered: null, redirectTo: "exploration" },
  redirects: [
    {
      step: 2,
      stepTitle: "Till: Sam rings two pints",
      words: "The bill should show the deal's price too.",
      sha: "1234567890abcdef",
      sentTo: "exploration",
      session: { id: "s1", href: "/explorations?session=s1" },
      at: new Date("2026-10-22T09:00:00.000").toISOString(),
      by: "Avery Quinn",
    },
  ],
};

const building: JourneyPagePayload = {
  ...accepted,
  ref: "FIX-10",
  title: "A guest orders and pays from their table",
  standing: { kind: "being_built" },
  declared: null,
  changes: [{ ref: "FIX-11", title: "Build the guest's order", closedAt: null, inFlight: true }],
  acceptances: [],
  runs: [],
  retried: false,
  fix: null,
  steps: null,
};

let shown = accepted;
let writes = true;
const sent: string[] = [];
/** Where set, a write waits on it, so a test reads the press while the write is out. */
let held: Promise<void> | null = null;
/** What a write answers, and the read a press starts after it, which a test may hold. */
const took = { ok: true, status: 200, data: {} };
let answered: object = took;
let reread: () => Promise<unknown> = () => Promise.resolve();

vi.mock("@/lib/client-data", async (actual) => ({
  ...(await actual<typeof import("@/lib/client-data")>()),
  useDetail: () => ({ data: shown, missing: false, refresh: () => reread() }),
  useCompactViewport: () => false,
}));
vi.mock("next/navigation", () => ({
  usePathname: () => "/p/fixture/journeys/FIX-12",
  useSearchParams: () => new URLSearchParams(),
  useRouter: () => ({ push: () => {}, replace: () => {} }),
}));
vi.mock("./PageHeader", () => ({
  default: ({ title, meta, controls }: { title: string; meta?: React.ReactNode; controls?: React.ReactNode }) => (
    <header>
      <h1>{title}</h1>
      {meta}
      {controls}
    </header>
  ),
}));
vi.mock("./useWrite", () => ({
  useWrite: (method: string, url: string) =>
    writes
      ? async () => {
          sent.push(`${method} ${url}`);
          await held;
          return answered;
        }
      : null,
}));

afterEach(() => {
  cleanup();
  shown = accepted;
  writes = true;
  sent.length = 0;
  held = null;
  answered = took;
  reread = () => Promise.resolve();
  vi.restoreAllMocks();
});

const { default: JourneyView } = await import("./JourneyView");
const { RefPrefixProvider } = await import("./RefPrefixProvider");

describe("a journey's page", () => {
  it("shows its why, roles, test, what changed it and who accepted it", async () => {
    render(
      <RefPrefixProvider seed={["FIX"]}>
        <JourneyView productId="p1" productSlug="fixture" refId="FIX-12" />
      </RefPrefixProvider>,
    );
    expect(screen.getByText(accepted.why)).toBeTruthy();
    expect(screen.getByText("e2e/prices.spec.ts › prices reach the till")).toBeTruthy();
    expect(screen.getByText("The size sheet shows the band")).toBeTruthy();
    expect(screen.getByText("Avery Quinn accepted it")).toBeTruthy();
    expect(screen.getByText("Accepted 21 Oct")).toBeTruthy();
    expect(screen.getByText(/Passed on a retry in e2e/)).toBeTruthy();
    expect(screen.getByText(/Failed in e2e, and the landing didn't land/)).toBeTruthy();
    // Its steps, read from its newest run on main, and the todo that fixes its flake (AFK-3504).
    const steps = screen.getByRole("list", { name: "Steps" });
    expect([...steps.querySelectorAll("li")].map((li) => li.textContent)).toEqual(["1Phone: the manager starts a deal for tonight", "2Till: the bill charges the deal"]);
    // Each ref in a sentence is the prose pill (AFK-3575): the fix's, and the landing a run was at.
    const pills = [...document.querySelectorAll("a.ref-pill")];
    expect(pills.map((a) => [a.parentElement!.parentElement!.textContent, a.getAttribute("href")])).toEqual([
      ["· passed on a retry, FIX-15 fixes it", "/todos/FIX-15"],
      ["At FIX-13's landingPassed on a retry in e2e · abcdef1", "/todos/FIX-13"],
    ]);
    await expectAccessible(document.body, "JourneyView");
  });

  it("shows a journey being built with no recording, steps once its test runs, and nothing declared", async () => {
    shown = building;
    render(<JourneyView productId="p1" productSlug="fixture" refId="FIX-10" />);
    expect(screen.getByText("No recording yet")).toBeTruthy();
    expect(screen.getByText(/The test is in the repo but switched off/)).toBeTruthy();
    expect(screen.getByText("Shown once the test runs: these are the named steps in the test.")).toBeTruthy();
    expect(screen.getAllByText("Not declared on main").length).toBe(2);
    expect(screen.getByText("in flight")).toBeTruthy();
    await expectAccessible(document.body, "JourneyView");
  });

  it("plays its newest recording with a tick per step, its steps as chapters, and a newer failure above it", async () => {
    shown = recorded;
    const { container } = render(<JourneyView productId="p1" productSlug="fixture" refId="FIX-12" />);
    expect(container.querySelector("video")?.getAttribute("src")).toMatch(/^\/api\/products\/p1\/journeys\/FIX-12\/recordings\/r1/);
    expect(screen.queryByText("No recording yet")).toBeNull();
    expect(screen.getByText(/Recorded 21 Oct at/).textContent).toBe("Recorded 21 Oct at 1234567, after its test changed (e2e/prices.spec.ts)");
    expect(screen.getByRole("button", { name: /Till: Sam rings two pints/ }).textContent).toContain("0:07");
    expect(screen.getByRole("status").textContent).toMatch(/Recording at fedcba0 failed at step 2\. Till: Sam rings two pints/);
    expect(screen.getByText("expect(locator).toBeVisible() failed")).toBeTruthy();
    await expectAccessible(document.body, "JourneyView");
  });

  it("lists its replays among its runs, and a failed newest one in place of its standing (AFK-1867)", async () => {
    shown = {
      ...accepted,
      replays: [
        { place: "stg", sha: "9876543210fedcba", state: "failed", failedStep: "2. Till: the bill charges the deal", error: "it charged the full price", at: new Date("2026-10-22T07:12:00.000").toISOString(), steps: null },
        { place: "a copy pinned to 1234567", sha: "1234567890abcdef", state: "passed", failedStep: null, error: null, at: new Date("2026-10-21T07:12:00.000").toISOString(), steps: null },
      ],
      replayFailed: { place: "stg", step: 2 },
    };
    render(<JourneyView productId="p1" productSlug="fixture" refId="FIX-12" />);
    expect(screen.getByText("Failed on stg at step 2")).toBeTruthy();
    expect(screen.queryByText("Accepted 21 Oct")).toBeNull();
    expect(screen.getByText("Replayed on stg")).toBeTruthy();
    expect(screen.getByText(/Failed at step 2\. Till: the bill charges the deal/)).toBeTruthy();
    expect(screen.getByText("Replayed on a copy pinned to 1234567")).toBeTruthy();
    await expectAccessible(document.body, "JourneyView");
  });

  it("lists its newest replay's step times beside the target, the one over it marked (AFK-4637)", async () => {
    shown = {
      ...accepted,
      replays: [
        {
          place: "a copy pinned to 1234567",
          sha: "1234567890abcdef",
          state: "passed",
          failedStep: null,
          error: null,
          at: new Date("2026-10-22T07:12:00.000").toISOString(),
          steps: stepLines(
            [
              { title: "Till: Sam rings two pints", ms: 800, waiting: false },
              { title: "Till: the bill charges the deal", ms: 3400, waiting: false },
              { title: "Till: the card reader answers", ms: 12_000, waiting: true },
            ],
            2000,
            [2],
          ),
        },
      ],
    };
    render(<JourneyView productId="p1" productSlug="fixture" refId="FIX-12" />);
    const items = within(screen.getByRole("list", { name: "Step times" })).getAllByRole("listitem").map((li) => li.textContent);
    expect(items).toEqual([
      "2. Till: the bill charges the deal3.4 s, over the 2 s target",
      "1. Till: Sam rings two pints0.8 s of 2 s",
      "3. Till: the card reader answers12 s, waits on work, so not judged",
    ]);
    expect(screen.getByText("3.4 s, over the 2 s target").className).toContain("text-destructive");
    await expectAccessible(document.body, "JourneyView");
  });

  it("says a round's lost attempt is the infrastructure's, not a failure of the journey (AFK-5510)", () => {
    shown = {
      ...accepted,
      replays: [{ place: "Fixture's staging", sha: "9876543210fedcba", state: "failed", failedStep: null, error: "its replay didn't come back from its cell", lost: true, at: new Date("2026-10-22T07:12:00.000").toISOString(), steps: null }],
      replayFailed: null,
    };
    render(<JourneyView productId="p1" productSlug="fixture" refId="FIX-12" />);
    expect(screen.getByText("Replayed on Fixture's staging")).toBeTruthy();
    expect(screen.getByText(/Lost by the infrastructure, so it runs again/)).toBeTruthy();
    expect(screen.queryByText(/before the first step/)).toBeNull();
  });

  it("lists a redirect beside the acceptances, with the exploration it started", () => {
    shown = recorded;
    render(<JourneyView productId="p1" productSlug="fixture" refId="FIX-12" />);
    expect(screen.getByText("Avery Quinn redirected it at step 2")).toBeTruthy();
    expect(screen.getByText("The bill should show the deal's price too.")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Started an exploration" }).getAttribute("href")).toBe("/explorations?session=s1");
  });

  it("redirects it at a step of its recording, starting an exploration where the product manager is off", async () => {
    shown = recorded;
    render(<JourneyView productId="p1" productSlug="fixture" refId="FIX-12" />);
    fireEvent.click(screen.getByRole("button", { name: "Redirect…" }));
    const sheet = await screen.findByRole("dialog");
    await act(async () => {
      fireEvent.click(screen.getByRole("combobox", { name: "Which step" }));
    });
    const option = await screen.findByRole("option", { name: "At step 2" });
    // Base UI's select picks an option on the pointer's press and release, not a bare click.
    await act(async () => {
      fireEvent.pointerDown(option, { pointerType: "mouse" });
      fireEvent.mouseDown(option);
      fireEvent.pointerUp(option, { pointerType: "mouse" });
      fireEvent.mouseUp(option);
      fireEvent.click(option);
    });
    expect(sheet.textContent).toContain("Till: Sam rings two pints");
    fireEvent.change(screen.getByRole("textbox", { name: "What should change" }), { target: { value: "Show the deal's price" } });
    fireEvent.click(screen.getByRole("button", { name: "Start an exploration" }));
    await vi.waitFor(() => expect(sent).toEqual(["POST /api/products/p1/journeys/FIX-12/redirect"]));
  });

  it("draws no Redirect without a recording to redirect at", () => {
    render(<JourneyView productId="p1" productSlug="fixture" refId="FIX-12" />);
    expect(screen.queryByRole("button", { name: "Redirect…" })).toBeNull();
  });

  it("says a changed journey waits to be recorded again", () => {
    shown = { ...accepted, pending: { ...recorded.pending!, state: "waiting", sha: null, failedStep: null, error: null } };
    render(<JourneyView productId="p1" productSlug="fixture" refId="FIX-12" />);
    expect(screen.getByRole("status").textContent).toBe("Changed since: recorded again once nothing naming it is being built or verified (FIX-14 landed)");
    expect(screen.getByText("No recording yet")).toBeTruthy();
  });

  it("captions a first recording as the first, reasons stored before AFK-3732 included", () => {
    shown = { ...recorded, pending: null, recording: { ...recorded.recording!, reasons: ["it has never been recorded"] } };
    render(<JourneyView productId="p1" productSlug="fixture" refId="FIX-12" />);
    expect(screen.getByText(/Recorded 21 Oct at/).textContent).toBe("Recorded 21 Oct at 1234567, for the first time");
  });

  it("draws no waiting line for a journey never recorded, beside its empty recording (AFK-3732)", () => {
    shown = { ...accepted, pending: { ...recorded.pending!, state: "waiting", reasons: ["it has never been recorded"], sha: null, failedStep: null, error: null } };
    render(<JourneyView productId="p1" productSlug="fixture" refId="FIX-12" />);
    expect(screen.queryByRole("status")).toBeNull();
    expect(screen.getByText("No recording yet")).toBeTruthy();
  });

  it("retires it on a confirm, through the route's own sender", async () => {
    render(<JourneyView productId="p1" productSlug="fixture" refId="FIX-12" />);
    fireEvent.click(screen.getByRole("button", { name: "Retire…" }));
    await screen.findByRole("dialog", { name: "Retire this journey?" });
    fireEvent.click(screen.getByRole("button", { name: "Retire it" }));
    await vi.waitFor(() => expect(sent).toEqual(["POST /api/products/p1/journeys/FIX-12/retire"]));
  });

  it("reads Retiring… on Retire it while the write is out, locked with focus kept (AFK-9850)", async () => {
    let answer = () => {};
    held = new Promise((resolve) => (answer = resolve));
    render(<JourneyView productId="p1" productSlug="fixture" refId="FIX-12" />);
    fireEvent.click(screen.getByRole("button", { name: "Retire…" }));
    await screen.findByRole("dialog", { name: "Retire this journey?" });
    const press = screen.getByRole("button", { name: "Retire it" });
    // The dialog puts focus in itself as it opens; the press takes it from there.
    await vi.waitFor(() => expect(screen.getByRole("dialog").contains(document.activeElement)).toBe(true));
    // Pressed by keyboard: Enter on the focused button, then the click a browser fires for it, which jsdom doesn't.
    press.focus();
    fireEvent.keyDown(press, { key: "Enter" });
    fireEvent.click(press);
    fireEvent.keyUp(press, { key: "Enter" });
    await vi.waitFor(() => expect(press.textContent).toBe("Retiring…"));
    expect(press.getAttribute("aria-disabled")).toBe("true");
    expect(document.activeElement).toBe(press);
    await expectAccessible(document.body, "JourneyView retiring");
    answer();
    await vi.waitFor(() => expect(sent).toEqual(["POST /api/products/p1/journeys/FIX-12/retire"]));
  });

  // AFK-11246. A refused retire reads inside the dialog as role="alert",
  // never the browser's alert(); Retiring… stands until the page's read after it lands.
  it("reads a retire afk never got inside the dialog (AFK-11246)", async () => {
    answered = { ok: false, status: 0, data: {}, line: "afk couldn't be reached." };
    const alert = vi.spyOn(window, "alert").mockImplementation(() => {});
    render(<JourneyView productId="p1" productSlug="fixture" refId="FIX-12" />);
    fireEvent.click(screen.getByRole("button", { name: "Retire…" }));
    const dialog = await screen.findByRole("dialog", { name: "Retire this journey?" });
    fireEvent.click(screen.getByRole("button", { name: "Retire it" }));
    const line = await screen.findByRole("alert");
    expect({ line: line.textContent, inDialog: dialog.contains(line), alerted: alert.mock.calls.length }).toEqual({ line: "afk couldn't be reached.", inDialog: true, alerted: 0 });
    expect(screen.getByRole("button", { name: "Retire it" })).toBeTruthy();
  });

  it("reads Retiring… until the page has read the journey back (AFK-11246)", async () => {
    let landed = () => {};
    reread = () => new Promise<void>((r) => (landed = r));
    render(<JourneyView productId="p1" productSlug="fixture" refId="FIX-12" />);
    fireEvent.click(screen.getByRole("button", { name: "Retire…" }));
    await screen.findByRole("dialog", { name: "Retire this journey?" });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Retire it" })));
    expect(screen.getByRole("button", { name: "Retiring…" })).toBeTruthy();
    await act(async () => landed());
    await vi.waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("draws no Retire where the need isn't met, nor on a journey already retired", () => {
    writes = false;
    render(<JourneyView productId="p1" productSlug="fixture" refId="FIX-12" />);
    expect(screen.queryByRole("button", { name: "Retire…" })).toBeNull();
    cleanup();
    writes = true;
    shown = { ...accepted, standing: { kind: "retired", at: new Date("2026-10-22T08:00:00.000").toISOString() } };
    render(<JourneyView productId="p1" productSlug="fixture" refId="FIX-12" />);
    expect(screen.queryByRole("button", { name: "Retire…" })).toBeNull();
  });
});
