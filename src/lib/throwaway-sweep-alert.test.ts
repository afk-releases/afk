import { describe, expect, it } from "vitest";
import type { ToolCall } from "./domain/declared-tools";
import { SWEPT_WITHIN_MS } from "./afk-tools/throwaway-swept";
import { SWEEP_STALE_MS, throwawayEgressReading, throwawaySpendReading, throwawaySweepReading } from "./throwaway-sweep-alert";

const NOW = Date.parse("2026-11-04T01:00:00.000Z");
const min = 60_000;

/** A call of the tool, `ago` minutes before NOW, as the sweep records one. */
function call(id: string, state: ToolCall["state"], ago: number, opts: { step?: string; action?: string; output?: string } = {}): ToolCall {
  const started = NOW - ago * min;
  return {
    id,
    productId: "p",
    tool: "terraform-throwaway",
    step: opts.step ?? "hub-infra",
    args: { action: opts.action ?? "sweep" },
    command: ["afk:terraform-throwaway", "action=sweep"],
    sessionId: null,
    job: "clock",
    state,
    reason: null,
    exitCode: state === "ok" ? 0 : state === "failed" ? 1 : null,
    output: opts.output ?? null,
    startedAt: new Date(started).toISOString(),
    endedAt: state === "running" ? null : new Date(started + min).toISOString(),
  };
}

const read = (calls: ToolCall[], now = NOW) => throwawaySweepReading("terraform-throwaway", "hub-infra", calls, now);

describe("the sandbox sweep's reading (AFK-4830)", () => {
  it("says nothing of a step with no sweep call, whatever else the tool ran", () => {
    expect(read([])).toBeNull();
    expect(read([call("a", "ok", 5, { action: "apply" }), call("b", "failed", 10, { step: "other" })])).toBeNull();
  });

  it("reads good while the newest sweeps end ok", () => {
    expect(read([call("c2", "ok", 5), call("c1", "ok", 15)])).toMatchObject({ groupKey: "throwaway_sweep:terraform-throwaway:hub-infra", bad: false });
  });

  it("wakes nobody on a lone failure the next sweep may clear", () => {
    expect(read([call("f1", "failed", 5), call("o1", "ok", 15)])!.bad).toBe(false);
  });

  it("reads bad from the second failure in a row, with both calls, the last ok and when applies stop", () => {
    const r = read([call("f2", "failed", 5, { output: "line\nERROR 409 ScopeLocked afk-sandbox-egress-rg" }), call("run", "interrupted", 10), call("f1", "failed", 15), call("o1", "ok", 25)])!;
    expect(r.bad).toBe(true);
    expect(r.label).toBe("terraform-throwaway's sweep on hub-infra has failed 2 times in a row; applies refused from 02:36 UTC");
    expect(r.details).toMatchObject({
      failures: 2,
      failedCall: "f2",
      firstFailedCall: "f1",
      lastOkCall: "o1",
      lastOkAt: new Date(NOW - 24 * min).toISOString(),
      appliesRefusedFrom: new Date(NOW - 24 * min + SWEPT_WITHIN_MS).toISOString(),
      output: "line\nERROR 409 ScopeLocked afk-sandbox-egress-rg",
    });
    expect(r.details!.runbook).toMatch(/keep/);
  });

  it("reads good again once a sweep ends ok after failures", () => {
    expect(read([call("o2", "ok", 2), call("f2", "failed", 5), call("f1", "failed", 15), call("o1", "ok", 25)])!.bad).toBe(false);
  });

  it("reads bad once no sweep has ended ok for half the gate's window, though the newest is still running", () => {
    const okAgo = SWEEP_STALE_MS / min + 5;
    const r = read([call("hung", "running", okAgo - 3), call("o1", "ok", okAgo + 1)])!;
    expect(r.bad).toBe(true);
    expect(r.details).toMatchObject({ stale: true, failures: 0, newestCall: "hung", newestState: "running", lastOkCall: "o1" });
    expect(r.label).toMatch(/hasn't ended ok since/);
    // Within the hour it stays good.
    expect(read([call("run", "running", 5), call("o1", "ok", 20)])!.bad).toBe(false);
  });

  it("reads applies as refused now where no ok sweep is among the calls, or its window has passed", () => {
    const never = read([call("f2", "failed", 70), call("f1", "failed", 80)])!;
    expect(never.details).toMatchObject({ lastOkCall: null, appliesRefusedFrom: null });
    expect(never.label).toMatch(/applies refused now$/);
    const past = read([call("f2", "failed", 5), call("f1", "failed", 15), call("o1", "ok", 200)])!;
    expect(past.label).toMatch(/applies refused now$/);
  });
});

describe("the sandbox's egress list on the same source (AFK-9162)", () => {
  const S = Math.floor(NOW / 1000);
  const egress = (readAgoS: number | null) =>
    `afk-throwaway: mode=apply\nAFK-EGRESS-LIST: ${JSON.stringify({ appliance: "192.0.2.10", seen_at: S, state: { read_at: readAgoS === null ? null : S - readAgoS, tried_at: S - 20, failure: readAgoS === 30 ? null : { reason: "auth", status: 403, code: "AuthorizationFailed" }, names: null, suffixes: null } })}`;
  const readEgress = (calls: ToolCall[]) => throwawayEgressReading("terraform-throwaway", "hub-infra", calls);

  it("says nothing where no call on the step carries a reading", () => {
    expect(readEgress([call("s", "ok", 5), call("a", "ok", 10, { action: "apply", output: "Apply complete" }), call("o", "ok", 12, { step: "other", action: "apply", output: egress(7200) })])).toBeNull();
    expect(readEgress([call("u", "ok", 5, { action: "apply", output: `AFK-EGRESS-LIST: ${JSON.stringify({ appliance: "192.0.2.10", seen_at: S, unread: "no answer from the appliance" })}` })])).toBeNull();
  });

  it("reads bad where the newest reading found the list stale or never read, with the call and the failure", () => {
    const r = readEgress([call("s", "ok", 2), call("a2", "failed", 5, { action: "apply", output: egress(7200) }), call("a1", "ok", 60, { action: "apply", output: egress(30) })]);
    expect(r).toMatchObject({ groupKey: "throwaway_egress:terraform-throwaway:hub-infra", bad: true, details: { call: "a2", appliance: "192.0.2.10", failure: { reason: "auth", status: 403, code: "AuthorizationFailed" }, staleAfterMinutes: 10 } });
    expect(r?.label).toMatch(/^STALE: .* 2 h before this reading/);
    expect(readEgress([call("a", "ok", 5, { action: "apply", output: egress(null) })])?.bad).toBe(true);
  });

  it("reads good once the newest reading is fresh", () => {
    expect(readEgress([call("a2", "ok", 5, { action: "apply", output: egress(30) }), call("a1", "ok", 60, { action: "apply", output: egress(7200) })])).toMatchObject({ bad: false, groupKey: "throwaway_egress:terraform-throwaway:hub-infra" });
  });
});

describe("the egress list read before a cluster, on the same group (AFK-9426)", () => {
  const S = Math.floor(NOW / 1000);
  const state = (readAgoS: number | null, seenAgoS = 0) => ({ appliance: "192.0.2.10", seen_at: S - seenAgoS, state: { read_at: readAgoS === null ? null : S - seenAgoS - readAgoS, tried_at: S - seenAgoS - 20, failure: readAgoS === 30 ? null : { reason: "auth", status: 403, code: "AuthorizationFailed" }, names: null, suffixes: null } });
  const line = (prefix: string, o: object) => `${prefix}: ${JSON.stringify(o)}`;
  /** A refused apply as the tool stores it: its head, the job's failure and pod states, then the log's tail. */
  const refusal = (pre: object) =>
    [
      "apply of hub-infra (afk-deploy at 0123456789ab) in afk-tw-afk-1-x:",
      "job tw-apply-afk-tw-afk-1-x-1 failed",
      "pod tw-apply-afk-tw-afk-1-x-1-abcde: Failed",
      "  throwaway: terminated (Error, exit 3), 0 restarts",
      "afk-throwaway: mode=apply group=afk-tw-afk-1-x root=hub-infra",
      "AFK-EGRESS-READ: azurerm_kubernetes_cluster.this, in slot tw0, waits on a read of the appliance at 192.0.2.10 from a VM there",
      'AFK-PROBE: {"vm":"deleted","nic":"deleted","disk":"deleted"}',
      line("AFK-EGRESS-PRE", pre),
      "REFUSED: STALE: the sandbox's egress appliance (192.0.2.10) ..., so azurerm_kubernetes_cluster.this is not made and nothing is applied",
    ].join("\n");
  const readEgress = (calls: ToolCall[]) => throwawayEgressReading("terraform-throwaway", "hub-infra", calls);

  it("reads a refused apply's stale read bad, naming the call, and a fresh one good", () => {
    const bad = readEgress([call("s", "ok", 1), call("r", "failed", 5, { action: "apply", output: refusal(state(7200)) })]);
    expect(bad).toMatchObject({ groupKey: "throwaway_egress:terraform-throwaway:hub-infra", bad: true, details: { call: "r", line: "AFK-EGRESS-PRE", failure: { reason: "auth" } } });
    expect(bad?.label).toMatch(/^STALE: .* 2 h before this reading/);
    expect(readEgress([call("r", "failed", 5, { action: "apply", output: refusal(state(30)) })])).toMatchObject({ bad: false });
  });

  it("reads a fresh read before the cluster good where the after-apply line has no state", () => {
    const out = [line("AFK-EGRESS-PRE", state(30, 60)), "Apply complete! Resources: 3 added, 0 changed, 0 destroyed.", line("AFK-EGRESS-LIST", { appliance: "192.0.2.10", seen_at: S, unread: "no answer from the appliance" })].join("\n");
    expect(readEgress([call("a", "ok", 5, { action: "apply", output: out })])).toMatchObject({ bad: false });
  });

  it("judges the newest reading by when it was seen, not by when its call started", () => {
    // An apply started first and printed its after-apply line last.
    const late = (readAgoS: number) => call("a", "ok", 120, { action: "apply", output: line("AFK-EGRESS-LIST", state(readAgoS, 60)) });
    const refused = (readAgoS: number) => call("r", "failed", 10, { action: "apply", output: refusal(state(readAgoS, 540)) });
    expect(readEgress([refused(30), late(7200)])).toMatchObject({ bad: true, details: { call: "a", line: "AFK-EGRESS-LIST" } });
    expect(readEgress([refused(7200), late(30)])).toMatchObject({ bad: false });
  });

  it("leaves the group on the older reading where a refusal's read has no state", () => {
    const older = call("a", "ok", 60, { action: "apply", output: line("AFK-EGRESS-LIST", state(7200, 3600)) });
    const unread = call("r", "failed", 5, { action: "apply", output: refusal({ appliance: "192.0.2.10", seen_at: S, unread: "no answer from the appliance" }) });
    expect(readEgress([unread, older])).toMatchObject({ bad: true, details: { call: "a" } });
    expect(readEgress([unread])).toBeNull();
  });
});

describe("the sandbox's spend pace on the same source (AFK-11138)", () => {
  /** An apply that read the sandbox's spend at `iso`, as throwaway.sh prints it, or a sweep where spent is null. */
  const at = (id: string, iso: string, spent: number | null, opts: { step?: string; currency?: string } = {}): ToolCall => ({
    ...call(id, "ok", 0, { step: opts.step, action: spent === null ? "sweep" : "apply" }),
    output:
      spent === null
        ? "swept"
        : `afk-throwaway: mode=apply\nAFK-SPEND: Cost Management is throttling; asking again in 7s\nAFK-SPEND: ${spent} ${opts.currency ?? "GBP"} this month, against 200 ${opts.currency ?? "GBP"}\nApply complete!`,
    startedAt: iso,
    endedAt: iso,
  });
  const readSpend = (calls: ToolCall[], now: string) => throwawaySpendReading("terraform-throwaway", "hub-infra", calls, Date.parse(now));

  it("says nothing of a step with no call", () => {
    expect(readSpend([], "2026-12-09T12:00:00Z")).toBeNull();
    expect(readSpend([at("o", "2026-12-09T11:00:00Z", 50, { step: "other" })], "2026-12-09T12:00:00Z")).toBeNull();
  });

  it("reads bad, once, with its figures, where the month's pace would pass the line before the month ends", () => {
    // 72 GBP by 8 Dec 12:00 is 7.5 days of 31: a pace of 297.60 GBP, reaching 200 about 21 Dec.
    const r = readSpend([at("s", "2026-12-08T12:10:00Z", null), at("a2", "2026-12-08T12:00:00Z", 72), at("a1", "2026-12-08T09:00:00Z", 60)], "2026-12-08T12:15:00Z")!;
    expect(r).toMatchObject({
      groupKey: "throwaway_spend:terraform-throwaway:hub-infra",
      bad: true,
      details: { call: "a2", spent: 72, ceiling: 200, currency: "GBP", monthEndsAt: "2027-01-01T00:00:00.000Z" },
    });
    expect(r.details!.pace).toBeCloseTo(297.6, 5);
    expect(r.label).toBe("the sandbox has spent 72.00 GBP by 8 Dec, a pace of 297.60 GBP this month against its 200.00 GBP line, which it reaches about 21 Dec");
    expect(r.details!.runbook).toMatch(/Ops policy/);
  });

  it("keeps good at a slower pace, naming the figures", () => {
    const r = readSpend([at("a", "2026-12-16T00:00:00Z", 90)], "2026-12-16T01:00:00Z")!;
    expect(r.bad).toBe(false);
    expect(r.label).toBe("the sandbox has spent 90.00 GBP of its 200.00 GBP line this month, a pace of 186.00 GBP");
  });

  it("judges no pace in the month's first day, but spend at the line reads bad from the first hour", () => {
    expect(readSpend([at("a", "2026-12-01T06:00:00Z", 30)], "2026-12-01T07:00:00Z")).toMatchObject({ bad: false, details: { pace: null } });
    const over = readSpend([at("a", "2026-12-01T06:00:00Z", 200.4)], "2026-12-01T07:00:00Z")!;
    expect(over.bad).toBe(true);
    expect(over.label).toBe("the sandbox has spent 200.40 GBP this month, at or past its 200.00 GBP line: applies refused until the month turns");
  });

  it("starts afresh in a new month, whatever the last month's line read", () => {
    const calls = [at("s", "2027-01-01T00:20:00Z", null), at("a", "2026-12-28T12:00:00Z", 199)];
    expect(readSpend(calls, "2026-12-28T13:00:00Z")!.bad).toBe(true);
    expect(readSpend(calls, "2027-01-01T00:30:00Z")).toMatchObject({ bad: false, label: "no apply has read the sandbox's spend this month" });
  });

  it("reads nothing, so the group stands as it read, where every call read is this month's and none carries a line", () => {
    // The tool's newest calls are all sweeps since the month's last apply, which sits past the read.
    const sweeps = Array.from({ length: 500 }, (_, i) => at(`s${i}`, new Date(Date.parse("2026-12-20T00:00:00Z") - i * 10 * 60_000).toISOString(), null));
    expect(readSpend(sweeps, "2026-12-20T00:05:00Z")).toBeNull();
    // Once the read reaches back past the month's start, no line in it means none this month.
    expect(readSpend([...sweeps, at("old", "2026-11-30T12:00:00Z", 199)], "2026-12-20T00:05:00Z")).toMatchObject({ bad: false, label: "no apply has read the sandbox's spend this month" });
  });

  it("reads another currency's line in its own currency", () => {
    expect(readSpend([at("a", "2026-12-20T00:00:00Z", 12.5, { currency: "USD" })], "2026-12-20T01:00:00Z")!.label).toMatch(/12\.50 USD of its 200\.00 USD line/);
  });
});
