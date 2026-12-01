import { describe, expect, it } from "vitest";
import { slotVersion } from "./written";

// AFK-11195: a Kiro sign-in slot's version, which the cell's gateway checks before a start goes on. It stays put
// while the account's token does, so a start on the same token waits on nothing new, moves with each new token, and
// is a random stamp, never derived from the token, since the written record that keeps it is a settings row every
// session's history read reaches.
describe("a Kiro sign-in slot's version (AFK-11195)", () => {
  it("stays put for the same token, moves with each new one, and carries nothing of the token", () => {
    const first = slotVersion("acct-a", "Bearer aoaFixtureOne");
    expect(first).toMatch(/^[0-9a-f]{16}$/);
    expect(slotVersion("acct-a", "Bearer aoaFixtureOne")).toBe(first);
    const next = slotVersion("acct-a", "Bearer aoaFixtureTwo");
    expect(next).not.toBe(first);
    expect(slotVersion("acct-a", "Bearer aoaFixtureTwo")).toBe(next);
    // The same token again after another is a new token to the cell: the stamp moves again.
    expect(slotVersion("acct-a", "Bearer aoaFixtureOne")).not.toBe(first);
    // Each account keeps its own stamp, whatever token it holds.
    expect(slotVersion("acct-b", "Bearer aoaFixtureTwo")).not.toBe(next);
  });
});
