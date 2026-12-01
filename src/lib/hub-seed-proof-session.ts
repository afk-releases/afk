import type { Person } from "./domain/delivery-chains";
import { SEED_STAMP_KEY } from "./hub-seed-keep";
import { PROOF_SESSION_ISSUER, PROOF_SESSION_NAME, PROOF_SESSION_SUBJECT } from "./proof-session";

/**
 * A hub's fixture seed's Proof session (AFK-9601, `proof-session.ts`): the
 * one fixture identity a proof's steps answer as, made by `hub-seed.mts` at
 * every boot where the chart names it, and only where the store holds the
 * fixture seed's stamp, the board's own record that it holds fixtures
 * alone. It is a row of `people` under its own identity and nothing more:
 * no grant, no push subscription, no sign-in. Its reach is the role world's
 * to work out on each read.
 */

/** The store's calls it makes. */
export interface ProofSessionSeedStore {
  getSetting(key: string): Promise<string | null>;
  personByIdentity(issuer: string, subject: string): Promise<Person | null>;
  signInPerson(args: { issuer: string; subject: string; name: string }): Promise<Person>;
}

/** Make Proof session where the stamp says the board holds fixtures alone; the line hub-seed logs. */
export async function ensureProofSession(store: ProofSessionSeedStore): Promise<string> {
  if (!(await store.getSetting(SEED_STAMP_KEY))) {
    return `the store holds no fixture seed's stamp, so no ${PROOF_SESSION_NAME} is made: a board that may hold a client's work never has one`;
  }
  const had = await store.personByIdentity(PROOF_SESSION_ISSUER, PROOF_SESSION_SUBJECT);
  if (had && had.name === PROOF_SESSION_NAME) return `${PROOF_SESSION_NAME} is on the board (${had.id})`;
  // Made once; its name put back where it was changed.
  const person = await store.signInPerson({ issuer: PROOF_SESSION_ISSUER, subject: PROOF_SESSION_SUBJECT, name: PROOF_SESSION_NAME });
  return had ? `${PROOF_SESSION_NAME}'s name put back (${person.id})` : `${PROOF_SESSION_NAME} made (${person.id}): a proof's steps answer this board's fixture items as it`;
}
