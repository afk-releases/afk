import type { ClockSpec } from "../clock";
import { pruneGatewayRequests } from "../store/bound/gateway-log";
import { getSetting } from "../store/bound/settings";
import { GATEWAY_COUNT_DAYS, GATEWAY_LOG_DAYS, GATEWAY_LOG_DAYS_SETTING } from "./log";
import { gatewayRetentionBefore } from "../retention";
import { log } from "../log";
import type { AlertReading } from "../store/alert-poll";

/**
 * The gateway's request log, kept as AFK-870 settled (AFK-1000): full rows
 * for the setting `gateway_log_days` (90 by default), daily counts for a
 * year. Hourly, in small batches, so no one delete holds the table. The
 * record's retention (AFK-1063, `../retention.ts`), where set, may cut the
 * full rows sooner, though never inside 90 days, and never the counts.
 */

const HOUR_MS = 3600_000;
/** Rows a delete takes at once, so no one statement holds the table. */
const BATCH = 5000;
/**
 * How long one hourly sweep may prune (AFK-8998): a twelfth of the hour
 * between sweeps, so a sweep is done long before the next. It deletes
 * until every row past its keep is gone, both tables, rather than to a
 * count of batches; one that runs out of time first leaves the rest for the
 * next hour and says so (`gatewaySweepReading`), so a log that grows past
 * what an hour's sweep can delete is told rather than left to grow.
 */
export const PRUNE_BUDGET_MS = 5 * 60_000;
const DAY_MS = 24 * HOUR_MS;

/** How the last sweep in this process ended: what it pruned, and whether it ran out of time with rows still past their keep. */
export interface GatewaySweep {
  at: string;
  pruned: number;
  behind: boolean;
  /** Sweeps in a row that ran out of time. */
  behindRuns: number;
}

const sweeps = globalThis as unknown as { __afkGatewaySweep?: GatewaySweep };

/** The last sweep in this process, or null before the first. */
export const lastGatewaySweep = (): GatewaySweep | null => sweeps.__afkGatewaySweep ?? null;

/** How many days of full rows this AFK keeps. */
export async function gatewayLogDays(): Promise<number> {
  const v = Number(await getSetting(GATEWAY_LOG_DAYS_SETTING));
  return Number.isFinite(v) && v >= 1 ? Math.floor(v) : GATEWAY_LOG_DAYS;
}

export async function sweepGatewayLog(now = Date.now(), budgetMs = PRUNE_BUDGET_MS, clock: () => number = Date.now): Promise<GatewaySweep> {
  const kept = now - (await gatewayLogDays()) * DAY_MS;
  const retained = (await gatewayRetentionBefore(new Date(now)))?.getTime() ?? -Infinity;
  const before = new Date(Math.max(kept, retained)).toISOString();
  const daysBefore = new Date(now - GATEWAY_COUNT_DAYS * DAY_MS).toISOString();
  const started = clock();
  let pruned = 0;
  let behind = false;
  for (;;) {
    const n = await pruneGatewayRequests(before, BATCH, daysBefore);
    pruned += n.rows + n.meter;
    // Done once both tables came back short of a batch: the meter's rows are as due as the requests'.
    if (n.rows < BATCH && n.meter < BATCH) break;
    if (clock() - started >= budgetMs) {
      behind = true;
      break;
    }
  }
  const sweep = { at: new Date(clock()).toISOString(), pruned, behind, behindRuns: behind ? (lastGatewaySweep()?.behindRuns ?? 0) + 1 : 0 };
  sweeps.__afkGatewaySweep = sweep;
  if (behind) log.warn("gateway", `the gateway log's sweep pruned ${pruned} rows in ${Math.round(budgetMs / 60_000)} min and still has rows past their keep: the rest wait for the next hour`);
  return sweep;
}

export const GATEWAY_SWEEP_GROUP_KEY = "hub-server:gateway-log-sweep";

const GATEWAY_SWEEP_RUNBOOK =
  "The leader prunes the gateway's request log (gateway_requests, and model_meter's rows past a year) hourly, in batches of 5,000, for at most 5 minutes (PRUNE_BUDGET_MS, src/lib/gateway/sweep.ts, AFK-8998). A sweep that runs out of time leaves the rest for the next hour; two in a row mean the cells' gateways write rows faster than an hour's sweep deletes them, so the tables grow. Read how many rows a day the gateways write (`query_history`: count of gateway_requests by day), and shorten the keep (`gateway_log_days`), or raise the budget or the batch by a change to afk.";

/** The last sweep, as the hub_server source reads it: bad once two sweeps in a row ran out of time with rows past their keep. Null before the first sweep here. */
export function gatewaySweepReading(sweep: GatewaySweep | null = lastGatewaySweep()): AlertReading | null {
  if (!sweep) return null;
  return {
    groupKey: GATEWAY_SWEEP_GROUP_KEY,
    label: sweep.behind
      ? `The gateway log's sweep ran out of time ${sweep.behindRuns} hour${sweep.behindRuns === 1 ? "" : "s"} in a row with rows past their keep (${sweep.pruned} pruned at ${sweep.at.slice(11, 16)} UTC)`
      : `The gateway log's sweep pruned every row past its keep (${sweep.pruned} at ${sweep.at.slice(11, 16)} UTC)`,
    bad: sweep.behindRuns >= 2,
    details: { ...sweep, runbook: GATEWAY_SWEEP_RUNBOOK },
  };
}

/** The gateway log's clock: hourly, from an hour after boot. */
export const gatewayLogClock: ClockSpec = {
  name: "gateway log sweep",
  everyMs: HOUR_MS,
  first: HOUR_MS,
  tick: () => sweepGatewayLog(),
};

const EGRESS_TICK_MS = 10 * 60_000;
let egressTicks = 0;

/**
 * Allow-lists' upkeep (AFK-1006), every ten minutes: Reading CI's tokens
 * minted again before their hour runs out, read uses' keys (AFK-9815) before theirs, environments' driver tokens
 * (AFK-1367) before their day does, pinned copies' (AFK-3726) before their
 * two hours do, Kiro sign-ins' access tokens (AFK-8027) before their hour does, ended copies', lapsed proof leases (AFK-6794), a standing steps lease's fixture writer token (AFK-9602) before its hour runs out and lapsed staging cluster reads (AFK-7223) forgotten, slots the orders no longer name written empty (AFK-7954), and, once an hour, research
 * fetches counted into suggestions for the Security lead to judge.
 */
export const egressClock: ClockSpec = {
  name: "egress sweep",
  everyMs: EGRESS_TICK_MS,
  first: EGRESS_TICK_MS,
  tick: async () => {
    const { refreshCiTokens } = await import("./ci-token");
    await refreshCiTokens().catch((e) => log.warn("gateway", `Reading CI's tokens: ${(e as Error).message}`));
    // A client's read uses' keys (AFK-9815): an App's minted again before its hour runs out, and a gone use's written empty.
    const { refreshReadTokens } = await import("./read-token");
    await refreshReadTokens().catch((e) => log.warn("gateway", `read uses' keys: ${(e as Error).message}`));
    const { refreshEnvironmentTokens } = await import("./environment-token");
    await refreshEnvironmentTokens().catch((e) => log.warn("gateway", `environments' driver tokens: ${(e as Error).message}`));
    // Kiro sign-ins' access tokens (AFK-8027), renewed before their hour runs out and written to their slots.
    const { renewKiroSignIns } = await import("../kiro-signin");
    await renewKiroSignIns().catch((e) => log.warn("gateway", `Kiro sign-ins: ${(e as Error).message}`));
    const { refreshCopyTokens } = await import("./copy-driver");
    await refreshCopyTokens().catch((e) => log.warn("gateway", `pinned copies' driver tokens: ${(e as Error).message}`));
    const { refreshStagingTokens } = await import("./staging-driver");
    await refreshStagingTokens().catch((e) => log.warn("gateway", `staging places' driver tokens: ${(e as Error).message}`));
    const { forgetLapsedProofLeases } = await import("./proof-driver");
    await forgetLapsedProofLeases().catch((e) => log.warn("gateway", `proofs' driver leases: ${(e as Error).message}`));
    // A standing steps lease's fixture writer token (AFK-9602), minted again before its hour runs out.
    const { refreshFixtureWriterTokens } = await import("./fixture-writer");
    await refreshFixtureWriterTokens().catch((e) => log.warn("gateway", `fixture writer tokens: ${(e as Error).message}`));
    const { forgetLapsedStagingClusterLeases } = await import("./staging-cluster");
    await forgetLapsedStagingClusterLeases().catch((e) => log.warn("gateway", `staging clusters' read leases: ${(e as Error).message}`));
    const { forgetLapsedAzureReaderLeases } = await import("./azure-reader");
    await forgetLapsedAzureReaderLeases().catch((e) => log.warn("gateway", `Azure's reader's leases: ${(e as Error).message}`));
    // Slots the orders no longer name (AFK-7954), written empty and forgotten.
    const { clearDroppedSlots } = await import("./orders");
    await clearDroppedSlots().catch((e) => log.warn("gateway", `dropped slots: ${(e as Error).message}`));
    if (egressTicks++ % 6 === 0) {
      const { sweepSuggestions } = await import("./suggestions");
      await sweepSuggestions().catch((e) => log.warn("gateway", `allow-list suggestions: ${(e as Error).message}`));
    }
  },
};
