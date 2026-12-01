import { describe, expect, it } from "vitest";
import { NO_CHECKS_GROUP_KEY, collectUptimeRobotState, parseMonitorsResponse, readUptimeRobotCredentials, type UptimeRobotMonitor, type UptimeRobotResponse } from "./uptimerobot";

describe("readUptimeRobotCredentials", () => {
  it("is null without a key", () => {
    expect(readUptimeRobotCredentials({})).toBeNull();
  });

  it("reads the key when present", () => {
    expect(readUptimeRobotCredentials({ UPTIMEROBOT_API_KEY: "k" })).toEqual({ apiKey: "k" });
  });
});

describe("parseMonitorsResponse", () => {
  it("throws on a failed response rather than reading it as no monitors", () => {
    const failed: UptimeRobotResponse = { stat: "fail", error: { message: "invalid key" } };
    expect(() => parseMonitorsResponse(failed, null)).toThrow(/invalid key/);
  });

  const response: UptimeRobotResponse = {
    stat: "ok",
    monitors: [
      { id: 1, friendly_name: "acme.app", url: "https://acme.app", status: 2 },
      { id: 2, friendly_name: "api down", url: "https://api", status: 9 },
      { id: 3, friendly_name: "api wobbling", url: "https://api2", status: 8 },
      { id: 4, friendly_name: "paused check", url: "https://x", status: 0 },
      { id: 5, friendly_name: "not checked yet", url: "https://y", status: 1 },
    ],
  };

  it("status 2 (up) is not bad", () => {
    expect(parseMonitorsResponse(response, null).find((r) => r.groupKey === "1")?.bad).toBe(false);
  });

  it("status 9 (down) is bad", () => {
    expect(parseMonitorsResponse(response, null).find((r) => r.groupKey === "2")?.bad).toBe(true);
  });

  it("status 8 (seems down) is already bad — afk's own persistence gate does the debouncing", () => {
    expect(parseMonitorsResponse(response, null).find((r) => r.groupKey === "3")?.bad).toBe(true);
  });

  it("excludes paused (0) and not-yet-checked (1) monitors", () => {
    const keys = parseMonitorsResponse(response, null).map((r) => r.groupKey);
    expect(keys).not.toContain("4");
    expect(keys).not.toContain("5");
  });

  it("a filter narrows by friendly name", () => {
    expect(parseMonitorsResponse(response, "api down").map((r) => r.groupKey)).toEqual(["2"]);
  });

  it("keeps the 30-day down seconds in the details", () => {
    const withFigures: UptimeRobotResponse = {
      stat: "ok",
      monitors: [
        {
          id: 6,
          friendly_name: "hub",
          url: "https://hub/api/version",
          status: 2,
          custom_down_durations: "337.000",
        },
      ],
    };
    expect(parseMonitorsResponse(withFigures, null)[0].details).toEqual({
      status: 2,
      url: "https://hub/api/version",
      down30dSeconds: 337,
    });
  });

  it("leaves the 30-day down seconds out where the response carries none", () => {
    expect(parseMonitorsResponse(response, null)[0].details).toEqual({ status: 2, url: "https://acme.app" });
  });
});

describe("a source tied to a place (AFK-9062)", () => {
  const monitors = (...statuses: UptimeRobotMonitor[]): UptimeRobotResponse => ({ stat: "ok", monitors: statuses });
  const placed = { placed: true, label: "Hub checks" };

  it("reads a paused check as bad, under a label saying it is paused and not checked", () => {
    const read = parseMonitorsResponse(monitors({ id: 1, friendly_name: "afk hub", url: "https://hub", status: 2 }, { id: 4, friendly_name: "afk hub health", url: "https://hub/h", status: 0 }), "afk hub", placed);
    expect(read.map((r) => [r.groupKey, r.bad, r.label])).toEqual([
      ["1", false, "afk hub"],
      ["4", true, "afk hub health: paused, not checked"],
      [NO_CHECKS_GROUP_KEY, false, "Hub checks: checks the place"],
    ]);
  });

  it("still leaves a check not checked yet out", () => {
    const read = parseMonitorsResponse(monitors({ id: 1, friendly_name: "afk hub", url: "https://hub", status: 2 }, { id: 5, friendly_name: "afk hub new", url: "https://y", status: 1 }), "afk hub", placed);
    expect(read.map((r) => r.groupKey)).toEqual(["1", NO_CHECKS_GROUP_KEY]);
  });

  it("reads every check paused as each one bad, though something still answers for the place", () => {
    const read = parseMonitorsResponse(monitors({ id: 1, friendly_name: "afk hub", url: "https://hub", status: 0 }, { id: 2, friendly_name: "afk hub api", url: "https://hub/a", status: 0 }), "afk hub", placed);
    expect(read.map((r) => [r.groupKey, r.bad])).toEqual([["1", true], ["2", true], [NO_CHECKS_GROUP_KEY, false]]);
  });

  it("reads bad as a whole when no check matches its filter, or only ones not checked yet do", () => {
    for (const response of [monitors({ id: 9, friendly_name: "other product", url: "https://o", status: 2 }), monitors(), monitors({ id: 5, friendly_name: "afk hub", url: "https://y", status: 1 })]) {
      expect(parseMonitorsResponse(response, "afk hub", placed)).toEqual([
        { groupKey: NO_CHECKS_GROUP_KEY, label: 'Hub checks: no check matching "afk hub" is checking the place', bad: true, details: { filter: "afk hub", checks: 0 } },
      ]);
    }
  });

  it("a source with no place keeps leaving paused checks out and reads nothing for an empty filter", () => {
    expect(parseMonitorsResponse(monitors({ id: 4, friendly_name: "afk hub", url: "https://x", status: 0 }), "afk hub")).toEqual([]);
    expect(parseMonitorsResponse(monitors(), "afk hub", { placed: false })).toEqual([]);
  });

  it("still throws on a failed read, so the poll reads the source unreachable", () => {
    expect(() => parseMonitorsResponse({ stat: "fail", error: { message: "invalid key" } }, "afk hub", placed)).toThrow(/invalid key/);
  });
});

describe("collectUptimeRobotState", () => {
  it("asks for each monitor's 30-day uptime and down durations", async () => {
    let sent = "";
    const fetchImpl = (async (_url: string, init: RequestInit) => {
      sent = String(init.body);
      return new Response(JSON.stringify({ stat: "ok", monitors: [] }), { status: 200 });
    }) as unknown as typeof fetch;
    await collectUptimeRobotState({ apiKey: "k" }, null, fetchImpl);
    const body = new URLSearchParams(sent);
    expect(body.get("custom_uptime_ratios")).toBe("30");
    expect(body.get("custom_down_durations")).toBe("1");
  });
});
