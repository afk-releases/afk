import { describe, expect, it } from "vitest";
import { withoutHubOnlyEnv } from "./check-zot-read";

describe("withoutHubOnlyEnv", () => {
  it("drops AFK_CELL_ZOT_READ and keeps the rest, leaving the env it was given alone (AFK-6365)", () => {
    const env = { AFK_CELL_ZOT_READ: "1", A: "b" };
    expect(withoutHubOnlyEnv(env)).toEqual({ A: "b" });
    expect(env).toEqual({ AFK_CELL_ZOT_READ: "1", A: "b" });
  });
});
