import { describe, expect, it } from "vitest";
import { limitReadingsOf, readGatewayRequest } from "./log";

/** A model-in line as a cell's agent ships it, its meter's fields over `meter`. */
const line = (meter: Record<string, unknown>, over: Record<string, unknown> = {}) =>
  readGatewayRequest("cell1", "afk-gateway-x", {
    ref: "0123456789abcdef0123",
    at: "2026-11-10T09:00:00.000Z",
    layer: "model-in",
    session: "s1",
    method: "POST",
    path: "/v1/messages",
    status: 200,
    verdict: "allowed",
    meter: { account: "acct-a", status: 200, complete: true, ...meter },
    ...over,
  })!;

describe("the windows a metered response's headers gave (AFK-6151)", () => {
  const resetsAt = Math.floor(Date.now() / 1000) + 3 * 86_400;

  it("are the account's readings, at the line's own time", () => {
    const fiveHours = resetsAt - 2 * 86_400;
    expect(limitReadingsOf([line({ limits: [{ window: "five_hour", utilization: 0.96, resetsAt: fiveHours }, { window: "seven_day", utilization: 0.42, resetsAt }] })])).toEqual([
      { accountId: "acct-a", at: "2026-11-10T09:00:00.000Z", window: "five_hour", resetsAt: new Date(fiveHours * 1000).toISOString(), utilization: 0.96 },
      { accountId: "acct-a", at: "2026-11-10T09:00:00.000Z", window: "seven_day", resetsAt: new Date(resetsAt * 1000).toISOString(), utilization: 0.42 },
    ]);
  });

  it("is nothing from a line an older agent sent, an error, or a request with no account", () => {
    expect(line({}).meter?.limits).toEqual([]);
    const week = { limits: [{ window: "seven_day", utilization: 0.42, resetsAt }] };
    expect(limitReadingsOf([line({ ...week, status: 429 }), line({ ...week, account: null }), line({ ...week, account: "-" })])).toEqual([]);
  });

  it("leaves out a window it doesn't know, a figure out of range and a reset more than a week ahead", () => {
    const of = (w: Record<string, unknown>) => line({ limits: [w] }).meter?.limits;
    expect(of({ window: "one_day", utilization: 0.1, resetsAt })).toEqual([]);
    const twice = line({ limits: [{ window: "seven_day", utilization: 0.1, resetsAt }, { window: "seven_day", utilization: 0.0, resetsAt }] }).meter?.limits;
    expect(twice).toEqual([{ window: "seven_day", utilization: 0.1, resetsAt }]);
    expect(of({ window: "seven_day", utilization: -0.1, resetsAt })).toEqual([]);
    expect(of({ window: "seven_day", utilization: 11, resetsAt })).toEqual([]);
    expect(of({ window: "seven_day", utilization: "0.4", resetsAt })).toEqual([]);
    expect(of({ window: "seven_day", utilization: 0.4, resetsAt: resetsAt + 30 * 86_400 })).toEqual([]);
    expect(of({ window: "seven_day", utilization: 0.4, resetsAt: 1.5 })).toEqual([]);
    expect(of({ window: "seven_day", utilization: 1.2, resetsAt })).toEqual([{ window: "seven_day", utilization: 1.2, resetsAt }]);
  });
});
