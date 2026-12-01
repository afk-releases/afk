// @vitest-environment jsdom
//
// AFK-4953: Activity's right-hand region for a landing, as the design's
// `activity` board draws it, from a view as `GET /api/landings/[id]` answers.

import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { LandingGraphStep, LandingView } from "@/lib/domain/chrome-status";
import { expectAccessible } from "./test-a11y";
import { expectHere } from "./test-link-marks";

vi.mock("next/link", () => ({ default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => <a href={href} {...rest}>{children}</a> }));

const { RegionBody } = await import("./LandingRegion");

afterEach(cleanup);

const NOW = Date.parse("2026-11-05T10:00:00.000Z");
const ago = (s: number) => new Date(NOW - s * 1000).toISOString();

const step = (id: string, over: Partial<LandingGraphStep> = {}): LandingGraphStep => {
  const check = id.startsWith("check:") || id.startsWith("every:");
  return {
    id,
    label: id.replace(/^(check|every):/, "").replace(/#(\d)/, " $1 of 2"),
    stage: id === "rebase" ? "rebase" : id.startsWith("every:") ? "every" : check ? "checks" : "main",
    group: id.startsWith("every:") ? "every" : id.includes("#") ? id.replace(/#\d$/, "") : null,
    state: "passed",
    detail: null,
    startedAt: ago(300),
    ms: 40_000,
    waitingSince: null,
    waitedMs: null,
    usualMs: null,
    needs: [],
    ...over,
  };
};

const running = (over: Partial<LandingView> = {}): LandingView => ({
  id: "l1",
  productId: "p",
  pull: null,
  state: "running",
  repo: "afk",
  ref: "AFK-4627",
  title: "The cell-start alert misses starts",
  doSleeps: true,
  branch: "s/AFK-4627/hello-watch",
  headSha: "3e7a1c9aaaa",
  createdAt: ago(420),
  startedAt: ago(360),
  endedAt: null,
  landedSha: null,
  verifyRound: 1,
  queue: null,
  done: 9,
  total: 14,
  leftMs: 240_000,
  waitingForRoom: 0,
  steps: [
    step("rebase", { ms: 6000 }),
    ...["secrets", "tests", "dependencies", "long-files", "shape"].map((n) => step(`every:${n}`)),
    step("check:types"),
    step("check:pool", { state: "reused", startedAt: null, ms: null, detail: "reused from abc1234" }),
    step("check:guards", { needs: ["check:pool"] }),
    step("check:suite#1", { state: "running", startedAt: ago(290), ms: 1, usualMs: 360_000, needs: ["check:pool"] }),
    step("check:suite#2", { needs: ["check:pool"] }),
    step("check:reach"),
    step("fast-forward", { state: "pending", startedAt: null, ms: null }),
    step("push", { label: "Push to GitHub", state: "pending", startedAt: null, ms: null }),
  ],
  output: { step: "check:suite#1", text: "✓ src/lib/landing-words.test.ts", live: true },
  conflict: null,
  error: null,
  ...over,
});

const rows = (container: HTMLElement) => [...container.querySelectorAll("ul[aria-label=Steps] > li > button")].map((b) => b.getAttribute("data-row"));

describe("Activity's region for a landing's suite that says which test files it ran (AFK-11886)", () => {
  const suite = (selection: LandingGraphStep["selection"]) =>
    running({ steps: [step("rebase", { ms: 6000 }), step("check:suite", { state: "running", startedAt: ago(290), ms: 1, usualMs: 360_000, selection })], output: { step: "check:suite", text: "[afk] whole: 1,988 test files, since package.json (a package)", live: true } });

  it("words the list row `N of M files` or `all M files`, and the output's heading with the files it runs", () => {
    const { unmount } = render(<RegionBody view={suite({ selected: 1050, of: 1988, since: null })} now={NOW} asked={null} onSelect={() => {}} reason={null} />);
    expect(within(screen.getByRole("button", { name: /suite/ })).getByText("1,050 of 1,988 files")).toBeTruthy();
    unmount();
    render(<RegionBody view={suite({ selected: null, of: 1988, since: "package.json" })} now={NOW} asked={null} onSelect={() => {}} reason={null} />);
    expect(within(screen.getByRole("button", { name: /suite/ })).getByText("all 1,988 files")).toBeTruthy();
    expect(screen.getByText("Running all 1,988 test files, since the change touches package.json · 4m 50s of about 6m 0s")).toBeTruthy();
  });
});

describe("Activity's region for a landing", () => {
  it("draws the landing's state, count, branch, Open the landing, its steps as a list and the selected step's output", async () => {
    const { container } = render(<RegionBody view={running()} now={NOW} asked={null} onSelect={() => {}} reason={null} />);
    expect(screen.getByRole("heading", { level: 2, name: /Landing on afk · 6 min/ })).toBeTruthy();
    expect(screen.getByRole("link", { name: /Open the landing/ }).getAttribute("href")).toBe("/landings/l1");
    expectHere(screen.getByRole("link", { name: /Open the landing/ }));
    expect(screen.getByText("9 of 14 done · about 4 min left")).toBeTruthy();
    expect(screen.getByText("s/AFK-4627/hello-watch · 3e7a1c9")).toBeTruthy();
    // A check that others need first, what needs it under it, then the rest in the file's order.
    expect(rows(container)).toEqual(["rebase", "every", "check:pool", "check:guards", "check:suite", "check:types", "check:reach", "fast-forward", "push"]);
    // The output under the list: the selected shard's, which opens its group.
    expect(screen.getByText("running · 4m 50s of about 6m 0s")).toBeTruthy();
    expect(screen.getByText(/landing-words\.test\.ts/)).toBeTruthy();
    expect(screen.getByRole("button", { name: /suite/, expanded: true })).toBeTruthy();
    expect(container.querySelector('[data-row="check:suite#1"]')!.getAttribute("aria-pressed")).toBe("true");
    await expectAccessible(container, "LandingRegion running");
  });

  it("folds Every landing to one row that opens on a press, and selects a step on a press", () => {
    const onSelect = vi.fn();
    render(<RegionBody view={running()} now={NOW} asked={null} onSelect={onSelect} reason={null} />);
    const every = screen.getByRole("button", { name: /Every landing/ });
    expect(every.getAttribute("aria-expanded")).toBe("false");
    expect(within(every).getByText("5 passed")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /secrets/ })).toBeNull();
    fireEvent.click(every);
    expect(every.getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(screen.getByRole("button", { name: /secrets/ }));
    expect(onSelect).toHaveBeenCalledWith("every:secrets");
    fireEvent.click(screen.getByRole("button", { name: /guards/ }));
    expect(onSelect).toHaveBeenCalledWith("check:guards");
  });

  it("drops the pane's Ahead of it, Behind it, This landing and Last 7 days", () => {
    render(<RegionBody view={running()} now={NOW} asked={null} onSelect={() => {}} reason={null} />);
    for (const gone of [/Ahead of it/, /Behind it/, /This landing/, /Last 7 days/]) expect(screen.queryByText(gone)).toBeNull();
  });

  it("counts only the shard that failed where the other was stopped waiting for room, and says when the Do wakes", async () => {
    const steps = running().steps.map((s) =>
      s.id === "check:suite#1"
        ? { ...s, state: "failed" as const, ms: 120_000 }
        : s.id === "check:suite#2"
          ? { ...s, state: "not_run" as const, startedAt: null, ms: null, detail: "stopped: another check failed first", waitingSince: ago(300), waitedMs: 120_000 }
          : s.stage === "main"
            ? { ...s, state: "not_run" as const }
            : s,
    );
    const view = running({ state: "failed", endedAt: ago(0), steps, output: { step: "check:suite#1", text: "FAIL src/lib/inbox.test.ts", live: false } });
    const { container } = render(<RegionBody view={view} now={NOW} asked={null} onSelect={() => {}} reason={null} heldBy={["AFK-12"]} />);
    expect(screen.getByRole("heading", { level: 2, name: /Failed on afk: suite 1 of 2/ })).toBeTruthy();
    expect(within(screen.getByRole("button", { name: /suite/, expanded: true })).getByText("1 failed")).toBeTruthy();
    expect(within(container.querySelector<HTMLElement>('[data-row="check:suite#2"]')!).getByText("not run")).toBeTruthy();
    expect(screen.getByText("The Do wakes with this output once AFK-12 closes.")).toBeTruthy();
    expect(screen.queryByText(/when a slot is free/)).toBeNull();
    await expectAccessible(container, "LandingRegion failed");
  });

  it("lists a queued landing's lander steps alone, with the landings ahead", () => {
    const view = running({
      state: "queued",
      startedAt: null,
      queue: { ahead: [{ id: "a", ref: "AFK-4494", title: null, state: "running" }], startsInMs: 240_000 },
      steps: running().steps.filter((s) => s.stage !== "checks").map((s) => ({ ...s, state: "pending" as const, startedAt: null, ms: null })),
      output: null,
    });
    render(<RegionBody view={view} now={NOW} asked={null} onSelect={() => {}} reason={null} />);
    expect(screen.getByRole("heading", { level: 2, name: /Next on afk/ })).toBeTruthy();
    expect(screen.getByText("Checks show here once the landing starts.")).toBeTruthy();
    expect(screen.getByText("Each step's output shows here once the step starts.")).toBeTruthy();
  });
});
