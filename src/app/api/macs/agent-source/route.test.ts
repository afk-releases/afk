import { afterEach, describe, expect, it } from "vitest";
import { GET } from "./route";

const was = process.env.NEXT_PUBLIC_AFK_VERSION;
afterEach(() => {
  if (was === undefined) delete process.env.NEXT_PUBLIC_AFK_VERSION;
  else process.env.NEXT_PUBLIC_AFK_VERSION = was;
});

describe("GET /api/macs/agent-source", () => {
  it("names the commit the hub runs beside the agent's version, which a Mac host's upkeep follows (AFK-2892)", async () => {
    process.env.NEXT_PUBLIC_AFK_VERSION = "0123456789ab";
    const res = await GET();
    expect(res.headers.get("x-afk-commit")).toBe("0123456789ab");
    expect(res.headers.get("x-afk-agent-version")).toMatch(/^[0-9a-f]{12}$/);
    expect(await res.text()).toContain("Mac service");
  });

  it("names no commit for a build that has none", async () => {
    process.env.NEXT_PUBLIC_AFK_VERSION = "dev";
    expect((await GET()).headers.get("x-afk-commit")).toBeNull();
  });
});
