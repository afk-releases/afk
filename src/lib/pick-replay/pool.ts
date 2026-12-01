/**
 * The pool a backtest replays through (AFK-12489): its members at each
 * moment, with the ceilings then in force or every one at 100%, each
 * member's windows as the replay has filled them, and the line its pick
 * reads (`PoolMember`).
 */
import type { PoolMember } from "../account-pick";
import type { Account } from "../domain/clients";
import type { PoolChange, ReplayAccount, WindowKind } from "./data";
import { monthAt, usageOf, type Segment } from "./windows";

/** The ceilings a run holds: each member's as the pool's changes set them, or none at all. */
export type Ceilings = "then" | "none";

function accountOf(a: ReplayAccount): Account {
  return {
    id: a.id,
    name: a.name,
    provider: a.provider,
    tokenPath: "",
    providerSettings: {},
    modelMap: {},
    isDefault: false,
    tokenRefusedAt: null,
    holder: null,
    budgets: { daily: null, weekly: null, monthly: null },
    providerStop: null,
    usageLimit: null,
    credentialUnreadable: null,
    toolsByCommand: false,
    createdAt: new Date(0).toISOString(),
  };
}

export class ReplayPool {
  private readonly accounts: Map<string, Account>;
  private readonly windows = new Map<string, Segment[]>();
  private readonly changes: PoolChange[];

  constructor(accounts: ReplayAccount[], changes: PoolChange[], segments: Segment[], readonly ceilings: Ceilings) {
    this.accounts = new Map(accounts.map((a) => [a.id, accountOf(a)]));
    this.changes = [...changes].sort((a, b) => a.at - b.at);
    for (const s of segments) {
      const key = `${s.accountId}|${s.kind}`;
      this.windows.set(key, [...(this.windows.get(key) ?? []), s]);
    }
  }

  /** The window of `kind` holding `at`: the latest to open of those running then. */
  windowAt(accountId: string, kind: WindowKind, at: number): Segment | null {
    let best: Segment | null = null;
    const holding = (this.windows.get(`${accountId}|${kind}`) ?? []).filter((s) => s.from <= at && at < s.endsAt);
    for (const s of holding) if (!best || s.from >= best.from) best = s;
    return best;
  }

  /** Every window an account's spend at `at` fills. */
  private running(accountId: string, at: number): Segment[] {
    return (["seven_day", "five_hour"] as const).flatMap((k) => this.windowAt(accountId, k, at) ?? []);
  }

  /** The replay's spend on an account: points in each window it runs in, on that window's price. */
  spend(accountId: string, at: number, usd: number): void {
    for (const s of this.running(accountId, at)) if (s.usdPerPoint) s.points += usd / s.usdPerPoint;
  }

  /** The window an account is full in at `at`, the five hours first; null where none is. */
  fullIn(accountId: string, at: number): WindowKind | null {
    const five = this.windowAt(accountId, "five_hour", at);
    if (five && usageOf(five, at) >= 1) return "five_hour";
    const week = this.windowAt(accountId, "seven_day", at);
    return week && usageOf(week, at) >= 1 ? "seven_day" : null;
  }

  /** The members and their ceilings in force at `at`, in the pool's order. */
  membersIn(at: number): { accountId: string; stopAt: number | null }[] {
    let current: PoolChange | undefined;
    for (const c of this.changes) if (c.at <= at) current = c;
    return current?.members ?? this.changes[0]?.members ?? [];
  }

  /** A member as the pick reads it at `at`. */
  memberAt(accountId: string, stopAt: number | null, at: number): PoolMember {
    const account = this.accounts.get(accountId)!;
    const five = this.windowAt(accountId, "five_hour", at);
    const fiveHour = five ? { utilization: usageOf(five, at), resetsAt: new Date(five.resetsAt).toISOString() } : null;
    // A full five hours stamps the account out of usage until they reset, as a refused turn does.
    const usageLimit = fiveHour && fiveHour.utilization >= 1 ? { at: new Date(at).toISOString(), until: fiveHour.resetsAt } : null;
    return { account: { ...account, usageLimit }, stopAt: this.ceilings === "none" ? null : stopAt, week: this.weekOf(accountId, at), fiveHour, budget: null };
  }

  private weekOf(accountId: string, at: number): PoolMember["week"] {
    const credits = this.windowAt(accountId, "monthly_credits", at);
    if (credits) return { ...monthAt(credits, at), monthly: true };
    const week = this.windowAt(accountId, "seven_day", at);
    return week ? { utilization: usageOf(week, at), resetsAt: new Date(week.resetsAt).toISOString() } : null;
  }

  /** Every member as the pick reads it at `at`. */
  members(at: number): PoolMember[] {
    return this.membersIn(at).map((m) => this.memberAt(m.accountId, m.stopAt, at));
  }

  /** The ceiling a member holds at `at`, 0–1. */
  ceilingOf(accountId: string, at: number): number {
    if (this.ceilings === "none") return 1;
    return (this.membersIn(at).find((m) => m.accountId === accountId)?.stopAt ?? 100) / 100;
  }

  /** Each week's furthest reading past its member's ceiling, in points, as the replay reaches it. */
  readonly pastCeiling = new Map<Segment, number>();

  /** Note how far past its ceiling each member's week reads now. */
  notePeaks(at: number): void {
    for (const m of this.membersIn(at)) {
      const week = this.windowAt(m.accountId, "seven_day", at);
      if (!week) continue;
      const past = (usageOf(week, at) - this.ceilingOf(m.accountId, at)) * 100;
      this.pastCeiling.set(week, Math.max(this.pastCeiling.get(week) ?? 0, past));
    }
  }

  /** Every window, for the report. */
  allWindows(): Segment[] {
    return [...this.windows.values()].flat();
  }
}
