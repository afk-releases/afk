// @vitest-environment jsdom
//
// AFK-12522: the roadmap's list of milestones draws each state a row can
// show, with Plan's bar or "No work in it yet" and its journeys, and reads as
// accessible to axe. AFK-12811: the title's line holds 44pt below lg.

import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { RoadmapMilestone } from "@/lib/domain/role-pages";
import RoadmapMilestones from "./RoadmapMilestones";
import { expectAccessible } from "./test-a11y";

afterEach(cleanup);

const none = { done: 0, proof: 0, proofRunning: 0, running: 0, ready: 0, waiting: 0 };
const milestones: RoadmapMilestone[] = [
  { ref: "FIX-1", title: "Fixture timetable", stands: { kind: "reached", at: "2025-11-21T10:05:00.000Z" }, status: { ...none, done: 6 }, journeys: ["accepted"] },
  { ref: "FIX-2", title: "Fixture bookings", stands: { kind: "under_way" }, status: { ...none, done: 5, running: 2, ready: 1, waiting: 1 }, journeys: ["being_built", "waiting"] },
  { ref: "FIX-3", title: "Fixture receipts", stands: { kind: "placed" }, status: { ...none, ready: 3 }, journeys: [] },
  { ref: "FIX-4", title: "Fixture exports", stands: { kind: "not_placed" }, status: { ...none, done: 1, waiting: 2 }, journeys: [] },
  { ref: "FIX-5", title: "Fixture loyalty", stands: { kind: "iced" }, status: { ...none, waiting: 1 }, journeys: [] },
  { ref: "FIX-6", title: "Fixture payments", stands: { kind: "waiting" }, status: null, journeys: ["being_built"] },
];

const rowOf = (ref: string) => document.querySelector(`[data-milestone="${ref}"]`) as HTMLElement;

describe("the roadmap's list of milestones", () => {
  it("draws each row's state, bar or no work, and journeys", () => {
    render(<RoadmapMilestones milestones={milestones} />);
    const said = (ref: string) => rowOf(ref).querySelector("[data-stands]")!.textContent;
    expect(milestones.map((m) => said(m.ref))).toEqual(["Reached 21 Nov 2025", "Under way", "Placed", "Not placed yet", "Iced", "Waiting for work"]);
    expect(within(rowOf("FIX-1")).getByText("6 of 6")).toBeTruthy();
    expect(within(rowOf("FIX-2")).getByText("5 of 9")).toBeTruthy();
    expect(within(rowOf("FIX-6")).getByText("No work in it yet")).toBeTruthy();
    expect(rowOf("FIX-6").querySelector("[data-bar-todos]")).toBeNull();
    expect(rowOf("FIX-2").querySelector("[data-journeys]")!.textContent).toBe("2 journeys · 1 being built, 1 waiting for you");
    expect(rowOf("FIX-3").querySelector("[data-journeys]")).toBeNull();
  });

  it("opens each milestone from its ref and its title", () => {
    render(<RoadmapMilestones milestones={milestones} />);
    const links = within(rowOf("FIX-2")).getAllByRole("link");
    expect(links.map((a) => a.getAttribute("href"))).toEqual(["/todos/FIX-2", "/todos/FIX-2"]);
    screen.getByRole("link", { name: "Fixture bookings" });
  });

  it("holds the title's line and link to 44pt below lg, as at desk from lg", () => {
    render(<RoadmapMilestones milestones={milestones} />);
    const title = screen.getByRole("link", { name: "Fixture bookings" });
    const line = title.parentElement!;
    // AFK-12811: jsdom lays nothing out, so the classes stand for the boxes.
    expect(title.className.split(" ")).toEqual(
      expect.arrayContaining(["flex", "min-h-11", "min-w-11", "items-center", "lg:block", "lg:min-h-0", "lg:min-w-0"]),
    );
    expect(line.className.split(" ")).toEqual(
      expect.arrayContaining(["flex", "min-h-11", "items-center", "lg:min-h-0", "lg:items-baseline"]),
    );
  });

  it("reads as accessible", async () => {
    render(<RoadmapMilestones milestones={milestones} />);
    await expectAccessible(document.body, "RoadmapMilestones");
  });
});
