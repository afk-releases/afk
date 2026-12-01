import { describe, expect, it } from "vitest";
import { NOTE_MAX, tooLongWords } from "./typed-bounds";

describe("a typed box's most (AFK-8984)", () => {
  it("says nothing within it, and past it how long the text runs and what afk keeps", () => {
    expect(tooLongWords(NOTE_MAX, NOTE_MAX)).toBeNull();
    expect(tooLongWords(NOTE_MAX + 321, NOTE_MAX)).toBe("This runs to 4,321 characters, and afk keeps at most 4,000. Shorten it to send it.");
  });
});
