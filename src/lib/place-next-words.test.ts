import { describe, expect, it } from "vitest";
import type { PlaceNextApplied, PlaceNextMilestone } from "./domain/activity";
import { placedThen, placeNextWillDo, type WillDoRow } from "./place-next-words";

/**
 * AFK-12526: the line beside Place in this order says each thing the press
 * does, as the design's line does, and History's line for a placed one says
 * what was placed, added and changed.
 */

const added = (title: string, journeys = 2): PlaceNextMilestone => ({
  todoId: null,
  ref: null,
  title,
  delivers: "d",
  doneWhen: ["w"],
  journeys: Array.from({ length: journeys }, (_, i) => ({ title: `J${i}`, roles: ["Member"], why: "y" })),
  roadmapPosition: null,
});
const row = (over: Partial<WillDoRow>): WillDoRow => ({ status: "ready", ref: null, milestone: null, addsMilestone: false, waitsOnProposal: false, ...over });

describe("the line beside Place in this order", () => {
  it("says the design's line: placed in a milestone, one added waiting for work, one changed with a journey rewritten", () => {
    const door: PlaceNextMilestone = { ...added("Payments at the door", 0), todoId: "m", ref: "ACME-200", journeys: [{ ref: "ACME-207", title: "t", roles: ["Desk"], why: "y", changed: true }] };
    const rows = [
      row({ ref: "ACME-212", milestone: "Members book online" }),
      row({ ref: "ACME-219", milestone: "Members book online" }),
      row({ status: "waits", milestone: "A studio sells itself", addsMilestone: true, waitsOnProposal: true }),
    ];
    expect(placeNextWillDo(rows, [added("A studio sells itself"), door])).toBe(
      "ACME-212 and ACME-219 are placed now, in Members book online. A studio sells itself is added with its 2 journeys and waits for work until you accept the proposal. Payments at the door changes, and ACME-207 is rewritten.",
    );
  });

  it("says joins Plan only of an added milestone a ready row is placed into", () => {
    const line = placeNextWillDo([row({ ref: "FIX-1", milestone: "Venues sell passes", addsMilestone: true })], [added("Venues sell passes", 1)]);
    expect(line).toBe("Venues sell passes is added with its 1 journey and joins Plan, and FIX-1 is placed in it now.");
    expect(placeNextWillDo([row({ status: "waits", milestone: "Venues sell passes", addsMilestone: true, waitsOnProposal: true })], [added("Venues sell passes", 0)])).toBe(
      "Nothing is ready to place yet. Venues sell passes is added and waits for work until you accept the proposal.",
    );
  });

  it("names what it leaves out, an added milestone Plan holds being said as the one it holds", () => {
    const line = placeNextWillDo([row({ ref: "FIX-1", milestone: "Venues sell passes", addsMilestone: true })], [added("Venues sell passes")], {
      milestones: [{ title: "Venues sell passes", ref: "FIX-9" }],
      journeys: [{ title: "A guest buys a pass", ref: "FIX-10" }],
    });
    expect(line).toBe(
      'FIX-1 is placed now, in Venues sell passes. Venues sell passes is on Plan already as FIX-9, so it is not added again. The journey "A guest buys a pass" is on Journeys already as FIX-10, so it is not added again.',
    );
  });

  it("reads a row of free text from an item prepared before as placed alone, and the proposals still to accept", () => {
    expect(placeNextWillDo([row({ ref: "FIX-7" }), row({ status: "waits", waitsOnProposal: true }), row({ status: "waits", waitsOnProposal: true })], [])).toBe(
      "FIX-7 is placed now. The other 2 go in when you accept the proposals.",
    );
  });
});

describe("History's line for a placed What to place next", () => {
  const applied: PlaceNextApplied = {
    milestones: [{ ref: "FIX-3", title: "Venues sell passes", added: true }, { ref: "FIX-4", title: "Card payments", added: false }],
    journeysAdded: ["FIX-5", "FIX-6"],
    journeysRewritten: ["FIX-7"],
    leftOut: [],
    milestoneOf: {},
  };

  it("says what was placed, the milestones added or changed and the journeys added", () => {
    expect(placedThen(["FIX-1", "FIX-2"], applied, 1)).toBe(": FIX-1 and FIX-2 placed, Venues sell passes and Card payments added or changed, 2 journeys added; 1 is placed once you accept the proposal");
  });

  it("says nothing new was placed on one placed before AFK-12526 with nothing to place, and what was left out", () => {
    expect(placedThen([], null, 0)).toBe(": nothing new placed");
    expect(placedThen([], { ...applied, milestones: [], journeysAdded: [], leftOut: ["A line."] }, 0)).toBe(": nothing new placed. Left out: A line.");
  });
});
