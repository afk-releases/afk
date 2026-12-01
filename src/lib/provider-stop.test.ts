import { describe, expect, it } from "vitest";
import { providerStopNow, regainAt } from "./provider-stop";

/** AFK-11829: a money stop lifts at the time the provider's own words name, and only then. */
const SPEND_LIMIT = "400 You have reached your specified workspace API usage limits. You will regain access on 2026-12-01 at 00:00 UTC.";
const CREDITS = "Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits.";

describe("when a provider's words say access comes back", () => {
  it("reads Anthropic's workspace limit as the time it names, in UTC", () => {
    expect(regainAt(SPEND_LIMIT)).toBe("2026-12-01T00:00:00.000Z");
    expect(regainAt("You will regain access on 2027-01-01 at 9:30 UTC.")).toBe("2027-01-01T09:30:00.000Z");
  });

  it("reads no time from words that name none, or name one in another shape", () => {
    expect(regainAt(CREDITS)).toBeNull();
    expect(regainAt("Quota exceeded for tokens")).toBeNull();
    expect(regainAt("You will regain access on 1 December at 00:00 UTC.")).toBeNull();
    expect(regainAt("You will regain access on 2026-12-01 at 00:00 GMT.")).toBeNull();
    expect(regainAt("You will regain access on 2026-13-45 at 00:00 UTC.")).toBeNull();
  });
});

describe("the stop that stands now", () => {
  const at = "2026-11-29T00:01:00.000Z";

  it("stands until the time its words name, and says it", () => {
    expect(providerStopNow({ at, reason: SPEND_LIMIT }, Date.parse("2026-11-30T23:59:59Z"))).toEqual({ at, reason: SPEND_LIMIT, until: "2026-12-01T00:00:00.000Z" });
  });

  it("has lifted once that time has come", () => {
    expect(providerStopNow({ at, reason: SPEND_LIMIT }, Date.parse("2026-12-01T00:00:00Z"))).toBeNull();
    expect(providerStopNow({ at, reason: SPEND_LIMIT }, Date.parse("2026-12-02T08:00:00Z"))).toBeNull();
  });

  it("stands with no end where its words name no time", () => {
    expect(providerStopNow({ at, reason: CREDITS }, Date.parse("2027-06-01T00:00:00Z"))).toEqual({ at, reason: CREDITS, until: null });
  });

  it("is nothing where nothing is stamped", () => {
    expect(providerStopNow(null, Date.parse("2026-12-01T00:00:00Z"))).toBeNull();
  });
});
