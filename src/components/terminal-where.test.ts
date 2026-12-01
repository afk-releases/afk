import { describe, expect, it } from "vitest";
import { sessionOfPage } from "./TerminalDrawer";

describe("the session a page shows, for its terminal (AFK-964)", () => {
  it("is a session's own page", () => {
    expect(sessionOfPage("/sessions/4722e6d0-7ed8-411e-a76a-731fb57062c6", "")).toBe("4722e6d0-7ed8-411e-a76a-731fb57062c6");
  });

  it("is the session an exploration or a todo has selected", () => {
    expect(sessionOfPage("/p/fixture/explorations", "?session=abc-123")).toBe("abc-123");
    expect(sessionOfPage("/p/fixture/todos/FIX-7", "?doc=x&session=s9")).toBe("s9");
  });

  it("is none elsewhere", () => {
    expect(sessionOfPage("/p/fixture/explorations", "")).toBeNull();
    expect(sessionOfPage("/inbox", "?session=")).toBeNull();
  });
});
