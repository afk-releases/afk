import { describe, expect, it } from "vitest";
import { isStoredCardLine, STORED_CARD_LINE } from "./session-turn-ends";

describe("a stored card's rest line (AFK-7215)", () => {
  it("reads the line a turn writes now, and the one a session at rest since before still holds", () => {
    expect(isStoredCardLine(STORED_CARD_LINE)).toBe(true);
    expect(isStoredCardLine("waiting on your answer to its card")).toBe(true);
    expect(isStoredCardLine("waiting on the Security lead")).toBe(false);
    expect(isStoredCardLine(null)).toBe(false);
  });
});
