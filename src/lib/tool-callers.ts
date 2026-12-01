import { getSession } from "./store/bound/sessions";
import { SESSION_CREDENTIAL_JOBS } from "./domain/credentials";
import { AFK_PROMOTION_JOB, AFK_ROLLBACK_JOB } from "./afk-jobs";
import type { DeclaredToolArg, DeclaredToolSpec } from "./domain/declared-tools";
import type { Product } from "./domain/products";
import type { DeliveryTarget } from "./domain/releases";
import type { OpsPolicyReading } from "./ops-wakes-types";
import type { CardVerdict } from "./stored-card";
import type { ApproveToolCard, ToolArgs, ToolCallApproval } from "./session-channels";

/**
 * Who may call a declared tool (AFK-991), and on whose yes: every allow and
 * refuse of a declaration's jobs and a call's caller, set_tool's and
 * call_tool's alike. A leaf of its own so `.afk/guardrails.yaml` holds these
 * checks without holding every change to how a call's argv is built, run and
 * recorded in `declared-tools.ts` (AFK-9861).
 */

/**
 * afk's own job on a declared tool (AFK-5515): no session's. A tool's step
 * that lists it may be called by afk itself, where the Ops policy's `soak:`
 * line for that step names the tool for its restarts, and only on a staging
 * place, the one place afk restarts, so no declaration on a production place
 * can list it. It stands beside the ops manager on a step only the ops
 * manager may deliver to, since what afk calls there is what the accepted
 * policy's own line names.
 */
export const AFK_JOB = AFK_ROLLBACK_JOB;

/** Who is calling: the session and its job, read from the store. */
export interface ToolCaller {
  /** The calling session; null where afk itself calls, as job `afk` (AFK-5515). */
  sessionId: string | null;
  job: string | null;
}

export async function callerOf(sessionId: string): Promise<ToolCaller> {
  const s = await getSession(sessionId);
  return { sessionId, job: s?.job ?? null };
}

/**
 * Whether only the ops manager may act on `step`: unless the product's
 * accepted Ops policy names the step in a `deliver:` line with some other
 * job, it is a step only the ops manager may deliver to (or nobody may), so
 * a tool there is the ops manager's alone.
 */
export function opsManagerOnly(step: string, policy: OpsPolicyReading): boolean {
  if (policy.status !== "accepted" || !policy.schedule) return true;
  const rule = policy.schedule.deliveries.find((d) => d.target === step);
  // afk's own promotion (AFK-9440) is no session: it leaves the step the ops manager's.
  return !rule || rule.jobs.every((j) => j === "ops_manager" || j === AFK_PROMOTION_JOB);
}

/** The jobs that may act on a step only the ops manager may deliver to: the ops manager, and afk's own soak. */
const opsOnlyJob = (j: string) => j === "ops_manager" || j === AFK_JOB;

/** The step's target, read for its place. */
type StepPlace = Pick<DeliveryTarget, "name" | "spec"> | null;

/** Each step named once, with session jobs, and the ops manager alone on a step only it may deliver to, beside afk's own soak on a staging place. */
export function stepJobsProblem(product: Pick<Product, "name">, spec: DeclaredToolSpec, policy: OpsPolicyReading, targets: Map<string, StepPlace>): string | null {
  // afk itself (AFK-5515): the job a soak's restarts are called as, beside the sessions'.
  const jobs = [...SESSION_CREDENTIAL_JOBS, AFK_JOB] as readonly string[];
  const seen = new Set<string>();
  for (const s of spec.steps) {
    if (seen.has(s.step)) return `the step ${s.step} is named twice`;
    seen.add(s.step);
    const unknown = s.jobs.filter((j) => !jobs.includes(j));
    if (unknown.length) return `${unknown.join(", ")} ${unknown.length === 1 ? "is" : "are"} no session job (jobs are: ${jobs.join(", ")})`;
    if (s.jobs.includes(AFK_JOB) && targets.get(s.step)?.spec.place?.rung !== "staging") {
      return `${AFK_JOB} calls a tool only to restart a staging place for a soak's line, and ${s.step} isn't a staging place, so its jobs there leave ${AFK_JOB} out`;
    }
    if (opsManagerOnly(s.step, policy) && !s.jobs.every(opsOnlyJob)) {
      return `only the ops manager may deliver to ${s.step}, by ${product.name}'s accepted Ops policy, so only the ops manager may call a tool there, and afk itself for a soak's restarts: its jobs on ${s.step} are [ops_manager] or [ops_manager, ${AFK_JOB}]`;
    }
  }
  return null;
}

/**
 * Why `caller` may not call `tool` on `step`, or null where it may. Who may
 * call is the declaration's, as the user accepted it, and never past the ops
 * manager on a step only it may deliver to (the policy may have narrowed
 * since). A call checks it first, so nothing else is said to a caller it
 * doesn't allow.
 */
export function callerRefusal(tool: string, step: string, stepJobs: readonly string[], policy: OpsPolicyReading, caller: ToolCaller): string | null {
  const jobs = opsManagerOnly(step, policy) ? stepJobs.filter(opsOnlyJob) : stepJobs;
  if (caller.job && jobs.includes(caller.job)) return null;
  return `${tool} on ${step} is callable by ${jobs.join(", ") || "nobody now"}, and this session is ${caller.job ?? "of no job"}. Nothing ran. If it should run, ask a session it allows (the ops manager, with an ops-kind question, where it is the ops manager's)`;
}

/** The ask arguments a call supplies: a boolean as true, anything else at all. */
export function asksOf(declared: Record<string, DeclaredToolArg>, args: ToolArgs): string[] {
  return Object.entries(declared)
    .filter(([n, a]) => a.ask && args[n] !== undefined && (a.type !== "boolean" || args[n] === true))
    .map(([n]) => n);
}

/** How a call's ask arguments came out: run on the verdict, or not, and why. */
export type AskOutcome = { run: CardVerdict } | { refused: string } | { stored: string; reason: string } | { declined: string };

/** A call with ask arguments waits on the user's yes, each time; one with none runs. */
export async function askWait(card: Omit<ToolCallApproval, "kind">, approve: ApproveToolCard | undefined): Promise<AskOutcome> {
  const { asks } = card;
  if (!asks.length) return { run: { approved: true } };
  if (!approve) return { refused: `${asks.join(", ")} ${asks.length === 1 ? "is an" : "are"} ask argument${asks.length === 1 ? "" : "s"}, so the call waits on the user's card, and this surface has no card to raise` };
  const verdict = await approve({ kind: "call", ...card });
  if (verdict.stored) return { stored: verdict.stored, reason: `waits on the user's yes, for ${asks.join(", ")}` };
  if (!verdict.approved) return { declined: verdict.reason ?? "the user declined" };
  return { run: verdict };
}
