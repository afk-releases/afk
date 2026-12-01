import type { RulingAsk, VerifyDispute, VerifyFinding, VerifyRuling } from "./domain/chrome-status";

/**
 * A Verify's round rules, stated once for every kind (AFK-2008): a Do's
 * change (AFK-1746), an exploration's plan draft (AFK-1750) and a delivered
 * range (AFK-1749). Pure, and importing only types, so the words that tell a
 * Do or an exploration where it stands (`wakes.ts`) read the very rule the
 * code enforces, rather than a copy of it.
 *
 * - **The cap is per finding** (AFK-1754, from AFK-2653's proposal). A
 *   finding sent back `FINDING_CAP` times under the same id, its fix
 *   rejected twice, needs a ruling before another round opens, and only that
 *   finding does: a finding the asker fixed is never put to anyone, since the
 *   next round reads the fix.
 * - **A backstop counts every send-back.** `VERIFY_BACKSTOP` send-backs of
 *   new findings round after round need a ruling on every finding still
 *   standing, asked as whether to keep going.
 * - **Both count since the subject's last pass.** A pass ends one change,
 *   and a Verify may number afresh after it, so a todo that lands several
 *   changes never meets the cap on their send-backs added up. A lapsed round
 *   counts for nothing, and a round number counts passes too, so it runs
 *   ahead of either count.
 * - **What still stands is the last send-back's findings, every one,** fixed
 *   or not: only the next round can drop one.
 * - **Rulings carry forward:** one given in an earlier round binds every
 *   later one, unless a new ruling on the same finding replaces it.
 */

/**
 * The kinds of Verify (AFK-2008), as `sessions.verify_kind` records each
 * at its birth: a Do's change, an exploration's plan draft, a delivered
 * range. A fourth kind is one more name here, its row in `KIND_SPEND`
 * and `ROUND_GRACE`, and its adapter in `verify-kinds.ts`.
 */
export const VERIFY_KINDS = ["change", "plan", "range"] as const;

export type VerifyKind = (typeof VERIFY_KINDS)[number];

/**
 * What each kind's spend is called (AFK-1894): the job string Spend's rows
 * carry, and its label there. Only a Do's change spends on a todo (AFK-1748).
 */
export const KIND_SPEND: Record<VerifyKind, { job: string; label: string }> = {
  change: { job: "verify", label: "Do Verify" },
  plan: { job: "verify_plan", label: "Plan Verify" },
  range: { job: "verify_range", label: "Release Verify" },
};

/** How often one finding may be sent back under its id before only a ruling moves it: its fix rejected twice (decision 15, per finding since AFK-1754). */
export const FINDING_CAP = 3;

/** The send-backs, of whatever findings, before only rulings move a change or a draft: the backstop for a Verify that finds something new every round. */
export const VERIFY_BACKSTOP = 6;

/** A round as these rules read it: what every kind's record carries. */
export interface RoundLike {
  round: number;
  state: string;
  findings: VerifyFinding[];
  rulings?: VerifyRuling[];
}

/** The rounds since the subject's last pass, which is where a change or a draft starts again. */
export function sinceLastPass<R extends RoundLike>(rounds: readonly R[]): R[] {
  const last = rounds.reduce((at, r, i) => (r.state === "passed" ? i : at), -1);
  return rounds.slice(last + 1);
}

/** The rounds that count toward the cap: those since the last pass that sent it back. Lapsed rounds count for nothing, and a pass is no send-back. */
export function sentBack<R extends RoundLike>(rounds: readonly R[]): R[] {
  return sinceLastPass(rounds).filter((v) => v.state === "sent_back");
}

/** How many send-backs since the last pass raised the finding `id`. */
export function timesSentBack(rounds: readonly RoundLike[], id: string): number {
  return sentBack(rounds).filter((r) => r.findings.some((f) => f.id === id)).length;
}

/** Whether the backstop is reached: another round needs a ruling on every finding still standing. */
export function backstopReached(rounds: readonly RoundLike[]): boolean {
  return sentBack(rounds).length >= VERIFY_BACKSTOP;
}

/**
 * The findings another round needs a ruling on: every one still standing
 * past the backstop, and otherwise each one sent back `FINDING_CAP` times.
 */
export function owedRulings(rounds: readonly RoundLike[]): VerifyFinding[] {
  const still = standing(rounds);
  return backstopReached(rounds) ? still : still.filter((f) => timesSentBack(rounds, f.id) >= FINDING_CAP);
}

/** The findings that still stand: every one the last send-back raised, since only the next round can drop one. */
export function standing(rounds: readonly RoundLike[]): VerifyFinding[] {
  return sentBack(rounds).at(-1)?.findings ?? [];
}

/** The round number the next one gets: every round but a lapsed one has counted. */
export function nextRoundNumber(rounds: readonly RoundLike[]): number {
  return rounds.filter((v) => v.state !== "lapsed").length + 1;
}

/**
 * Why another round waits on rulings, in a refusal (AFK-1754): the finding
 * sent back `FINDING_CAP` times, or the backstop with the findings per
 * round, asked as whether to keep going. `who` is the Verify ("your
 * Verify"), `what` its subject ("this change").
 */
export function cappedWords(capped: { unruled: Pick<VerifyFinding, "id">[]; backstop: boolean }, who: string, what: string, rounds?: readonly RoundLike[]): string {
  const ids = capped.unruled.map((f) => f.id);
  const list = ids.join(", ");
  if (capped.backstop) {
    const per = rounds ? ` (${sentBack(rounds).map((r) => `round ${r.round}: ${r.findings.map((f) => f.id).join(", ")}`).join("; ")})` : "";
    return `${who} has sent ${what} back ${VERIFY_BACKSTOP} times${per}, which is the backstop: another round needs a ruling on every finding still standing, asking whether to keep going, and ${list} ${ids.length === 1 ? "has" : "have"} none.`;
  }
  return `${who} has sent ${list} back ${FINDING_CAP} times under the same id, so ${ids.length === 1 ? "its fix was" : "their fixes were"} rejected twice: another round needs a ruling on ${ids.length === 1 ? "it" : "each"}, and only on ${ids.length === 1 ? "it" : "those"}.`;
}

/** What the asker hands the next round: disputes (a Do's) and rulings, each by a finding of the last send-back. */
export interface RoundAsk {
  disputes?: VerifyDispute[];
  rulings?: VerifyRuling[];
}

/**
 * What asking for the next round comes to, given every round so far on this
 * subject, oldest first, and whether one of them passed it as it stands
 * (`passed`, the kind's own match: a patch-id, a content key):
 *
 * - `passed`: it already passed as it stands, so there is nothing to ask;
 * - `live`: a round is under way, so the asker joins it;
 * - `unknown`: a dispute or ruling names no finding of the last send-back;
 * - `capped`: a finding was sent back `FINDING_CAP` times, or the backstop is
 *   reached (`backstop`), and these findings it owes rulings on have none;
 * - `open`: a new round, with its number and the rulings that bind it.
 *
 * A live round whose session has gone is the caller's to lapse first
 * (`roundGone`), since only it can read whether the session is live.
 */
export type NextRound<R extends RoundLike> =
  | { kind: "passed"; pass: R }
  | { kind: "live"; round: R }
  | { kind: "unknown"; last: R | null; ids: string[]; unknown: string[] }
  | { kind: "capped"; unruled: VerifyFinding[]; backstop: boolean }
  | { kind: "open"; round: number; rulings: VerifyRuling[] };

export function nextRound<R extends RoundLike>(rounds: readonly R[], ask: RoundAsk, passed: (r: R) => boolean): NextRound<R> {
  const pass = rounds.filter((v) => v.state === "passed" && passed(v)).at(-1);
  if (pass) return { kind: "passed", pass };
  const live = rounds.find((v) => v.state === "queued" || v.state === "running");
  if (live) return { kind: "live", round: live };
  const last = sentBack(rounds).at(-1) ?? null;
  const ids = (last?.findings ?? []).map((f) => f.id);
  const named = [...(ask.disputes ?? []).map((d) => d.finding), ...(ask.rulings ?? []).map((r) => r.finding)];
  const unknown = [...new Set(named.filter((id) => !ids.includes(id)))];
  if (unknown.length) return { kind: "unknown", last, ids, unknown };
  const given = ask.rulings ?? [];
  const rulings = [...(last?.rulings ?? []).filter((r) => !given.some((n) => n.finding === r.finding)), ...given];
  const unruled = owedRulings(rounds).filter((f) => !rulings.some((r) => r.finding === f.id));
  if (unruled.length) return { kind: "capped", unruled, backstop: backstopReached(rounds) };
  return { kind: "open", round: nextRoundNumber(rounds), rulings };
}

/**
 * Asking for the next round, as every kind asks it (AFK-2558): the finding
 * ids the asker named are checked against the last send-back first, then
 * each ruling is resolved by the kind's own `resolve` (`rulingsFromStore`,
 * from the store, never the asker's words), and the round worked out again
 * with what they came to. A string is why a ruling can't be resolved. A
 * resolver is only called where a round could open, so a pass, a live round
 * or an unknown id never reads the store.
 */
export async function askRound<R extends RoundLike>(
  rounds: readonly R[],
  ask: { disputes?: VerifyDispute[]; rulings?: RulingAsk[] },
  passed: (r: R) => boolean,
  resolve: (asks: RulingAsk[]) => Promise<VerifyRuling[] | string>,
): Promise<NextRound<R> | string> {
  const disputes = ask.disputes ?? [];
  const asks = ask.rulings ?? [];
  const named = nextRound(rounds, { disputes, rulings: asks.map((a) => ({ finding: a.finding, ruling: "", by: "" })) }, passed);
  if (named.kind !== "open" && named.kind !== "capped") return named;
  const rulings = await resolve(asks);
  if (typeof rulings === "string") return rulings;
  return nextRound(rounds, { disputes, rulings }, passed);
}

/** What a kind's refusal calls its Verify and its subject, and what it adds of its own. */
export interface RoundWords<R> {
  /** Its Verify's name: "Verify", "plan Verify". */
  name: string;
  /** What changed under a pass: "the branch", "the draft". */
  subject: string;
  /** After "passed round N", where the pass was on something else: " on a different change (abc1234)". */
  passedOn?: (pass: R) => string;
  /** After "is under way": what the asker will hear and how. */
  liveTail?: string;
}

/**
 * Where the last round on a subject stands, in a gate's refusal (AFK-2558):
 * why nothing passed it as it stands, said once for every kind.
 */
export function lastRoundWords<R extends Pick<RoundLike, "round" | "state">>(rounds: readonly R[], words: RoundWords<R>): string {
  const last = rounds.at(-1);
  if (!last) return `no ${words.name} has read it`;
  switch (last.state) {
    case "passed":
      return `its ${words.name} passed round ${last.round}${words.passedOn?.(last) ?? ""}, and ${words.subject} has changed since`;
    case "sent_back":
      return `its ${words.name} sent round ${last.round} back`;
    case "lapsed":
      return `round ${last.round} ended without a verdict`;
    default:
      return `round ${last.round} is under way${words.liveTail ?? ""}`;
  }
}

/** A verdict as every kind's Verify records it: a pass, or a send-back (a range's fail) with findings. */
export interface RoundVerdict {
  verdict: "pass" | "send_back";
  findings: Pick<VerifyFinding, "id">[];
}

/**
 * Why a verdict can't be recorded, or null where it can: a pass carries no
 * findings, a send-back needs one, and no two share an id. `words` names
 * what a send-back does to this kind's subject: "send the change back",
 * "fail the range".
 */
export function verdictRefusal(verdict: RoundVerdict, words: { sendBack: string; aSendBack: string }): string | null {
  if (verdict.verdict === "pass" && verdict.findings.length > 0) return `a pass carries no findings: ${words.sendBack} with them, or pass it and put minor notes in \`minor_notes\``;
  if (verdict.verdict === "send_back" && verdict.findings.length === 0) return `${words.aSendBack} needs at least one finding`;
  const ids = verdict.findings.map((f) => f.id);
  if (new Set(ids).size !== ids.length) return "two findings share an id: number each one once";
  return null;
}

/**
 * How long a running round may wait on its session, per kind: `unbornMs`,
 * how long it may run with no session named at all (null: for ever, since
 * its start names one in the same step), and `lostMs`, how long it may run
 * with a session that isn't live and whose row never said it ended.
 */
export interface RoundGrace {
  unbornMs: number | null;
  lostMs: number;
}

/** Six hours: a row claiming to run long after its process died is distrusted (ADR 0003). */
const LOST_MS = 6 * 3_600_000;

/**
 * Each kind's grace. A plan Verify's round is written before its session is
 * born (`bornPlanVerify`), so one that names none a minute on never started;
 * a change's and a range's rounds are claimed by the session's birth, so a
 * queued one with no session is the sweep's to start, not to lapse.
 */
export const ROUND_GRACE = {
  change: { unbornMs: null, lostMs: LOST_MS },
  plan: { unbornMs: 60_000, lostMs: LOST_MS },
  range: { unbornMs: null, lostMs: LOST_MS },
} as const satisfies Record<VerifyKind, RoundGrace>;

/** What `roundGone` needs to know of a round's session: whether it is live in this process or being revived, and its row's status, or null where there is none. */
export interface RoundSession {
  live: boolean;
  status: string | null;
  /** A revive after its runner died is still bringing it back (AFK-3979). */
  reviving?: boolean;
}

/**
 * Whether a running round's session has gone without recording a verdict,
 * so the round lapses: live here, or being revived after its runner died,
 * never; no row, or a row that ended or errored, at once; otherwise once it
 * has run past its kind's grace, timed from when it started (or was written,
 * where it never says). A revive that gives up leaves the row `error`, and
 * the round lapses then (AFK-3979).
 */
export function roundGone(
  r: { sessionId: string | null; createdAt: string; startedAt?: string | null },
  session: RoundSession | null,
  grace: RoundGrace,
  now: number,
): boolean {
  const since = Date.parse(r.startedAt ?? r.createdAt);
  if (!r.sessionId) return grace.unbornMs !== null && now - since > grace.unbornMs;
  if (session?.live || session?.reviving) return false;
  return !session || session.status === null || session.status === "ended" || session.status === "error" || now - since > grace.lostMs;
}
