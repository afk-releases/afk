import { describe, expect, it } from "vitest";
import { parseRulesResponse, readGrafanaCredentials, type GrafanaRulesResponse } from "./grafana";

describe("readGrafanaCredentials", () => {
  it("is null without a base url", () => {
    expect(readGrafanaCredentials(null, { GRAFANA_API_TOKEN: "t" })).toBeNull();
  });

  it("is null without a token", () => {
    expect(readGrafanaCredentials("https://grafana.example.com", {})).toBeNull();
  });

  it("reads both when present", () => {
    expect(readGrafanaCredentials("https://grafana.example.com", { GRAFANA_API_TOKEN: "t" })).toEqual({
      baseUrl: "https://grafana.example.com",
      apiToken: "t",
    });
  });
});

describe("parseRulesResponse", () => {
  const response: GrafanaRulesResponse = {
    data: {
      groups: [
        {
          name: "capacity",
          file: "Platform",
          rules: [
            { name: "disk-full", state: "firing", labels: { severity: "critical" }, annotations: { summary: "disk almost full", runbook: "https://wiki/disk" } },
            { name: "cpu-ok", state: "inactive", health: "ok" },
          ],
        },
        {
          name: "prod",
          file: "Acme",
          rules: [{ name: "couchdb-nodata", state: "inactive", health: "nodata" }],
        },
        {
          name: "heartbeat",
          file: "Platform",
          rules: [
            { name: "Watchdog", state: "firing", health: "ok", labels: { heartbeat: "true" } },
            { name: "Silent watchdog", state: "inactive", health: "ok", labels: { heartbeat: "true" } },
          ],
        },
      ],
    },
  };

  it("keys each reading by folder-group/rule, matching the notification policy's own grouping", () => {
    const readings = parseRulesResponse(response, null);
    expect(readings.map((r) => r.groupKey)).toEqual([
      "Platform;capacity/disk-full",
      "Platform;capacity/cpu-ok",
      "Acme;prod/couchdb-nodata",
      "Platform;heartbeat/Watchdog",
      "Platform;heartbeat/Silent watchdog",
    ]);
  });

  it("a firing rule is bad", () => {
    const readings = parseRulesResponse(response, null);
    expect(readings.find((r) => r.groupKey.endsWith("disk-full"))?.bad).toBe(true);
  });

  it("an inactive, healthy rule is not bad", () => {
    const readings = parseRulesResponse(response, null);
    expect(readings.find((r) => r.groupKey.endsWith("cpu-ok"))?.bad).toBe(false);
  });

  it("a rule that could not be evaluated (nodata/error) is bad even though it is not firing — the monitoring-is-blind case", () => {
    const readings = parseRulesResponse(response, null);
    expect(readings.find((r) => r.groupKey.endsWith("couchdb-nodata"))?.bad).toBe(true);
  });

  it("a heartbeat rule is healthy while it fires, and bad once it stops — its silence is the alert", () => {
    const readings = parseRulesResponse(response, null);
    expect(readings.find((r) => r.groupKey.endsWith("/Watchdog"))?.bad).toBe(false);
    expect(readings.find((r) => r.groupKey.endsWith("/Silent watchdog"))?.bad).toBe(true);
  });

  it("keeps a group with no folder by its own name", () => {
    const readings = parseRulesResponse({ data: { groups: [{ name: "loose", rules: [{ name: "r", state: "inactive" }] }] } }, null);
    expect(readings[0].groupKey).toBe("loose/r");
  });

  it("carries the rule's own summary and runbook annotation into details, for read_alerts to hand over", () => {
    const readings = parseRulesResponse(response, null);
    const disk = readings.find((r) => r.groupKey.endsWith("disk-full"));
    expect(disk?.details).toMatchObject({ summary: "disk almost full", runbook: "https://wiki/disk", severity: "critical" });
  });

  it("a filter narrows to groups whose folder or name includes it", () => {
    const readings = parseRulesResponse(response, "Acme");
    expect(readings).toHaveLength(1);
    expect(readings[0].groupKey).toBe("Acme;prod/couchdb-nodata");
  });

  it("an empty response yields no readings, not an error", () => {
    expect(parseRulesResponse({}, null)).toEqual([]);
  });
});
