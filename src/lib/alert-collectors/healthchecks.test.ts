import { describe, expect, it } from "vitest";
import { parseChecksResponse, readHealthchecksCredentials, type HealthchecksListResponse } from "./healthchecks";

describe("readHealthchecksCredentials", () => {
  it("is null without a key", () => {
    expect(readHealthchecksCredentials({})).toBeNull();
  });

  it("reads the key when present", () => {
    expect(readHealthchecksCredentials({ HEALTHCHECKS_API_KEY: "k" })).toEqual({ apiKey: "k" });
  });
});

describe("parseChecksResponse", () => {
  const response: HealthchecksListResponse = {
    checks: [
      { uuid: "1", name: "afk heartbeat", slug: "afk-heartbeat", tags: "afk prod", status: "up", last_ping: "2026-09-22T11:00:00Z" },
      { uuid: "2", name: "stale ping", slug: "stale", tags: "afk", status: "down", last_ping: "2026-09-20T11:00:00Z" },
      { uuid: "3", name: "overdue", slug: "overdue", tags: "afk", status: "grace", last_ping: "2026-09-22T09:00:00Z" },
      { uuid: "4", name: "disabled", slug: "disabled", tags: "afk", status: "paused", last_ping: null },
      { uuid: "5", name: "never pinged", slug: "never", tags: "afk", status: "new", last_ping: null },
    ],
  };

  it("up is not bad", () => {
    const r = parseChecksResponse(response, null);
    expect(r.find((x) => x.groupKey === "1")?.bad).toBe(false);
  });

  it("down is bad", () => {
    const r = parseChecksResponse(response, null);
    expect(r.find((x) => x.groupKey === "2")?.bad).toBe(true);
  });

  it("grace (already late) counts as bad — the leading edge of the dead-man's-switch going quiet", () => {
    const r = parseChecksResponse(response, null);
    expect(r.find((x) => x.groupKey === "3")?.bad).toBe(true);
  });

  it("excludes paused and never-pinged checks rather than reading them as down", () => {
    const r = parseChecksResponse(response, null);
    expect(r.map((x) => x.groupKey)).not.toContain("4");
    expect(r.map((x) => x.groupKey)).not.toContain("5");
  });

  it("a tag filter narrows to checks carrying it", () => {
    const withTag: HealthchecksListResponse = {
      checks: [
        { uuid: "a", name: "a", slug: "a", tags: "prod", status: "up", last_ping: null },
        { uuid: "b", name: "b", slug: "b", tags: "stg", status: "up", last_ping: null },
      ],
    };
    expect(parseChecksResponse(withTag, "prod").map((x) => x.groupKey)).toEqual(["a"]);
  });

  it("keys a check by unique_key when a read-only key is given no uuid", () => {
    const readings = parseChecksResponse(
      { checks: [{ unique_key: "k1", name: "platform-grafana-heartbeat", slug: "m", tags: "", status: "up", last_ping: null }] },
      null,
    );
    expect(readings[0].groupKey).toBe("k1");
  });
});
