import { describe, expect, it } from "vitest";
import { ageOf, isStale, showsAge, touchedAt } from "./age";

const NOW = new Date("2026-09-17T12:00:00.000Z");
const todo = (over: Partial<Parameters<typeof isStale>[0]> = {}) => ({
  state: "open" as const,
  rankedAt: "2026-09-10T12:00:00.000Z",
  updatedAt: "2026-01-01T12:00:00.000Z",
  icedAt: null,
  surfacesOn: null,
  ...over,
});

describe("touchedAt", () => {
  it("is the later of a placing and an edit", () => {
    expect(touchedAt(todo())).toBe("2026-09-10T12:00:00.000Z");
    expect(touchedAt(todo({ updatedAt: "2026-09-01T12:00:00.000Z" }))).toBe(
      "2026-09-10T12:00:00.000Z",
    );
    expect(touchedAt(todo({ updatedAt: "2026-09-12T12:00:00.000Z" }))).toBe(
      "2026-09-12T12:00:00.000Z",
    );
  });
});

describe("ageOf", () => {
  it("says how long, strictly, in the long form", () => {
    expect(ageOf(todo(), NOW)).toBe("7 days");
    expect(ageOf(todo({ rankedAt: "2026-07-20T12:00:00.000Z" }), NOW)).toBe("2 months");
  });
});

describe("isStale", () => {
  it("turns at eight weeks to the day", () => {
    // 2026-07-23 is 56 days before 2026-09-17.
    expect(isStale(todo({ rankedAt: "2026-07-23T12:00:00.000Z" }), NOW)).toBe(true);
    expect(isStale(todo({ rankedAt: "2026-07-23T12:00:00.001Z" }), NOW)).toBe(false);
  });

  it("is kept fresh by an edit", () => {
    expect(
      isStale(
        todo({ rankedAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-09-01T00:00:00.000Z" }),
        NOW,
      ),
    ).toBe(false);
  });

  it("never holds for an iced, scheduled or closed todo", () => {
    const old = { rankedAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" };
    expect(isStale(todo(old), NOW)).toBe(true);
    expect(isStale(todo({ ...old, icedAt: "2026-02-01T00:00:00.000Z" }), NOW)).toBe(false);
    expect(isStale(todo({ ...old, surfacesOn: "2026-10-01" }), NOW)).toBe(false);
    expect(isStale(todo({ ...old, state: "closed" }), NOW)).toBe(false);
    expect(showsAge(todo({ ...old, icedAt: "2026-02-01T00:00:00.000Z" }))).toBe(false);
  });
});
