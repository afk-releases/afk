import { afterEach, describe, expect, it } from "vitest";
import { GET } from "./route";

/**
 * `/api/version` reports the commit a build runs (AFK-2733), so a health
 * wait can name it: the version without a tier's `tier-` prefix, and none
 * where the version is no sha.
 */
const before = process.env.NEXT_PUBLIC_AFK_VERSION;
afterEach(() => {
  if (before === undefined) delete process.env.NEXT_PUBLIC_AFK_VERSION;
  else process.env.NEXT_PUBLIC_AFK_VERSION = before;
});

async function read(version: string): Promise<Record<string, unknown>> {
  process.env.NEXT_PUBLIC_AFK_VERSION = version;
  const res = await GET();
  expect(res.status).toBe(200);
  return (await res.json()) as Record<string, unknown>;
}

describe("GET /api/version", () => {
  it("adds the commit to the version it always reported, and none for a build with no sha", async () => {
    expect(await read("tier-68b3da8d")).toMatchObject({ version: "tier-68b3da8d", commit: "68b3da8d" });
    expect(await read("0123456789ab")).toMatchObject({ version: "0123456789ab", commit: "0123456789ab" });
    for (const version of ["dev", "unknown"]) {
      const body = await read(version);
      expect(body.version).toBe(version);
      expect(body).not.toHaveProperty("commit");
    }
  });
});
