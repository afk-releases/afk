// @vitest-environment jsdom
//
// AFK-4952: a landing's own page from `lg` up, in the states the design's
// page boards draw, drawn from a view as `GET /api/landings/[id]` answers it;
// and below `lg` (AFK-4953), its list and a step's output screen.

import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { LandingGraphStep, LandingView } from "@/lib/domain/chrome-status";
import { expectAccessible } from "./test-a11y";

vi.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(window.location.search),
  useRouter: () => ({ back: vi.fn(), push: vi.fn(), replace: vi.fn() }),
  usePathname: () => "/landings/l1",
}));
vi.mock("next/link", () => ({ default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => <a href={href} {...rest}>{children}</a> }));

const { LandingBody } = await import("./LandingPage");

afterEach(cleanup);

const NOW = Date.parse("2026-11-05T10:00:00.000Z");
const ago = (s: number) => new Date(NOW - s * 1000).toISOString();

const step = (id: string, over: Partial<LandingGraphStep> = {}): LandingGraphStep => {
  const check = id.startsWith("check:") || id.startsWith("every:");
  return {
    id,
    label: id.replace(/^(check|every):/, "").replace(/#(\d)/, " $1 of 4"),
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

const EVERY = ["secrets", "tests", "dependencies", "long-files", "shape", "code-health"].map((n) => step(`every:${n}`));

const running = (over: Partial<LandingView> = {}): LandingView => ({
  id: "l1",
  productId: "p",
  pull: null,
  state: "running",
  repo: "afk",
  ref: "AFK-4180",
  title: "afk's typecheck keeps its heap ahead of tsc's need",
  doSleeps: true,
  branch: "s/AFK-4180/tsc-heap",
  headSha: "b8eb530aaaa",
  createdAt: ago(600),
  startedAt: ago(540),
  endedAt: null,
  landedSha: null,
  verifyRound: 2,
  queue: null,
  done: 9,
  total: 15,
  leftMs: null,
  waitingForRoom: 1,
  steps: [
    step("rebase", { ms: 7000 }),
    ...EVERY,
    step("check:pool"),
    step("check:types", { state: "running", startedAt: ago(223), ms: 1, usualMs: 450_000 }),
    step("check:suite#1", { state: "running", startedAt: ago(100), ms: 1, needs: ["check:pool"] }),
    step("check:suite#2", { state: "room", startedAt: null, ms: null, waitingSince: ago(420), needs: ["check:pool"] }),
    step("check:e2e", { state: "need", startedAt: null, ms: null, needs: ["check:suite#1", "check:suite#2"], detail: "waiting for suite" }),
    step("fast-forward", { state: "pending", startedAt: null, ms: null }),
    step("push", { label: "Push to GitHub", state: "pending", startedAt: null, ms: null }),
    step("restart", { label: "Restart afk-integration", state: "pending", startedAt: null, ms: null }),
  ],
  output: { step: "check:types", text: "[afk] check:\n ✓ src/lib/checks.test.ts", live: true },
  conflict: null,
  error: null,
  ...over,
});

describe("a landing's page", () => {
  it("draws code-health as the sixth member of Every landing, which takes a sharded check's 192 px so the name reads whole beside its bar and time (AFK-10365)", () => {
    const view = running({ steps: [step("rebase", { ms: 7000 }), ...EVERY.slice(0, 5), step("every:code-health", { state: "running", startedAt: ago(4), ms: 1 }), step("fast-forward", { state: "pending", startedAt: null, ms: null })] });
    render(<LandingBody view={view} now={NOW} asked={null} onSelect={vi.fn()} />);
    const group = screen.getByText("Every landing").closest("div")!;
    expect(group.className).toContain("w-48");
    expect(within(group).getAllByRole("button").map((b) => b.getAttribute("data-node"))).toEqual(EVERY.map((s) => s.id));
    const health = within(group).getByRole("button", { name: /code-health/ });
    expect(within(health).getByText("code-health").className).toContain("truncate");
    expect(within(health).getByText("4s")).toBeTruthy();
  });

  it("draws a running landing: the band, the graph's stages and box, a check waiting for room, and the output under it", async () => {
    const onSelect = vi.fn();
    const { container } = render(<LandingBody view={running()} now={NOW} asked={null} onSelect={onSelect} />);
    expect(screen.getByRole("heading", { level: 2, name: /Running · 9 min/ })).toBeTruthy();
    expect(screen.getByText(/9 of 15 done · 1 check waiting for room in the cell/)).toBeTruthy();
    expect(screen.getByText(/Verify passed, round 2/)).toBeTruthy();
    // The stages, left to right.
    const order = [...container.querySelectorAll("[data-node]")].map((n) => n.getAttribute("data-node"));
    expect(order.indexOf("rebase")).toBeLessThan(order.indexOf("every:secrets"));
    expect(order.indexOf("every:shape")).toBeLessThan(order.indexOf("check:pool"));
    expect(order.indexOf("check:e2e")).toBeLessThan(order.indexOf("fast-forward"));
    expect(order.slice(-3)).toEqual(["fast-forward", "push", "restart"]);
    // Every step is a button; the selected one is pressed.
    const types = screen.getByRole("button", { name: /types/ });
    expect(types.getAttribute("aria-pressed")).toBe("true");
    expect(within(types).getByText("3m 43s")).toBeTruthy();
    // A sharded check is one node, a row for each shard; one waiting for room says so with its wait.
    const shard2 = screen.getByText("2 of 4").closest("button")!;
    expect(shard2.textContent).toContain("waiting for room");
    expect(within(shard2).getByText("7m")).toBeTruthy();
    expect(screen.getByText("0 of 2 done")).toBeTruthy();
    // The output, headed with the step's state and time.
    expect(screen.getByText("running · 3m 43s of about 7m 30s")).toBeTruthy();
    expect(screen.getByText(/src\/lib\/checks\.test\.ts/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /pool/ }));
    expect(onSelect).toHaveBeenCalledWith("check:pool");
    await expectAccessible(container, "LandingPage running");
  });

  it("ticks its times between reads, from each step's start", () => {
    const { rerender } = render(<LandingBody view={running()} now={NOW} asked={null} onSelect={() => {}} />);
    expect(within(screen.getByRole("button", { name: /types/ })).getByText("3m 43s")).toBeTruthy();
    rerender(<LandingBody view={running()} now={NOW + 5000} asked={null} onSelect={() => {}} />);
    expect(within(screen.getByRole("button", { name: /types/ })).getByText("3m 48s")).toBeTruthy();
  });

  it("draws a failed landing with today's sentences and the failed step's output", async () => {
    const steps = running().steps.map((s) =>
      s.id === "check:suite#1" ? { ...s, state: "failed" as const, ms: 358_000 } : s.stage === "main" ? { ...s, state: "not_run" as const } : s.state === "running" || s.state === "room" || s.state === "need" ? { ...s, state: "not_run" as const, startedAt: null, ms: null } : s,
    );
    const view = running({ state: "failed", endedAt: ago(0), startedAt: ago(420), steps, waitingForRoom: 0, output: { step: "check:suite#1", text: "FAIL src/lib/inbox.test.ts", live: false } });
    const { container } = render(<LandingBody view={view} now={NOW} asked={null} onSelect={() => {}} />);
    expect(screen.getByRole("heading", { level: 2, name: /Failed on afk: suite 1 of 4/ })).toBeTruthy();
    expect(screen.getByText(/main is unchanged · the Do wakes with this output when a slot is free/)).toBeTruthy();
    expect(screen.getByText("failed after 5m 58s")).toBeTruthy();
    expect(screen.getByText("FAIL src/lib/inbox.test.ts")).toBeTruthy();
    expect(screen.getAllByText("not run").length).toBeGreaterThan(0);
    await expectAccessible(container, "LandingPage failed");
  });

  it("draws a queued landing's lander steps to come and an empty box, with the landings ahead", () => {
    const view = running({
      state: "queued",
      startedAt: null,
      done: 0,
      total: 9,
      waitingForRoom: 0,
      queue: { ahead: [{ id: "a", ref: "AFK-4627", title: null, state: "running" }, { id: "b", ref: "AFK-4180", title: null, state: "queued" }], startsInMs: 540_000 },
      steps: [step("rebase", { state: "pending", startedAt: null, ms: null }), ...EVERY.map((s) => ({ ...s, state: "pending" as const, startedAt: null, ms: null })), step("fast-forward", { state: "pending", startedAt: null, ms: null })],
      output: null,
    });
    render(<LandingBody view={view} now={NOW} asked={null} onSelect={() => {}} />);
    expect(screen.getByRole("heading", { level: 2, name: /2 ahead on afk/ })).toBeTruthy();
    expect(screen.getByText(/Starts in about 9 min/)).toBeTruthy();
    expect(screen.getByText("Checks show here once the landing starts.")).toBeTruthy();
    expect(screen.getByText("Each step's output shows here once the step starts.")).toBeTruthy();
  });

  it("draws a landed landing opening on the check that ended last, and a conflict's files under Rebase", () => {
    const steps = running().steps.map((s) => ({ ...s, state: "passed" as const, ms: s.ms ?? 1000 }));
    const landed = running({ state: "landed", landedSha: "7c2e91a".padEnd(40, "0"), endedAt: ago(0), steps, waitingForRoom: 0, output: { step: "check:e2e", text: "ok", live: false } });
    render(<LandingBody view={landed} now={NOW} asked={null} onSelect={() => {}} firstPick="check:e2e" />);
    expect(screen.getByRole("heading", { level: 2, name: /Landed on afk as 7c2e91a/ })).toBeTruthy();
    expect(screen.getByText(/the last check to end/)).toBeTruthy();
    cleanup();
    const conflict = running({
      state: "conflict",
      endedAt: ago(0),
      steps: [step("rebase", { state: "failed" }), ...EVERY.map((s) => ({ ...s, state: "not_run" as const }))],
      output: null,
      conflict: { files: ["src/lib/lander.ts"], met: [{ sha: "abc1234def", subject: "A landing keeps its place", todo: "AFK-5118" }] },
    });
    render(<LandingBody view={conflict} now={NOW} asked={null} onSelect={() => {}} />);
    expect(screen.getByRole("heading", { level: 2, name: /A conflict on afk/ })).toBeTruthy();
    expect(screen.getByText("src/lib/lander.ts")).toBeTruthy();
  });
});

describe("a landing's suite that says which test files it ran (AFK-11886)", () => {
  const suite = (selection: LandingGraphStep["selection"]) =>
    running({ steps: [step("rebase", { ms: 7000 }), ...EVERY, step("check:suite", { state: "running", startedAt: ago(223), ms: 1, usualMs: 450_000, selection })], output: { step: "check:suite", text: "[afk] selected: 1,050 of 1,988 test files", live: true } });

  it("words the graph box and the output's heading for a selected run", () => {
    render(<LandingBody view={suite({ selected: 1050, of: 1988, since: null })} now={NOW} asked="check:suite" onSelect={vi.fn()} />);
    expect(within(screen.getByRole("button", { name: /suite/ })).getByText("selected")).toBeTruthy();
    expect(screen.getByText("Running the 1,050 of 1,988 test files this change reaches · 3m 43s of about 7m 30s")).toBeTruthy();
  });

  it("words the list row for a whole run below lg", () => {
    render(<LandingBody view={suite({ selected: null, of: 1988, since: "package.json" })} now={NOW} asked={null} onSelect={vi.fn()} compact />);
    expect(within(screen.getByRole("button", { name: /suite/ })).getByText("all 1,988 files")).toBeTruthy();
  });
});

describe("a landing's page below lg (AFK-4953)", () => {
  it("draws the list in place of the graph, each row at least 44pt tall, and a tap on a group opens its first member that ran", async () => {
    const onSelect = vi.fn();
    const { container } = render(<LandingBody view={running()} now={NOW} asked={null} onSelect={onSelect} compact />);
    expect(container.querySelector("[data-node]")).toBeNull();
    const order = [...container.querySelectorAll("ul[aria-label=Steps] > li > button")].map((b) => b.getAttribute("data-row"));
    expect(order).toEqual(["rebase", "every", "check:pool", "check:suite", "check:e2e", "check:types", "fast-forward", "push", "restart"]);
    for (const row of container.querySelectorAll("[data-row]")) expect(row.className).toContain("max-lg:min-h-11");
    // No output under the list: a tap opens it as a screen of its own.
    expect(screen.queryByText(/src\/lib\/checks\.test\.ts/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /suite/ }));
    expect(onSelect).toHaveBeenCalledWith("check:suite#1");
    fireEvent.click(screen.getByRole("button", { name: /types/ }));
    expect(onSelect).toHaveBeenCalledWith("check:types");
    await expectAccessible(container, "LandingPage list");
  });

  it("opens a step's output as a screen of its own, with Back to the landing, its members listed first", async () => {
    const onSelect = vi.fn();
    const view = running({ output: { step: "check:suite#1", text: "✓ src/lib/inbox.test.ts", live: true } });
    const { container } = render(<LandingBody view={view} now={NOW} asked="check:suite#1" onSelect={onSelect} compact />);
    expect(screen.getByRole("link", { name: "Back to Landing on afk" })).toBeTruthy();
    expect(screen.getByRole("heading", { level: 2, name: /suite$/ })).toBeTruthy();
    expect(screen.getByText(/0 of 2 done · running · 1m 40s/)).toBeTruthy();
    const members = within(screen.getByRole("list", { name: "suite" })).getAllByRole("button");
    expect(members.map((b) => b.getAttribute("data-row"))).toEqual(["check:suite#1", "check:suite#2"]);
    expect(members[0].getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByText("✓ src/lib/inbox.test.ts")).toBeTruthy();
    fireEvent.click(members[1]);
    expect(onSelect).toHaveBeenCalledWith("check:suite#2");
    expect(container.querySelector("[data-node]")).toBeNull();
    await expectAccessible(container, "LandingPage output screen");
  });
});
