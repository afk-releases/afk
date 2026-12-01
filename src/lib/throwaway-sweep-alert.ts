import type { AfkToolSpec, ToolCall } from "./domain/declared-tools";
import type { AlertReading } from "./store/alert-poll";
import { isOkSweepOn, isSweepOn, sweepAt, SWEPT_WITHIN_MS } from "./afk-tools/throwaway-swept";
import { boardFormat } from "./board-calendar";
import { makeRules, redactText } from "./redaction";
import { EGRESS_LIST_STALE_MS, type EgressReading, egressReadingsIn, judgeEgressList } from "./egress-list-reading";

/**
 * A sandbox sweep that keeps failing, or stops ending (AFK-4830). An apply of
 * terraform-throwaway is refused until a sweep on its step has ended ok
 * within `SWEPT_WITHIN_MS` (`sweptLately`, AFK-3162). From 22:51 UTC on 3 Nov
 * 2026 every sweep failed on a group the bootstrap had made under a lock, and
 * from 00:51 UTC on 4 Nov no Do could make a throwaway, for eight and a half
 * hours, while the failures sat in the tool's call record and nothing read
 * them.
 *
 * So a `throwaway_sweep` source on each product that declares the tool reads
 * one alert group per tool and step, from the tool's own calls: bad from the
 * second failed sweep in a row, or once no sweep has ended ok for half the
 * gate's window, which a sweep that hangs or never starts reaches as surely
 * as a failing one; good once one ends ok. The sweep makes the source the
 * first time a process records a sweep on a product, so a product that
 * declares no terraform-throwaway carries none.
 *
 * The same source reads a second group per tool and step,
 * `throwaway_egress:<tool>:<step>` (AFK-9162): the sandbox's egress
 * appliance's allow-list, as the newest reading of it found it: the read
 * before an apply that makes a cluster in a slot (`AFK-EGRESS-PRE`, AFK-9263,
 * which refuses the apply on a stale list) or the read after an apply
 * (`AFK-EGRESS-LIST`), whichever has the newest `seen_at` (AFK-9426), since
 * an apply that started first can print its line hours after a later
 * refusal. Bad where the list in place was older than `EGRESS_LIST_STALE_MS`,
 * or never read; good once a reading finds a fresh one.
 *
 * And a third, `throwaway_spend:<tool>:<step>` (AFK-11138): the sandbox's
 * spend this month, from the newest `AFK-SPEND` line an apply printed this
 * UTC month, and its pace to the month's end. An apply is refused at the
 * line, so the group reads bad once the pace would reach it before the month
 * ends, or the spend already has; good below it, and good in a new month
 * until an apply reads its spend. The calls read are the tool's newest
 * `CALLS_READ`, which sweeps fill in a few days, so where none of them
 * carries a line and none is older than the month, the reading is unknown
 * and the group keeps its last state rather than reading good.
 */

/** The `throwaway_sweep` source's label on its product. */
export const THROWAWAY_SWEEP_SOURCE_LABEL = "Sandbox sweep failing";

/** The failed sweeps in a row at which a step's group reads bad: a lone failure the next sweep clears wakes nobody. */
export const SWEEP_FAILURES_ALERT_AT = 2;

/** How long a step may go with no sweep ended ok before its group reads bad, whatever the newest call is: half the gate's window. */
export const SWEEP_STALE_MS = SWEPT_WITHIN_MS / 2;

/** The alert group's key for a tool's step. */
export const throwawaySweepGroupKey = (tool: string, step: string) => `throwaway_sweep:${tool}:${step}`;

const OUTPUT_LINES = 20;
const RULES = makeRules([]);
const tail = (output: string | null) => redactText((output ?? "").split("\n").slice(-OUTPUT_LINES).join("\n"), RULES).text;

const RUNBOOK =
  "Every throwaway apply on this step is refused from appliesRefusedFrom until a sweep ends ok (null: refused now). Read the output's end, then the tool's record (list_tools terraform-throwaway). A group the sandbox's bootstrap made, refused with ScopeLocked or deleted against a lock, belongs in the tool's keep: put a set_tool card to the user adding it. A refused runner token, or a job that didn't start, is the sandbox runner's identity or the afk-sandbox namespace: the pod states in the output say which, and both are the Ops policy's to fix. An afk-tw- group whose delete Azure refuses is read from the refusal; once that is cleared, destroy it through the tool. A sweep with no end for an hour (stale) is hung or never started: read the hub's log for throwaway-sweep lines. The sweep's clock runs every ten minutes, and this group reads good once one ends ok.";

const hhmm = (ms: number) => new Date(ms).toISOString().slice(11, 16);

/** What one tool's step reads, from the tool's calls newest first; null where it has no sweep among them. */
export function throwawaySweepReading(tool: string, step: string, calls: ToolCall[], now = Date.now()): AlertReading | null {
  const sweeps = calls.filter((c) => isSweepOn(c, step));
  if (sweeps.length === 0) return null;
  const groupKey = throwawaySweepGroupKey(tool, step);
  const what = `${tool}'s sweep on ${step}`;
  const lastOk = sweeps.find((c) => isOkSweepOn(c, step)) ?? null;
  // Failures back to the last ok, past any running or cut short by a restart.
  const failed: ToolCall[] = [];
  for (const c of sweeps) {
    if (c.state === "ok") break;
    if (c.state === "failed") failed.push(c);
  }
  // With no ok sweep among the calls read, the oldest sweep read is the longest it is known to have gone without.
  const okSince = lastOk ? sweepAt(lastOk) : Date.parse(sweeps[sweeps.length - 1].startedAt);
  const stale = now - okSince > SWEEP_STALE_MS;
  const bad = failed.length >= SWEEP_FAILURES_ALERT_AT || stale;
  if (!bad) return { groupKey, label: `${what} is ending ok`, bad: false, details: { tool, step } };
  const refusedFrom = lastOk ? sweepAt(lastOk) + SWEPT_WITHIN_MS : null;
  const refused = refusedFrom === null || refusedFrom <= now ? "applies refused now" : `applies refused from ${hhmm(refusedFrom)} UTC`;
  const newestFailed = failed[0] ?? null;
  return {
    groupKey,
    label:
      failed.length >= SWEEP_FAILURES_ALERT_AT
        ? `${what} has failed ${failed.length} times in a row; ${refused}`
        : `${what} hasn't ended ok ${lastOk ? `since ${hhmm(okSince)} UTC` : "in the calls read"}; ${refused}`,
    bad: true,
    details: {
      tool,
      step,
      failures: failed.length,
      threshold: SWEEP_FAILURES_ALERT_AT,
      stale,
      newestCall: sweeps[0].id,
      newestState: sweeps[0].state,
      ...(newestFailed ? { failedCall: newestFailed.id, firstFailedCall: failed[failed.length - 1].id, failedAt: newestFailed.endedAt, output: tail(newestFailed.output) } : {}),
      lastOkCall: lastOk?.id ?? null,
      lastOkAt: lastOk ? new Date(okSince).toISOString() : null,
      appliesRefusedFrom: refusedFrom === null ? null : new Date(refusedFrom).toISOString(),
      runbook: RUNBOOK,
    },
  };
}

/** The egress list's alert group's key for a tool's step. */
export const throwawayEgressGroupKey = (tool: string, step: string) => `throwaway_egress:${tool}:${step}`;

const EGRESS_RUNBOOK =
  "The sandbox's egress appliance keeps the allow-list in place when its read of the policy assignment afk-sandbox-egress-list fails, so a change delivered to the list since readAt hasn't taken effect, and a host taken off it is still reached. The failure's reason, status and code are ARM's answer to the appliance's identity, afk-sandbox-egress-reader: auth is that identity's token or its one right (policyAssignments/read on afk-sandbox-egress-rg), not_found the assignment, throttled or network a passing fault that a stale list rules out; refused or reload is nginx or unbound refusing the new list. Read the hub-bootstrap deliveries (list_deliveries) for the assignment's and the role's last change. Nothing on afk's side can read the appliance's journal: changing the appliance takes the three hub-bootstrap deliveries that replace it. Since AFK-9263 a stale list also refuses every throwaway apply that makes a cluster in a slot, so Dos' clusters wait while this group reads bad. The group reads good once a read before or after an apply finds the list fresh.";

/** What one tool's step reads of the egress list, from the reading with the newest `seen_at` among its calls (newest first), a tie going to the newer call; null where none carries one. */
export function throwawayEgressReading(tool: string, step: string, calls: ToolCall[]): AlertReading | null {
  let newest: { c: ToolCall; r: EgressReading } | null = null;
  for (const c of calls) {
    if (c.step !== step) continue;
    for (const r of egressReadingsIn(c.output)) {
      // A later line in the same call at the same second is the later read.
      if (!newest || r.line.seen_at > newest.r.line.seen_at || (newest.c === c && r.line.seen_at === newest.r.line.seen_at)) newest = { c, r };
    }
  }
  if (!newest) return null;
  const { c, r } = newest;
  const line = r.line;
  const judged = judgeEgressList(line);
  const groupKey = throwawayEgressGroupKey(tool, step);
  if (!judged.stale) return { groupKey, label: `the sandbox's egress list was fresh at ${c.id}'s reading`, bad: false, details: { tool, step } };
  return {
    groupKey,
    label: judged.words,
    bad: true,
    details: {
      tool,
      step,
      call: c.id,
      line: r.prefix,
      appliance: line.appliance,
      seenAt: new Date(line.seen_at * 1000).toISOString(),
      readAt: line.state.read_at === null ? null : new Date(line.state.read_at * 1000).toISOString(),
      triedAt: new Date(line.state.tried_at * 1000).toISOString(),
      failure: line.state.failure,
      staleAfterMinutes: EGRESS_LIST_STALE_MS / 60_000,
      runbook: EGRESS_RUNBOOK,
    },
  };
}

/** The spend pace's alert group's key for a tool's step. */
export const throwawaySpendGroupKey = (tool: string, step: string) => `throwaway_spend:${tool}:${step}`;

/** How far into the month a pace is judged: a projection from a few hours' spend is noise, so before this only spend at the line reads bad. */
export const SPEND_PACE_FROM_MS = 24 * 60 * 60_000;

/** The spend stop's line, as throwaway.sh prints it before an apply (`deploy/terraform/job/throwaway.sh`). */
const SPEND_LINE = /^AFK-SPEND: (-?\d+(?:\.\d+)?(?:[eE][-+]?\d+)?) (\S+) this month, against (\d+(?:\.\d+)?) (\S+)$/;

/** The spend lines in a call's output, in order. */
export function spendLinesIn(output: string | null): { spent: number; currency: string; ceiling: number }[] {
  const out: { spent: number; currency: string; ceiling: number }[] = [];
  for (const l of (output ?? "").split("\n")) {
    const m = SPEND_LINE.exec(l.trimEnd());
    if (m) out.push({ spent: Number(m[1]), currency: m[2], ceiling: Number(m[3]) });
  }
  return out;
}

const monthStart = (ms: number) => {
  const d = new Date(ms);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
};
const nextMonthStart = (ms: number) => {
  const d = new Date(ms);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1);
};
const money = (n: number, currency: string) => `${n.toFixed(2)} ${currency}`;
const dayOf = (ms: number) => boardFormat(ms, "d MMM", "UTC");

const SPEND_RUNBOOK =
  "Every throwaway apply is refused once the sandbox's spend this month reaches the line (the declared tool's ceiling, the Ops policy's), until the month turns. The pace is the month's spend so far, as Cost Management read it before the newest apply, spread over the whole month. Read the tool's recent calls (list_tools terraform-throwaway) for how many throwaways run at once and how long each lives; fewer at once, or each destroyed as soon as its proof is taken, slows the pace. Raising the line is the Ops policy's, a trust change for the user. The group reads good once a later apply's reading paces below the line, and afresh in a new month.";

type SpendLine = ReturnType<typeof spendLinesIn>[number];

/** The newest spend line among calls newest first, from calls started at or after `from` alone; null where none carries one. */
function newestSpendSince(calls: ToolCall[], from: number): { c: ToolCall; at: number; line: SpendLine } | null {
  for (const c of calls) {
    const at = Date.parse(c.startedAt);
    if (at < from) return null;
    const lines = spendLinesIn(c.output);
    if (lines.length > 0) return { c, at, line: lines[lines.length - 1] };
  }
  return null;
}

/** A spend line's pace to the month's end, read `at` into the month that began `from`: null in the month's first day, when it is noise. */
function paceOf(line: SpendLine, from: number, at: number): number | null {
  const elapsed = at - from;
  return elapsed >= SPEND_PACE_FROM_MS ? (line.spent * (nextMonthStart(at) - from)) / elapsed : null;
}

const paceWords = (pace: number | null, currency: string) => (pace === null ? "" : `, a pace of ${money(pace, currency)}`);

/** A step whose calls read carry no spend line this month: good where the read reaches back past the month's start, else unknown. */
function noSpendLine(tool: string, step: string, calls: ToolCall[], from: number): AlertReading | null {
  // Every call read is this month's, so the month's newest apply may sit behind them, past the read: unknown, and the group stands as it last read.
  if (Date.parse(calls[calls.length - 1].startedAt) >= from) return null;
  return { groupKey: throwawaySpendGroupKey(tool, step), label: "no apply has read the sandbox's spend this month", bad: false, details: { tool, step } };
}

/** What the sandbox's spend reads this month, from the newest spend line among a tool's calls on a step (newest first); null where the step has no call, or where no call read carries a line and none read is older than the month. */
export function throwawaySpendReading(tool: string, step: string, calls: ToolCall[], now = Date.now()): AlertReading | null {
  const onStep = calls.filter((c) => c.step === step);
  if (onStep.length === 0) return null;
  const groupKey = throwawaySpendGroupKey(tool, step);
  const from = monthStart(now);
  const newest = newestSpendSince(onStep, from);
  if (!newest) return noSpendLine(tool, step, onStep, from);
  const { c, at, line } = newest;
  const pace = paceOf(line, from, at);
  const atLine = line.spent >= line.ceiling;
  const spent = money(line.spent, line.currency);
  const ceiling = money(line.ceiling, line.currency);
  const figures = { tool, step, call: c.id, spent: line.spent, ceiling: line.ceiling, currency: line.currency, pace };
  if (atLine)
    return {
      groupKey,
      label: `the sandbox has spent ${spent} this month, at or past its ${ceiling} line: applies refused until the month turns`,
      bad: true,
      details: { ...figures, readAt: c.startedAt, reachesLineAt: c.startedAt, monthEndsAt: new Date(nextMonthStart(at)).toISOString(), runbook: SPEND_RUNBOOK },
    };
  if (pace === null || pace < line.ceiling)
    return { groupKey, label: `the sandbox has spent ${spent} of its ${ceiling} line this month${paceWords(pace, line.currency)}`, bad: false, details: figures };
  // At the pace read, where in the month the spend reaches the line.
  const reachesAt = from + (line.ceiling / line.spent) * (at - from);
  return {
    groupKey,
    label: `the sandbox has spent ${spent} by ${dayOf(at)}, a pace of ${money(pace, line.currency)} this month against its ${ceiling} line, which it reaches about ${dayOf(reachesAt)}`,
    bad: true,
    details: { ...figures, readAt: c.startedAt, reachesLineAt: new Date(reachesAt).toISOString(), monthEndsAt: new Date(nextMonthStart(at)).toISOString(), runbook: SPEND_RUNBOOK },
  };
}

/** The calls read per tool: a step sweeps six times an hour, so this reaches back well past the gate's window. */
const CALLS_READ = 500;

/** Each declared terraform-throwaway's steps with a sweep, an egress list reading, or a call to read the spend from, among its recent calls, read from the store now. */
export async function throwawaySweepReadings(productId: string): Promise<AlertReading[]> {
  const { listDeclaredTools, listToolCalls } = await import("./store/bound/tools");
  const out: AlertReading[] = [];
  for (const declared of await listDeclaredTools(productId)) {
    const spec = declared.spec as AfkToolSpec;
    if ((spec as { afk?: string }).afk !== "terraform-throwaway") continue;
    const calls = await listToolCalls(productId, { tool: declared.name, limit: CALLS_READ });
    for (const step of spec.steps) {
      const reading = throwawaySweepReading(declared.name, step.step, calls);
      if (reading) out.push(reading);
      const egress = throwawayEgressReading(declared.name, step.step, calls);
      if (egress) out.push(egress);
      const spend = throwawaySpendReading(declared.name, step.step, calls);
      if (spend) out.push(spend);
    }
  }
  return out;
}

/** The `throwaway_sweep` source on a product, made once per process; a source someone disabled stays disabled. */
const gm = globalThis as unknown as { __afkThrowawaySweepMade?: Map<string, Promise<void>> };
const made = (gm.__afkThrowawaySweepMade ??= new Map());
export function ensureThrowawaySweepSource(productId: string): Promise<void> {
  let p = made.get(productId);
  if (!p) {
    p = (async () => {
      const { upsertAlertSource } = await import("./store/bound/alert-poll");
      await upsertAlertSource({ productId, kind: "throwaway_sweep", label: THROWAWAY_SWEEP_SOURCE_LABEL });
    })();
    made.set(productId, p);
    // Failed: tried again at the next sweep.
    p.catch(() => made.delete(productId));
  }
  return p;
}
