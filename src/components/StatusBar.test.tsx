// @vitest-environment jsdom
//
// Q8. The desktop status bar reads as accessible to axe with every pill an
// Admin at All clients sees, and with each pill's menu open: Working and
// Held.

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { HeldFlag, WorkingRead } from "@/lib/domain/chrome-status";
import { expectAccessible } from "./test-a11y";

const held: HeldFlag[] = [
  { kind: "paused", cell: "Fixture cell", by: "Avery Quinn", at: "2026-10-22T09:00:00.000Z", strength: "todos", live: 1, waiting: 2 },
  { kind: "account", account: "Acme account", stop: null, resetsAt: "2026-10-24T09:00:00.000Z", refs: ["FIX-12"] },
  { kind: "incident", ref: "FIX-8", slug: "fixture", markedAt: "2026-10-22T08:00:00.000Z", line: "all 1 of Fixture cell's Do slots are in use" },
];

const working: WorkingRead = {
  hub: false,
  cells: [
    {
      id: "cell-1",
      name: "Fixture cell",
      kind: "local",
      ceiling: 4,
      doSlots: 2,
      clients: [
        {
          id: "c1",
          name: "Acme",
          weight: 2,
          doSessions: 2,
          sessions: [
            { id: "s1", ref: "FIX-31", title: "Fixture todo", job: "Do", slot: true, href: "/sessions/s1" },
            { id: "s2", ref: null, title: "Fixture exploration", job: "Exploration", slot: false, href: "/sessions/s2" },
          ],
        },
        {
          id: "c2",
          name: "Fixture client",
          weight: null,
          doSessions: 0,
          sessions: [{ id: "s3", ref: null, title: "Fixture pass", job: "Security lead", slot: false, href: null }],
        },
      ],
    },
  ],
};

const READ = { working: 3, queue: { held }, nav: { clients: [] } };
// Held at null, the status hasn't answered (AFK-8508).
let status: typeof READ | null = READ;
vi.mock("./StatusProvider", () => ({
  useAppStatus: () => status,
  useStatusRefresh: () => () => {},
}));
vi.mock("@/lib/client-data", () => ({
  useDetail: () => ({ data: working, refresh: () => {} }),
  mutate: async () => ({ ok: true, status: 200, data: {} }),
  useDelayed: () => true,
}));
// The gauge and the version have tests of their own.
vi.mock("./LimitGauge", () => ({ default: () => null }));
vi.mock("./ReleaseControl", () => ({ StatusBarVersion: () => null }));

const { default: StatusBar } = await import("./StatusBar");
const { StatusFailureContext } = await import("./useStatusFailure");

afterEach(() => {
  cleanup();
  status = READ;
});

describe("the status bar before the status answers (AFK-8508)", () => {
  it("reads Loading… in the pills' place, never a bar with nothing held", () => {
    status = null;
    render(<StatusBar />);
    expect(screen.getByText("Loading…")).toBeTruthy();
    expect(screen.queryByTitle("What is holding work back")).toBeNull();
  });

  it("says the status couldn't be read there, muted and as a status, where its first read failed", () => {
    status = null;
    render(
      <StatusFailureContext.Provider value="afk didn't answer.">
        <StatusBar />
      </StatusFailureContext.Provider>,
    );
    const line = screen.getByRole("status");
    expect(line.textContent).toBe("afk's status couldn't be read. afk didn't answer.");
    expect(line.className).toContain("text-muted-foreground");
  });
});

describe("the status bar", () => {
  it("reads as accessible to axe with its pills (Q8)", async () => {
    render(<StatusBar />);
    expect(screen.getByTitle("Sessions working now")).toBeTruthy();
    await expectAccessible(document.body, "StatusBar");
  });

  it("reads as accessible to axe with the Working menu open (Q8)", async () => {
    render(<StatusBar />);
    fireEvent.click(screen.getByTitle("Sessions working now"));
    expect(await screen.findByRole("menu")).toBeTruthy();
    expect(screen.getByText("Fixture todo")).toBeTruthy();
    await expectAccessible(document.body, "StatusBar working open");
  });

  it("reads as accessible to axe with the Held menu open (Q8)", async () => {
    render(<StatusBar />);
    fireEvent.click(screen.getByTitle("What is holding work back"));
    expect(await screen.findByRole("menu")).toBeTruthy();
    expect(screen.getByRole("group", { name: "Fixture cell is paused" })).toBeTruthy();
    expect(screen.getByRole("group", { name: "Acme account has reached its weekly limit" })).toBeTruthy();
    // An incident the sweep passed over (AFK-4027), linking its product's Plan.
    const incident = screen.getByRole("group", { name: "FIX-8 is an incident and hasn't started" });
    expect(incident.textContent).toContain("Why it waits: all 1 of Fixture cell's Do slots are in use.");
    expect(screen.getByRole("menuitem", { name: /Open the Plan/ }).getAttribute("href")).toBe("/p/fixture/plan");
    await expectAccessible(document.body, "StatusBar held open");
  });
});
