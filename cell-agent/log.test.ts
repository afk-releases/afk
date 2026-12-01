import { describe, expect, it } from "vitest";
import { formatLine, LINE_FIELDS } from "../src/lib/log.ts";
import { logLine } from "./agent.mts";

const NOW = new Date("2026-10-30T04:00:00.000Z");

describe("the cell agent's log (AFK-2224)", () => {
  it("holds the cell agent's lines to the server's fields, but the request it never serves", () => {
    const agent = JSON.parse(logLine("joined as cell c1", "warn", { json: true, now: NOW }));
    const server = JSON.parse(formatLine("warn", "cell-agent", "joined as cell c1", undefined, { json: true, now: NOW }));
    expect(Object.keys(agent).sort()).toEqual(Object.keys(server).sort());
    expect(Object.keys(agent).sort()).toEqual(LINE_FIELDS.filter((f) => f !== "request").sort());
    expect(agent).toMatchObject({ time: NOW.toISOString(), level: "warn", module: "cell-agent", message: "joined as cell c1" });
    expect(logLine("joined as cell c1", "info", { json: false })).toBe("[cell-agent] joined as cell c1");
  });
});
