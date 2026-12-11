import { randomUUID } from "node:crypto";
import type { Person, PersonIdentity, PersonLinkCode, SettingWrite } from "../domain/delivery-chains";
import type { Actor } from "../domain/jobs";
import { prepareQuietly, type PgDb } from "./connection";

export interface SettingWriteRow {
  id: string;
  at: string;
  person_id: string | null;
  person_name: string | null;
  scope: string;
  what: string;
  value: string | null;
}

export function settingWriteOf(r: SettingWriteRow): SettingWrite {
  return {
    id: r.id,
    at: r.at,
    person: r.person_id ? { id: r.person_id, name: r.person_name ?? "" } : null,
    scope: r.scope,
    what: r.what,
    value: r.value === null ? null : (JSON.parse(r.value) as unknown),
  };
}

/**
 * People and their sign-in identities (AFK-1036, ADR 0075). A person is
 * found by an identity, an issuer and a subject, and never by a name or an
 * email, which a provider can rename or reissue. A sign-in by an identity afk
 * hasn't met makes a person for it; a sign-in by one it has refreshes that
 * person's name and email from the token and stamps them seen. A person may
 * hold several identities ({@link linkIdentity}, AFK-815). Nobody is deleted:
 * an act's record names its person by id.
 *
 * `last_seen_at` moves at every sign-in, quietly and evicting nothing
 * (AFK-2341), so every read of `people` here names its columns and leaves it
 * out: only {@link peopleLastSeen}, which the People card reads, reads it.
 */

interface PersonRow {
  id: string;
  name: string;
  email: string | null;
  first_seen_at: string;
}

interface IdentityRow {
  person_id: string;
  issuer: string;
  subject: string;
  created_at: string;
}

interface LinkCodeRow {
  code_hash: string;
  person_id: string;
  created_at: string;
  expires_at: string;
  redeemed_at: string | null;
  redeemed_issuer: string | null;
  redeemed_subject: string | null;
}

function linkCodeOf(r: LinkCodeRow): PersonLinkCode {
  return {
    personId: r.person_id,
    createdAt: r.created_at,
    expiresAt: r.expires_at,
    redeemedAt: r.redeemed_at,
    redeemed: r.redeemed_issuer && r.redeemed_subject ? { issuer: r.redeemed_issuer, subject: r.redeemed_subject } : null,
  };
}

function personOf(r: PersonRow): Person {
  return { id: r.id, name: r.name, email: r.email, firstSeenAt: r.first_seen_at };
}

function identityOf(r: IdentityRow): PersonIdentity {
  return { personId: r.person_id, issuer: r.issuer, subject: r.subject, createdAt: r.created_at };
}

/** The columns every read of a person names: all but `last_seen_at`, which moves without evicting. */
const PERSON = "p.id, p.name, p.email, p.first_seen_at";

export function makePeople(db: PgDb) {
  const byIdentityStmt = db.prepare(
    `SELECT ${PERSON} FROM person_identities i JOIN people p ON p.id = i.person_id WHERE i.issuer = ? AND i.subject = ?`,
  );
  const getStmt = db.prepare(`SELECT ${PERSON} FROM people p WHERE p.id = ?`);
  const listStmt = db.prepare(`SELECT ${PERSON} FROM people p ORDER BY lower(p.name), p.id`);
  const lastSeenStmt = db.prepare("SELECT id, last_seen_at FROM people");
  const identitiesStmt = db.prepare("SELECT * FROM person_identities WHERE person_id = ? ORDER BY created_at, issuer, subject");
  const insertPerson = db.prepare(
    "INSERT INTO people (id, name, email, first_seen_at, last_seen_at) VALUES (?, ?, ?, statement_timestamp(), statement_timestamp())",
  );
  const insertIdentity = db.prepare(
    "INSERT INTO person_identities (person_id, issuer, subject, created_at) VALUES (?, ?, ?, statement_timestamp()) ON CONFLICT (issuer, subject) DO NOTHING",
  );
  const seenStmt = db.prepare("UPDATE people SET name = ?, email = COALESCE(?, email), last_seen_at = statement_timestamp() WHERE id = ?");
  // A sign-in that changes nothing else stamps its person seen in one
  // statement, outside any transaction, nudging and evicting nothing: no
  // cached read reads `last_seen_at` (AFK-2341, rule 2.23).
  const stampStmt = prepareQuietly(db, "UPDATE people SET last_seen_at = statement_timestamp() WHERE id = ?", { evicts: false });

  /**
   * The person this identity is, made at their first sign-in, with the name
   * and email the sign-in carries written over what was held and the person
   * stamped seen. Where the sign-in changes neither, the stamp is all it
   * writes, and it takes no transaction (AFK-2341). A null email changes
   * nothing, as the update's COALESCE keeps the one held. Two first sign-ins
   * racing make one person: the identity's key decides which.
   */
  async function signInPerson(args: { issuer: string; subject: string; name: string; email?: string | null }): Promise<Person> {
    const known = (await byIdentityStmt.get(args.issuer, args.subject)) as PersonRow | undefined;
    if (known && known.name === args.name && (args.email == null || args.email === known.email)) {
      await stampStmt.run(known.id);
      return personOf(known);
    }
    return db.transaction(async () => {
      const found = (await byIdentityStmt.get(args.issuer, args.subject)) as PersonRow | undefined;
      if (found) {
        await seenStmt.run(args.name, args.email ?? null, found.id);
        return personOf((await getStmt.get(found.id)) as PersonRow);
      }
      const id = randomUUID();
      await insertPerson.run(id, args.name, args.email ?? null);
      await insertIdentity.run(id, args.issuer, args.subject);
      const holder = (await byIdentityStmt.get(args.issuer, args.subject)) as PersonRow;
      // A racing first sign-in took the identity: the person it made is this one.
      if (holder.id !== id) await db.prepare("DELETE FROM people WHERE id = ?").run(id);
      return personOf(holder);
    })();
  }

  /** The person holding this identity, or null where nobody has signed in with it. */
  async function personByIdentity(issuer: string, subject: string): Promise<Person | null> {
    const r = (await byIdentityStmt.get(issuer, subject)) as PersonRow | undefined;
    return r ? personOf(r) : null;
  }

  /**
   * When each person last signed in, by id: what the People card shows as
   * "N ago", and the only read of `last_seen_at`, which moves quietly.
   */
  async function peopleLastSeen(): Promise<Map<string, string>> {
    const rows = (await lastSeenStmt.all()) as { id: string; last_seen_at: string }[];
    return new Map(rows.map((r) => [r.id, r.last_seen_at]));
  }

  async function getPerson(id: string): Promise<Person | null> {
    const r = (await getStmt.get(id)) as PersonRow | undefined;
    return r ? personOf(r) : null;
  }

  /** Everyone afk knows, by name. */
  async function listPeople(): Promise<Person[]> {
    return ((await listStmt.all()) as PersonRow[]).map(personOf);
  }

  async function personIdentities(personId: string): Promise<PersonIdentity[]> {
    return ((await identitiesStmt.all(personId)) as IdentityRow[]).map(identityOf);
  }

  /**
   * Give a person another identity (AFK-815: a Mac's login and an Entra
   * account, one person). Refused where the identity is already someone
   * else's: moving one is a merge, which is not this.
   */
  async function linkIdentity(personId: string, issuer: string, subject: string): Promise<PersonIdentity> {
    return db.transaction(async () => {
      if (!(await getStmt.get(personId))) throw new Error(`no person ${personId}`);
      const holder = (await byIdentityStmt.get(issuer, subject)) as PersonRow | undefined;
      if (holder && holder.id !== personId) throw new Error(`${issuer} ${subject} is already ${holder.name}'s`);
      await insertIdentity.run(personId, issuer, subject);
      return (await personIdentities(personId)).find((i) => i.issuer === issuer && i.subject === subject)!;
    })();
  }

  const insertCode = db.prepare(
    "INSERT INTO person_link_codes (code_hash, person_id, created_at, expires_at) VALUES (?, ?, statement_timestamp(), ?)",
  );
  const codeStmt = db.prepare("SELECT * FROM person_link_codes WHERE code_hash = ?");
  const lockCodeStmt = db.prepare("SELECT * FROM person_link_codes WHERE code_hash = ? FOR UPDATE");
  const redeemStmt = db.prepare(
    "UPDATE person_link_codes SET redeemed_at = statement_timestamp(), redeemed_issuer = ?, redeemed_subject = ? WHERE code_hash = ?",
  );

  /** Keep a link code a person minted (AFK-1937), by its hash alone, until it expires. */
  async function mintLinkCode(personId: string, codeHash: string, expiresAt: string): Promise<void> {
    await insertCode.run(codeHash, personId, expiresAt);
  }

  async function linkCodeByHash(codeHash: string): Promise<PersonLinkCode | null> {
    const r = (await codeStmt.get(codeHash)) as LinkCodeRow | undefined;
    return r ? linkCodeOf(r) : null;
  }

  const waitingStmt = db.prepare(
    "SELECT 1 FROM person_link_codes WHERE redeemed_at IS NULL AND expires_at > statement_timestamp() LIMIT 1",
  );

  /** Whether any person holds a link code still unspent and unexpired (AFK-3294). */
  async function linkCodeWaiting(): Promise<boolean> {
    return !!(await waitingStmt.get());
  }

  /**
   * Redeem a link code for an identity afk has never met (AFK-1937): the
   * identity becomes the code's person's, and the code is spent. Refused,
   * with why, where the code is unknown, spent or expired, or the identity
   * is already someone's: moving one is a merge, which this is not.
   */
  async function redeemLinkCode(
    codeHash: string,
    issuer: string,
    subject: string,
  ): Promise<{ ok: true; person: Person } | { ok: false; reason: string }> {
    return db.transaction(async () => {
      const code = (await lockCodeStmt.get(codeHash)) as LinkCodeRow | undefined;
      if (!code) return { ok: false as const, reason: "that link code is not one this AFK knows" };
      if (code.redeemed_at) return { ok: false as const, reason: "that link code has already been used" };
      if (new Date(code.expires_at).getTime() <= Date.now()) return { ok: false as const, reason: "that link code has expired" };
      const holder = (await byIdentityStmt.get(issuer, subject)) as PersonRow | undefined;
      if (holder) return { ok: false as const, reason: `this sign-in is already ${holder.name}'s on this AFK, so it can't be linked` };
      await insertIdentity.run(code.person_id, issuer, subject);
      await redeemStmt.run(issuer, subject, codeHash);
      return { ok: true as const, person: personOf((await getStmt.get(code.person_id)) as PersonRow) };
    })();
  }

  const insertWrite = db.prepare(
    "INSERT INTO setting_writes (id, at, person_id, person_name, scope, what, value) VALUES (?, statement_timestamp(), ?, ?, ?, ?, ?)",
  );
  const listWrites = db.prepare("SELECT * FROM setting_writes ORDER BY at DESC, id LIMIT ?");

  /**
   * Record a settings write (AFK-1036): who, at which scope (`all`,
   * `client:<id>` or `product:<id>`), what was set, and to what, as JSON.
   */
  async function recordSettingWrite(args: { person: Actor | null; scope: string; what: string; value?: unknown }): Promise<void> {
    await insertWrite.run(
      randomUUID(),
      args.person?.id ?? null,
      args.person?.name ?? null,
      args.scope,
      args.what,
      args.value === undefined ? null : JSON.stringify(args.value),
    );
  }

  /** The newest settings writes first. */
  async function listSettingWrites(limit = 100): Promise<SettingWrite[]> {
    return ((await listWrites.all(limit)) as SettingWriteRow[]).map(settingWriteOf);
  }

  const insertPress = db.prepare("INSERT INTO proof_session_presses (id, at, ref, person_id, method, path) VALUES (?, statement_timestamp(), ?, ?, ?, ?)");
  const listPresses = db.prepare("SELECT * FROM proof_session_presses ORDER BY at DESC, seq DESC LIMIT ?");

  /**
   * Record a request staging's proxy names as Proof session (AFK-9601): the
   * ref of the session whose steps pressed, and what they pressed. Append-only.
   */
  async function recordProofSessionPress(args: { ref: string; personId: string; method: string; path: string }): Promise<void> {
    await insertPress.run(randomUUID(), args.ref, args.personId, args.method.toUpperCase(), args.path);
  }

  /** Proof session's presses, newest first. */
  async function listProofSessionPresses(limit = 100): Promise<ProofSessionPress[]> {
    return ((await listPresses.all(limit)) as PressRow[]).map(pressOf);
  }

  return {
    signInPerson,
    personByIdentity,
    peopleLastSeen,
    getPerson,
    listPeople,
    personIdentities,
    linkIdentity,
    mintLinkCode,
    linkCodeByHash,
    linkCodeWaiting,
    redeemLinkCode,
    recordSettingWrite,
    listSettingWrites,
    recordProofSessionPress,
    listProofSessionPresses,
  };
}

export type PressRow = { id: string; at: string; ref: string; person_id: string; method: string; path: string };

export const pressOf = (r: PressRow): ProofSessionPress => ({ id: r.id, at: r.at, ref: r.ref, personId: r.person_id, method: r.method, path: r.path });

/** One request staging's proxy named as Proof session (AFK-9601), with the ref of the session that pressed. */
export interface ProofSessionPress {
  id: string;
  at: string;
  ref: string;
  personId: string;
  method: string;
  path: string;
}
