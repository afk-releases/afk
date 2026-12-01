import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * The stand-in's settings are one per process (AFK-10220, Verification
 * standard 2.15): a copy of its route in one bundle reads what another's
 * saved. Its own file, because it resets the module registry.
 */
afterEach(() => {
  vi.resetModules();
  vi.unstubAllEnvs();
});

const at = (page: string) => ({ params: Promise.resolve({ page }) });
const cookie = "afk-stand-in=fixture-other";

describe("the stand-in's settings, across bundles", () => {
  it("are read by one copy of the route as the other saved them", async () => {
    vi.stubEnv("AFK_TIER", "1");
    vi.resetModules();
    const saves = await import("./route");
    vi.resetModules();
    const reads = await import("./route");
    expect(reads.GET).not.toBe(saves.GET);
    await saves.POST(new Request("https://copy.example.test/stand-in/settings", { method: "POST", body: new URLSearchParams({ nightly: "on" }), headers: { "content-type": "application/x-www-form-urlencoded", cookie } }), at("settings"));
    const page = await (await reads.GET(new Request("https://copy.example.test/stand-in/settings", { headers: { cookie } }), at("settings"))).text();
    expect(page).toContain("Nightly builds are <strong>on</strong>");
  });
});
