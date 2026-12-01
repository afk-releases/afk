/**
 * Who asks as one (AFK-2784): the one decider of whether two sessions on a
 * product are the same asker, which a stored card's Accept, a target's
 * `card` hold, the delivery gate's `heldAgainst`, a role's subjectless
 * questions and `withdraw_questions` all read.
 *
 * A session is always its own asker. Beyond that, only a role asks as more
 * than one session: every session of a role on a product is the one asker,
 * and a pass that runs as a role (AFK-687) asks as that role (AFK-1231). A
 * Do or an exploration is only ever itself. Callers keep to one product.
 *
 * It imports only domain's role table, so it stays guardrail code on its own.
 */
import { type SessionJob } from "./domain/jobs";
import { isRoleJob } from "./domain/sessions";

/** A role and the pass that runs as it (AFK-687) are one asker: a fresh session of either answers for both. */
const ASKER_FAMILY: Partial<Record<string, SessionJob>> = { architecture: "tech_lead", ux: "ux_manager" };
const family = (job: string): string => ASKER_FAMILY[job] ?? job;

/** Whether a session of this job asks as a role: a role's own, or a pass that runs as one. */
export function asksAsRole(job: string | null | undefined): boolean {
  return !!job && isRoleJob(family(job));
}

/** Whether two jobs ask as one role (AFK-1231). Both must ask as a role, so two Dos are never joined. */
export function sameRole(a: string | null | undefined, b: string | null | undefined): boolean {
  return asksAsRole(a) && asksAsRole(b) && family(a!) === family(b!);
}

/** Every job that asks as the same role as `job`, for a store read that keeps to them; none where it asks as no role. */
export function roleJobsOf(job: string | null | undefined): string[] {
  if (!asksAsRole(job)) return [];
  const f = family(job!);
  return [f, ...Object.keys(ASKER_FAMILY).filter((k) => ASKER_FAMILY[k] === f)];
}

/** Whether two sessions on one product are the same asker: the same session, or two sessions of one role. */
export function sameAsker(a: { sessionId: string | null; job: string | null }, b: { sessionId: string | null; job: string | null }): boolean {
  return (!!a.sessionId && a.sessionId === b.sessionId) || sameRole(a.job, b.job);
}
