import { describe, expect, it } from "vitest";
import { icedFor, isIced } from "./icebox";

describe("isIced", () => {
  it("reads the mark on an open todo only", () => {
    expect(isIced({ state: "open", icedAt: "2026-09-10T00:00:00.000Z" })).toBe(true);
    expect(isIced({ state: "open", icedAt: null })).toBe(false);
    expect(isIced({ state: "closed", icedAt: "2026-09-10T00:00:00.000Z" })).toBe(false);
  });
});

describe("icedFor", () => {
  it("says how long, strictly", () => {
    expect(icedFor("2026-09-10T12:00:00.000Z", new Date("2026-09-16T12:00:00.000Z"))).toBe(
      "6 days",
    );
  });
});
