import { describe, expect, it } from "vitest";
import { todoOfTrailer } from "./commit-todo";

describe("todoOfTrailer (AFK-2220)", () => {
  it("reads the first todo a trailer names, trimmed, and none from an empty one", () => {
    expect(todoOfTrailer("AFK-7")).toBe("AFK-7");
    expect(todoOfTrailer(" AFK-7, AFK-8\n")).toBe("AFK-7");
    expect(todoOfTrailer("")).toBeNull();
    expect(todoOfTrailer("  \n")).toBeNull();
    expect(todoOfTrailer(undefined)).toBeNull();
  });
});
