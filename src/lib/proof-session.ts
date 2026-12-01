import { isStagingHub } from "./gateway/environment-driver.ts";

/**
 * Proof session (AFK-9601, AFK-9525's plan, part A; the Security standard's
 * *Staging, promotion and rollback*): the one fixture identity on staging's
 * fixture board, which a proof's steps answer as, so a proof Do answers the
 * fixture items its proof raised without asking a person to press them.
 *
 * - **It is a row of `people`** whose one identity is {@link PROOF_SESSION_ISSUER}
 *   and {@link PROOF_SESSION_SUBJECT}: that identity is its record's mark as
 *   a fixture identity, never a person. No identity provider's issuer is
 *   ever `afk:fixture`, so no sign-in the door, Entra or `signInOnHub` maps
 *   becomes it, and it has no push subscription.
 * - **`scripts/hub-seed.mts` makes it** where the board's store holds the
 *   fixture seed's stamp and the chart's `seed.proofSession` sets
 *   {@link PROOF_SESSION_ENV}, which the chart refuses on a real board.
 * - **Its reach is worked out on each read of the role world** (`roles.ts`),
 *   never kept as grants: Admin at each client on the board and a Policy
 *   approver there, only while {@link proofSessionOn} holds and the store
 *   holds the stamp. Turning the value off takes its reach away and leaves
 *   the record its answers name.
 * - **Staging's proxy names it** for a proof's steps whose token carries the
 *   leasing session's ref, on the routes `sign-in.ts` names
 *   (`namesProofSession`), and records each such press with that ref
 *   (`proof_session_presses`). The ref rides on to the route in
 *   {@link PRESSED_BY_HEADER}, which the events a transcript folds carry as
 *   `pressedBy`, so it is drawn and told as a session's, never a person's.
 */

/** The issuer of Proof session's one identity: no identity provider's, ever. */
export const PROOF_SESSION_ISSUER = "afk:fixture";
/** Its subject under {@link PROOF_SESSION_ISSUER}. */
export const PROOF_SESSION_SUBJECT = "proof-session";
/** Its name, the UX manager's (AFK-9569): it names who acts, a session. */
export { PROOF_SESSION_NAME } from "./domain/proof-session.ts";

/** What the chart's `seed.proofSession` renders as: "1" where it names Proof session. */
export const PROOF_SESSION_ENV = "AFK_SEED_PROOF_SESSION";

/**
 * The header the proxy hands a route the ref of the session whose steps
 * pressed as Proof session in (AFK-9601). Never trusted from the client: the
 * proxy removes any a request sent.
 */
export const PRESSED_BY_HEADER = "x-afk-pressed-by";

/**
 * Whether this board may have Proof session at all, by its deploy alone: a
 * staging hub whose chart names it, never a real board. The store's stamp
 * is read beside this, where the role world is.
 */
export function proofSessionOn(env: Record<string, string | undefined> = process.env): boolean {
  const real = env.AFK_REAL_BOARD?.trim().toLowerCase();
  return env[PROOF_SESSION_ENV]?.trim() === "1" && isStagingHub(env) && real !== "1" && real !== "true";
}

/** The ref of the session whose steps pressed as Proof session, as the proxy handed it on; null for anyone else. */
export function pressedByFrom(req: Request): string | null {
  return req.headers.get(PRESSED_BY_HEADER)?.trim() || null;
}

/** Whether an identity is Proof session's. */
export function isProofSessionIdentity(issuer: string, subject: string): boolean {
  return issuer === PROOF_SESSION_ISSUER && subject === PROOF_SESSION_SUBJECT;
}

/**
 * Whether this person is Proof session, by its record's identity, whatever
 * its reach now: what keeps it from owning work (`takeUnowned`), from
 * Reassign… and from a briefing's *Who's who*, even once its value is off.
 */
export async function isProofSessionPerson(personId: string | null | undefined): Promise<boolean> {
  if (!personId) return false;
  const { personIdentities } = await import("./store/bound/people");
  return (await personIdentities(personId)).some((i) => isProofSessionIdentity(i.issuer, i.subject));
}

/**
 * Whether an Accept is a fixture identity's rather than a person's (AFK-11702):
 * pressed by a proof's steps, or answered as Proof session. afk's call never
 * spends one, and a role that stored the item hears it at once: the
 * promotion tick and the telling both read this one decider (AFK-12333).
 */
export async function fixtureAccept(q: { pressedBy?: string; answeredBy: { id: string } | null }): Promise<boolean> {
  return !!q.pressedBy || (await isProofSessionPerson(q.answeredBy?.id));
}
