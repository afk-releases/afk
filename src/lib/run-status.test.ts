import { describe, expect, it } from "vitest";
import { ago } from "./run-status";

const AT = "2026-09-01T12:00:00.000Z";

describe("the times", () => {
  it("stays coarse enough not to tick under the reader", () => {
    expect(ago(AT, new Date("2026-09-01T12:00:30Z").getTime())).toBe("just now");
    expect(ago(AT, new Date("2026-09-01T12:04:00Z").getTime())).toBe("4m ago");
    expect(ago(AT, new Date("2026-09-01T15:00:00Z").getTime())).toBe("3h ago");
  });
});
