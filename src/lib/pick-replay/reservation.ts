/**
 * The reservation as a pool backtest runs it (AFK-12490, its plan's Derived
 * 10): `pickFrom` asked for room kept, every stretch running or ended within
 * the hour holding its reservation, and the estimates read hourly from the
 * stretches that ended before each hour, as the hub's leader reads them.
 *
 * A stretch that waits (a Do's, or a role's on scheduled work) waits where no
 * account fits it; any other, and every move off a full window, takes the
 * first account with room where none fits.
 */
import { pickFrom } from "../account-pick";
import { expectedCost, reservedByAccount, type Holder, type RoomTuning } from "../account-room";
import { stretchCostOf, stretchCostsAt, type StretchCosts } from "../stretch-costs";
import type { ReplayStretch } from "./data";
import type { PickAsk, ReplayPick, RunningView } from "./replay";

const HOUR = 3_600_000;

/** A session's work under one job: what holds a reservation, and what one leaves out as its own. */
const holderOf = (s: ReplayStretch) => `${s.sessionId}|${s.job}`;

/** The pick with room kept at `tuning`. */
export function reservationPick(tuning: RoomTuning): ReplayPick {
  let costs: StretchCosts | null = null;
  const expected = (s: ReplayStretch) => expectedCost(costs ? stretchCostOf(costs, s.job, s.size) : null, tuning);
  const holder = (r: RunningView, now: number): Holder => ({
    sessionId: holderOf(r.stretch),
    accountId: r.accountId,
    expected: expected(r.stretch),
    stretchUsd: r.spentUsd,
    recentUsd: r.spentSince(now - tuning.recentMs),
    lastCallAt: r.lastAt,
    canRunAgain: true,
  });
  return (ask: PickAsk) => {
    const hour = Math.floor(ask.now / HOUR) * HOUR;
    if (costs?.at !== hour) costs = stretchCostsAt(ask.stretches, hour);
    const holders = [...ask.running, ...ask.recent].map((r) => holder(r, ask.now));
    const reserved = reservedByAccount(holders, null, ask.now, holderOf(ask.work.stretch));
    return pickFrom(ask.members, {
      now: ask.now,
      room: {
        need: expected(ask.work.stretch),
        reserved: (id) => reserved.get(id) ?? 0,
        priceOf: (id, kind) => ask.priceOf(id, kind, ask.now),
        waits: ask.work.stretch.waits && !ask.work.move,
      },
    });
  };
}
