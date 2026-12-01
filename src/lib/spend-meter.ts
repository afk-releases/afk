import type { ClockSpec } from "./clock";
import { METERED_LABEL, SHORTFALL_FLOOR_USD } from "./gateway/meter";
import { whereSessionSits } from "./eval-spend";
import { log } from "./log";
import { spawnedAccountOf } from "./session-pick";
import { cutCoveredMeterRows, meteredShortfalls } from "./store/bound/gateway-log";
import { getSession } from "./store/bound/sessions";
import { recordSpend } from "./store/bound/spend";

/**
 * The ledger against the gateway's meter (AFK-5730).
 *
 * Every figure the ledger holds for a session's turns comes from its pod:
 * the CLI's own `total_cost_usd`, sent through the runner's outbox. Code in
 * the pod holds the runner's token and its gateway token, so it could post
 * a gap over a turn's result, or call the model itself and report nothing.
 * The cell's gateway meters every model response outside the pod
 * (`model_meter`, priced in `model-prices.ts`), and this is where the two
 * meet, so a session's own tools can't lower what the ledger, the spend
 * ceiling or an account's budgets read (the Security standard's *Limits*).
 *
 * - **Live:** the ceiling and the budgets add each session's metered
 *   dollars past its ledger rows over the same span (`meteredExcess`), so a
 *   turn that never ends, or never reports, still counts as it spends.
 * - **Written:** once a session is quiet (its turn over, nothing metered
 *   for `QUIET_MS`), this sweep writes what its ledger is short of as a row
 *   of its own (`session`, labelled `METERED_LABEL`), so the Spend page and
 *   every later reading hold it, and the live excess falls back to nothing.
 *   A session mid-turn is left alone: its turn's own row is still to come,
 *   and the live excess carries it meanwhile.
 *
 * An honest session's pod reports what the meter counts, to the cent: the
 * CLI prices at list as `model-prices.ts` does. So a written row is spend
 * the pod didn't report, a stream cut off before its end (charged at its
 * ceiling where its pod ended it, `cutOutputTokens`), or a rate the table
 * has wrong; each is named in the log.
 */

/** How long with nothing metered before a session's shortfall is written: the gateway's log ships every ten seconds. */
export const QUIET_MS = 3 * 60_000;
/** How far back a session's metering makes it a candidate. Its whole metering is weighed once it is. */
const LOOKBACK_MS = 8 * 24 * 3600_000;
/** A session whose turn has ended: what it has spent is all reported, if it was going to be. */
const QUIET_STATUSES = new Set(["idle", "ended", "error"]);

/** Cut each quiet session's written rows to what its ledger is still short of (AFK-10960). */
async function cutCovered(now: number): Promise<void> {
  const cut = await cutCoveredMeterRows({
    since: new Date(now - LOOKBACK_MS).toISOString(),
    quietSince: new Date(now - QUIET_MS).toISOString(),
    statuses: [...QUIET_STATUSES],
    now: new Date(now).toISOString(),
  });
  for (const sessionId of cut) {
    log.info("spend-meter", `session ${sessionId}'s ledger now reports spend written for it from the gateway's meter: its metered rows were cut`);
  }
}

/** Cut what each session's ledger now covers, then write each quiet session's shortfall as a row of its own. How many were written. */
export async function writeShortfalls(now = Date.now()): Promise<number> {
  await cutCovered(now);
  const short = await meteredShortfalls({
    since: new Date(now - LOOKBACK_MS).toISOString(),
    quietSince: new Date(now - QUIET_MS).toISOString(),
    floor: SHORTFALL_FLOOR_USD,
    now: new Date(now).toISOString(),
  });
  let written = 0;
  for (const s of short) {
    if (!QUIET_STATUSES.has(s.status)) continue;
    const session = await getSession(s.sessionId);
    if (!session) continue;
    const where = await whereSessionSits(session.altitude, session.attachId);
    const accountId = s.accountId ?? (await spawnedAccountOf(s.sessionId))?.id ?? null;
    const row = await recordSpend({
      source: "session",
      at: new Date(now).toISOString(),
      sessionId: s.sessionId,
      productId: where.productId ?? (s.productId?.startsWith("client-") ? null : s.productId),
      todoId: where.todoId,
      accountId,
      label: METERED_LABEL,
      costUsd: s.shortUsd,
    });
    if (row) {
      written++;
      log.warn("spend-meter", `session ${s.sessionId}'s ledger was $${s.shortUsd.toFixed(4)} short of what the gateway metered: written as its own row`);
    }
  }
  return written;
}

/** The meter's sweep: every five minutes, from five minutes after boot. */
export const spendMeterClock: ClockSpec = {
  name: "spend meter sweep",
  everyMs: 5 * 60_000,
  first: 5 * 60_000,
  tick: () => writeShortfalls(),
};
