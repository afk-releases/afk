import { describe, expect, it } from "vitest";
import { landerLine } from "../context";
import { landingWakes } from "./land";

/** AFK-10070: no landing deploys anything, so neither a parked Do's wait nor a repo's Landing line names integration's deploy. */
describe("what a Do hears of a landing's end", () => {
  it("is woken at the push, and at any other end", () => {
    expect(landingWakes()).toBe("at the push, and at any other end");
  });

  it("reads no deploy in either Landing line", () => {
    for (const autoPush of [true, false]) expect(landerLine({ autoPush })).not.toMatch(/integration|deploy/);
    expect(landerLine({ autoPush: true })).toContain("fast-forwards main and pushes it to the git of record.");
    expect(landerLine({ autoPush: false })).toContain("fast-forwards main, then stops.");
  });
});
