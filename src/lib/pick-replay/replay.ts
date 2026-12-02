/**
 * A pool backtest (AFK-12489, its plan's Derived 10): every stretch of a
 * span replayed through a model of the pool, five minutes at a time, each
 * given its account by a pick passed in, so another pick runs in the same
 * model unchanged.
 *
 * A stretch starts at its real time and spends as its calls did, shifted by
 * however long it waited. One that waits (a Do's, or a role's on scheduled
 * work) waits where the pick gives no account, in the order of the real
 * starts, while those behind it that the pick gives one start; any other
 * starts at once wherever the pick gives one, and waits only where it gives
 * none. A window that reaches 100% moves every stretch running on its
 * account, each rewriting its context on the account it moves to.
 */
import { pickFrom, poolOrder, type AccountPick, type PoolMember } from "../account-pick";
import { meteredCost } from "../model-prices";
import type { MeterStretch } from "../store/meter-stretches";
import type { Bucket, ReplayStretch, WindowKind } from "./data";
import type { ReplayPool } from "./pool";

export const TICK_MS = 5 * 60_000;
const HOUR_MS = 60 * 60_000;

/** A stretch running on an account, as a pick may read it. */
export interface RunningView {
  stretch: ReplayStretch;
  accountId: string;
  startedAt: number;
  /** What it has spent so far, and the time of its last call. */
  spentUsd: number;
  lastAt: number;
  /** What it spent since `from`. */
  spentSince(from: number): number;
}

/** What a pick is asked: the pool now, the work, and what runs where. */
export interface PickAsk {
  now: number;
  members: PoolMember[];
  work: { stretch: ReplayStretch; move: boolean };
  running: readonly RunningView[];
  /** Stretches that ended within the hour, which a session's reservation still holds for. */
  recent: readonly RunningView[];
  /** Every stretch of the span at its real times, for a pick that estimates from those ended before `now`. */
  stretches: readonly MeterStretch[];
  /** A window's dollars a point (0–100), where its book prices it. */
  priceOf(accountId: string, kind: WindowKind, at: number): number | null;
}

/** A pick the model runs: an account, or none and when one comes back. */
export type ReplayPick = (ask: PickAsk) => AccountPick;

/** Today's pick: the pool's order, as a spawn has it (`pickFrom`). */
export const todaysPick: ReplayPick = (ask) => pickFrom(ask.members, { now: ask.now });

export interface Move {
  at: number;
  from: string;
  to: string | null;
  /** The window that filled. */
  filled: WindowKind;
  /** The context rewritten on the account it moved to: a cache write of it, less the read it would have been. */
  rewriteUsd: number;
}

/** What became of one stretch. */
export interface StretchOutcome {
  stretch: ReplayStretch;
  /** Its account at its start, null where it never started. */
  accountId: string | null;
  /** Whether that wasn't the first account in the pool's order. */
  offFirst: boolean;
  /** How long it waited for an account, at its start and after a move found none. */
  waitedMs: number;
  moves: Move[];
}

/** The cost of rewriting `context` tokens on a new account: a write to the hour's cache, less the read it would have been. */
export function rewriteUsd(model: string, context: number): number {
  const none = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWrite5mTokens: 0, cacheWrite1hTokens: 0, webSearches: 0 };
  return meteredCost(`claude-${model}`, { ...none, cacheWrite1hTokens: context }) - meteredCost(`claude-${model}`, { ...none, cacheReadTokens: context });
}

class Run implements RunningView {
  accountId: string;
  next = 0;
  delay = 0;
  spentUsd = 0;
  lastAt: number;
  private spends: [number, number][] = [];

  constructor(
    readonly stretch: ReplayStretch,
    readonly outcome: StretchOutcome,
    readonly startedAt: number,
    accountId: string,
  ) {
    this.accountId = accountId;
    this.delay = startedAt - stretch.startAt;
    this.lastAt = startedAt;
  }

  /** The buckets due by `at`, shifted by its wait. */
  due(at: number): Bucket[] {
    const out: Bucket[] = [];
    while (this.next < this.stretch.buckets.length && this.stretch.buckets[this.next][0] + this.delay <= at) out.push(this.stretch.buckets[this.next++]);
    return out;
  }

  spent(at: number, usd: number): void {
    this.spentUsd += usd;
    this.lastAt = at;
    this.spends.push([at, usd]);
  }

  spentSince(from: number): number {
    return this.spends.reduce((sum, [at, usd]) => (at >= from ? sum + usd : sum), 0);
  }

  done(): boolean {
    return this.next >= this.stretch.buckets.length;
  }

  /** The bucket it calls with next, or its last. */
  upcoming(): Bucket {
    return this.stretch.buckets[Math.min(this.next, this.stretch.buckets.length - 1)];
  }
}

export interface ReplayRun {
  outcomes: StretchOutcome[];
  /** The tick the replay ended on. */
  endedAt: number;
}

/** The replay itself: one pool, one pick, every stretch. */
export class Replay {
  private readonly outcomes = new Map<string, StretchOutcome>();
  private readonly running = new Map<string, Run>();
  /** Ended stretches, newest last, until an hour past their last call. */
  private ended: Run[] = [];
  /** Stretches with no account, in the order of their real starts: those that start at once first. */
  private readonly queue: { stretch: ReplayStretch; arrived: number; stalled?: Run }[] = [];
  private arrived = 0;

  constructor(
    private readonly pool: ReplayPool,
    private readonly stretches: ReplayStretch[],
    private readonly pick: ReplayPick,
    private readonly history: readonly MeterStretch[],
  ) {
    for (const s of stretches) this.outcomes.set(s.id, { stretch: s, accountId: null, offFirst: false, waitedMs: 0, moves: [] });
  }

  private ask(stretch: ReplayStretch, now: number, move: boolean): AccountPick {
    return this.pick({
      now,
      members: this.pool.members(now),
      work: { stretch, move },
      running: [...this.running.values()],
      recent: this.ended,
      stretches: this.history,
      priceOf: (accountId, kind, at) => this.pool.windowAt(accountId, kind, at)?.usdPerPoint ?? null,
    });
  }

  /** Stretches whose real start has come join the line. */
  private arrive(now: number): void {
    while (this.arrived < this.stretches.length && this.stretches[this.arrived].startAt <= now) {
      this.queue.push({ stretch: this.stretches[this.arrived], arrived: now });
      this.arrived++;
    }
    // Those that start at once go first; each kind keeps the order of the real starts.
    this.queue.sort((a, b) => Number(a.stretch.waits) - Number(b.stretch.waits) || a.stretch.startAt - b.stretch.startAt);
  }

  /** Each in the line the pick gives an account starts there; one it gives none keeps its place. */
  private startQueued(now: number): void {
    for (const entry of [...this.queue]) {
      const pick = this.ask(entry.stretch, now, Boolean(entry.stalled));
      if (!pick.account) continue;
      this.queue.splice(this.queue.indexOf(entry), 1);
      if (entry.stalled) this.resume(entry.stalled, pick.account.id);
      else this.start(entry.stretch, pick.account.id, now);
    }
  }

  private start(stretch: ReplayStretch, accountId: string, now: number): void {
    const outcome = this.outcomes.get(stretch.id)!;
    outcome.accountId = accountId;
    outcome.waitedMs = now - stretch.startAt;
    outcome.offFirst = poolOrder(this.pool.members(now), { now }).usable[0]?.account.id !== accountId;
    this.running.set(stretch.id, new Run(stretch, outcome, now, accountId));
  }

  private resume(run: Run, accountId: string): void {
    run.accountId = accountId;
    const moves = run.outcome.moves;
    moves[moves.length - 1].to = accountId;
    this.running.set(run.stretch.id, run);
  }

  /** Each running stretch spends what falls due. */
  private spend(now: number): void {
    for (const run of this.running.values()) {
      for (const b of run.due(now)) {
        this.pool.spend(run.accountId, now, b[1]);
        run.spent(now, b[1]);
      }
      if (run.done()) {
        this.running.delete(run.stretch.id);
        this.ended.push(run);
      }
    }
    this.ended = this.ended.filter((run) => now - run.lastAt < HOUR_MS);
  }

  /** Every stretch on an account with a full window moves, or waits where the pick gives none. */
  private moveOffFull(now: number): void {
    for (const run of [...this.running.values()]) {
      const filled = this.pool.fullIn(run.accountId, now);
      if (!filled) continue;
      const [, , context, , model] = run.upcoming();
      const pick = this.ask(run.stretch, now, true);
      run.outcome.moves.push({ at: now, from: run.accountId, to: pick.account?.id ?? null, filled, rewriteUsd: rewriteUsd(model, context) });
      if (pick.account) run.accountId = pick.account.id;
      else this.stall(run, now);
    }
  }

  private stall(run: Run, now: number): void {
    this.running.delete(run.stretch.id);
    this.queue.unshift({ stretch: run.stretch, arrived: now, stalled: run });
  }

  /** A stretch still waiting has its calls put back a tick. */
  private holdBack(): void {
    for (const entry of this.queue) {
      if (entry.stalled) entry.stalled.delay += TICK_MS;
      if (entry.stalled) entry.stalled.outcome.waitedMs += TICK_MS;
    }
  }

  /** Whether any stretch is still to arrive, running or waiting. */
  private pending(): boolean {
    return this.arrived < this.stretches.length || this.running.size + this.queue.length > 0;
  }

  /** Replay every stretch, from the first's start, until each has ended or `until` has passed. */
  run(until: number): ReplayRun {
    let now = this.stretches[0]?.startAt ?? until;
    for (; now <= until && this.pending(); now += TICK_MS) {
      this.arrive(now);
      this.startQueued(now);
      this.spend(now);
      this.moveOffFull(now);
      this.holdBack();
      this.pool.notePeaks(now);
    }
    return { outcomes: [...this.outcomes.values()], endedAt: now };
  }
}
