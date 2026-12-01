import { describe, expect, it } from "vitest";
import { heldBy, isAbandoned, isMet, needState, sayNeeds, startable, unmetNeeds, isParkedCard, outstandingNeeds } from "./needs";

const open = { ref: "A-1", state: "open", outcome: null } as const;
const done = { ref: "A-2", state: "closed", outcome: "done" } as const;
const dropped = { ref: "A-3", state: "closed", outcome: "wont_do" } as const;
const alsoOpen = { ref: "A-4", state: "open", outcome: null } as const;

describe("a need", () => {
  /* The one rule the whole feature rests on: only done meets a need. A won't-do
     closes the work for good, so it holds its dependents until a human acts. */
  it("is met only by its todo closing as done", () => {
    expect(isMet(done)).toBe(true);
    expect(isMet(open)).toBe(false);
    expect(isMet(dropped)).toBe(false);
    expect(isAbandoned(dropped)).toBe(true);
    expect(isAbandoned(open)).toBe(false);
  });

  it("lists the unmet ones abandoned first, otherwise in the order written", () => {
    expect(unmetNeeds([open, done, dropped, alsoOpen]).map((n) => n.ref)).toEqual([
      "A-3",
      "A-1",
      "A-4",
    ]);
    expect(unmetNeeds([done])).toEqual([]);
  });

  it("is said with its state", () => {
    expect(needState(open)).toBe("open");
    expect(needState(done)).toBe("done");
    expect(needState(dropped)).toBe("won't do");
    expect(sayNeeds([open])).toBe("A-1 (open)");
    expect(sayNeeds([open, dropped, alsoOpen])).toBe("A-1 (open), A-3 (won't do) and A-4 (open)");
    expect(sayNeeds([])).toBe("");
  });
});

describe("a todo", () => {
  const todo = { state: "open", icedAt: null, surfacesOn: null, hold: null, awaits: null, onActivityAt: null, waitOn: null, restAt: null } as const;

  /* One hold on Start, whichever surface presses it: an open todo's unmet
     needs, and nothing at all once it has closed. */
  it("is held by its unmet needs while open, and by nothing once closed", () => {
    expect(heldBy(todo, [open, done, dropped]).map((n) => n.ref)).toEqual(["A-3", "A-1"]);
    expect(heldBy({ ...todo, state: "closed" }, [open, dropped])).toEqual([]);
  });

  /* Start on a parked card revives its Do (AFK-1921): no need greys it,
     the one it parked on included, and a card on Activity with nothing
     standing is held as any todo is. */
  it("is held by nothing while its card is parked on Activity", () => {
    const onBoard = { ...todo, onActivityAt: "2026-10-23T00:00:00.000Z" };
    expect(heldBy({ ...onBoard, waitOn: { kind: "needs" } }, [open])).toEqual([]);
    expect(heldBy({ ...onBoard, restAt: "2026-10-24T00:00:00.000Z" }, [open])).toEqual([]);
    expect(heldBy(onBoard, [open])).toEqual([open]);
    expect(isParkedCard({ ...onBoard, waitOn: { kind: "needs" } })).toBe(true);
    expect(isParkedCard({ ...todo, waitOn: { kind: "needs" } })).toBe(false);
    // A mark still shows what it waits on.
    const needParked: Parameters<typeof heldBy>[0] = { ...onBoard, waitOn: { kind: "needs" } };
    expect(outstandingNeeds(needParked, [open, done])).toEqual([open]);
    expect(outstandingNeeds({ ...onBoard, state: "closed" }, [open])).toEqual([]);
  });

  /* Iced and scheduled never hold a hand Start, but a sweep starts neither. */
  it("is startable when open, unheld, and neither iced nor scheduled", () => {
    expect(startable(todo, [done])).toBe(true);
    expect(startable(todo, [done, open])).toBe(false);
    expect(startable({ ...todo, state: "closed" }, [])).toBe(false);
    expect(startable({ ...todo, icedAt: "2026-09-01T00:00:00.000Z" }, [])).toBe(false);
    expect(startable({ ...todo, surfacesOn: "2027-08-11" }, [])).toBe(false);
  });

  /* A hold is never a Do's (AFK-525), whatever else is true of it. */
  it("is never startable as an ask or a trust todo", () => {
    expect(startable({ ...todo, hold: "ask" }, [])).toBe(false);
    expect(startable({ ...todo, hold: "trust" }, [done])).toBe(false);
  });
});
