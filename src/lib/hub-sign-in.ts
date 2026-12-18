import { randomBytes } from "node:crypto";
import type { Actor } from "./domain/jobs";
import type { SignedIn } from "./id-token";
import { bootstrapAdmins } from "./hub-admins";
import { hashToken, LINK_WAITING } from "./sign-in";
import { keptUntilWritten } from "./gate-kept";
import { log } from "./log";
import { isProofSessionPerson } from "./proof-session";

/**
 * A hub's sign-in (AFK-1036, ADR 0075): which person a verified ID token
 * becomes ({@link signInOnHub}), with the groups and the SIEM record it
 * writes, and the link codes that make a first sign-in a person afk already
 * knows (AFK-1937), which only a chart Admin may redeem. A module of its own
 * (AFK-2461) so `.afk/guardrails.yaml` holds it without holding the rest of
 * `people.ts`, which keeps the Mac's one person.
 */

const g = globalThis as unknown as {
  __afkSignIns?: Map<string, HeldSignIn>;
  __afkSignInFlights?: Map<string, Promise<Actor>>;
};

/**
 * One refresh in flight per sign-in (AFK-2341): requests that find its hold
 * lapsed at the same moment wait on the first one's, rather than each
 * writing behind the others.
 */
export function sharedFlight(key: string, refresh: () => Promise<Actor>): Promise<Actor> {
  const flights = (g.__afkSignInFlights ??= new Map());
  const flying = flights.get(key);
  if (flying) return flying;
  const flight = refresh().finally(() => {
    if (flights.get(key) === flight) flights.delete(key);
  });
  flights.set(key, flight);
  return flight;
}

/**
 * A sign-in taken as written: the person, when, and the token time and
 * groups the store holds for them, the newest token's (AFK-9128). `older`
 * is the last older token time logged for the identity, so a tab asking
 * many times a minute logs it once.
 */
interface HeldSignIn {
  person: Actor;
  at: number;
  readAt: string | null;
  groups: string;
  older?: string;
}

/** How long a sign-in is taken as already written: the person's last seen moves at most this often. */
export const HELD_MS = 60_000;

async function store() {
  return { ...(await import("./store/bound/people")), ...(await import("./store/bound/roles")), ...(await import("./store/bound/siem")) };
}

/** What else a sign-in's refresh does once it knows the person, handed in by the gate's lookups: a Guest seat named for its verified email (AFK-14304). */
export type AfterSignIn = (person: Actor, signedIn: SignedIn) => Promise<unknown>;

/**
 * The person a hub's verified sign-in is, made at their first sign-in, with
 * their name and email refreshed from the token. Held a minute per identity,
 * so a page's requests don't each write.
 */
export async function signInOnHub(signedIn: SignedIn, linkCode?: string | null, after?: AfterSignIn): Promise<Actor> {
  const key = `${signedIn.issuer} ${signedIn.subject}`;
  const map = (g.__afkSignIns ??= new Map());
  const held = map.get(key);
  const groups = groupsKey(signedIn);
  const db = await store();
  if (held && Date.now() - held.at < HELD_MS && held.person.name === signedIn.name && heldCovers(held, signedIn)) {
    // A chart Admin's held sign-in still meets a link code first (AFK-3294,
    // finding 11 of AFK-1939's record): the person it holds may have been
    // removed in the held minute, and the code is what decides who it is.
    // Whether one waits is kept until a link code is written (AFK-3913): a
    // code made or spent shows at once, one that expires within a minute.
    if (!(isChartAdmin(signedIn) && (linkCode || (await keptUntilWritten("link code waiting", () => db.linkCodeWaiting()))))) return held.person;
  }
  // A link code's sign-in is its own: it decides who the identity is.
  if (linkCode) return refreshOnHub(db, signedIn, key, linkCode, after);
  return sharedFlight(`hub ${key} ${groups} ${signedIn.name} ${signedIn.email ?? ""}`, () => refreshOnHub(db, signedIn, key, null, after));
}

/** A hub sign-in's refresh, once its hold has lapsed or no longer matches. */
async function refreshOnHub(
  db: Awaited<ReturnType<typeof store>>,
  signedIn: SignedIn,
  key: string,
  linkCode: string | null,
  after?: AfterSignIn,
): Promise<Actor> {
  const map = (g.__afkSignIns ??= new Map());
  if (linkCode) await linkAtFirstSignIn(db, signedIn, linkCode);
  else await holdForLink(db, signedIn);
  const person = await db.signInPerson({
    issuer: signedIn.issuer,
    subject: signedIn.subject,
    name: signedIn.name,
    email: signedIn.email,
  });
  // A Guest seat an Admin named for this verified email before their first sign-in (AFK-14304), used once.
  if (after) await after({ id: person.id, name: person.name }, signedIn);
  // Their groups, as this sign-in read them (AFK-1037): what their roles
  // from the provider are worked out from, until they next sign in.
  // A token older than the one stored is another of their sign-ins, still
  // live, and writes nothing (AFK-9128): its groups are as stale as it is,
  // and each switch between two tokens would otherwise rewrite the row and
  // drop every read of it. A token with no time is neither newer nor older.
  // Token times are whole seconds, so a tie is read as the same sign-in:
  // two tokens of one person issued in one second read the same groups at
  // the provider, and a tie whose groups differ from the row is the same
  // token repairing a row `personGroupsOf` could not read, which still writes.
  const was = await db.personGroups(person.id);
  const readAt = signedIn.signedInAt ?? null;
  const order = was ? tokenOrder(readAt, was.readAt) : 1;
  const changed = !was || groupsJson(was.groups) !== groupsJson(signedIn.groups);
  // The store writes only where the row still holds an older sign-in, so a
  // sign-in refreshing at the same moment can't put the older one back:
  // what was written, and the hold, come from the row as it stands after.
  const put = order > 0 || (order === 0 && changed) ? await db.setPersonGroups(person.id, signedIn.groups, readAt) : null;
  const stored = put?.groups ?? was!;
  if (put?.wrote) {
    log.info("people", `${person.id}'s groups written: token of ${readAt ?? "no time"}, stored ${was ? (was.readAt ?? "no time") : "none"}${changed ? ", groups changed" : ""}`);
  }
  const actor = { id: person.id, name: person.name };
  const held: HeldSignIn = {
    person: actor,
    at: Date.now(),
    readAt: stored.readAt,
    groups: groupsJson(stored.groups),
    older: map.get(key)?.older,
  };
  if (order < 0 || (put && !put.wrote && readAt && tokenOrder(readAt, stored.readAt) < 0)) noteOlder(held, readAt!);
  // A sign-in the server has not seen before: a person's first, or a newer
  // token. It goes to the SIEM export while it is on (AFK-1061).
  if (put?.wrote && (put.first || (readAt && order > 0))) {
    await db.queueSiemRecord({
      stream: "sign_in",
      record: {
        personId: person.id,
        name: person.name,
        email: signedIn.email ?? null,
        issuer: signedIn.issuer,
        subject: signedIn.subject,
        groups: signedIn.groups,
        signedInAt: readAt,
        first: put.first,
      },
    });
  }
  map.set(key, held);
  return actor;
}

/* ---------------------------------------------------------------------------
 * Linking a sign-in to a person afk already knows (AFK-1937, for AFK-815).
 * ------------------------------------------------------------------------- */

/** The path a hub's door redeems a link code on, as `/link?code=…`. */
export const LINK_PATH = "/link";

/** How long a link code lasts: long enough to carry across a restore, short enough not to lie about. */
export const LINK_CODE_DAYS = 7;

/** Why a link code was refused at the door: the gate refuses the request with it, rather than make a new person. */
export class LinkRefused extends Error {}

/**
 * A chart Admin's first sign-in while a link code waits (AFK-3294): no
 * person is made, and the gate sends the sign-in to {@link LINK_PATH}.
 */
export class LinkWaiting extends Error {
  override name = LINK_WAITING;
}

/** When each identity's hold was last recorded: at most once a {@link HELD_MS} per identity, so a page's requests don't each write. */
const holdsRecorded = ((globalThis as unknown as { __afkLinkHolds?: Map<string, number> }).__afkLinkHolds ??= new Map());

/**
 * Mint a one-time link code for this person (AFK-1937): only its hash is
 * kept, and the code is shown once. Opened at a hub's {@link LINK_PATH}
 * through its door, before that identity's first sign-in there, it makes the
 * identity this person's. Recorded as a settings write.
 */
export async function mintLinkCode(person: Actor): Promise<{ code: string; expiresAt: string }> {
  // Proof session (AFK-9601) never signs in, so no identity is ever linked to it.
  if (await isProofSessionPerson(person.id)) throw new Error(`${person.name} is a fixture identity, which never signs in`);
  const code = randomBytes(24).toString("base64url");
  const expiresAt = new Date(Date.now() + LINK_CODE_DAYS * 24 * 3600_000).toISOString();
  const db = await store();
  await db.mintLinkCode(person.id, hashToken(code), expiresAt);
  await recordQuietly(db, person, "link code minted", { expiresAt });
  return { code, expiresAt };
}

/**
 * At a door sign-in carrying a link code: where afk has never met this
 * identity, it becomes the code's person's rather than a new person's. The
 * issuer and subject are the verified token's alone, so nobody types them.
 * Only an identity the chart names as one of this hub's Admins may redeem
 * one (AFK-1911's answer), so a code that leaks is no use to anyone else.
 * An identity already someone's signs in as it was, and {@link LINK_PATH}
 * says the code went unused; any other refusal is the request's.
 */
async function linkAtFirstSignIn(db: Awaited<ReturnType<typeof store>>, signedIn: SignedIn, code: string): Promise<void> {
  if (await db.personByIdentity(signedIn.issuer, signedIn.subject)) return;
  if (!isChartAdmin(signedIn)) throw new LinkRefused("a link code is redeemed only by a sign-in this hub's chart names as an Admin");
  const linked = await db.redeemLinkCode(hashToken(code), signedIn.issuer, signedIn.subject);
  if (!linked.ok) throw new LinkRefused(linked.reason);
  await recordQuietly(db, { id: linked.person.id, name: linked.person.name }, "identity linked", { issuer: signedIn.issuer, subject: signedIn.subject });
  log.info("people", `linked ${signedIn.issuer} ${signedIn.subject} to ${linked.person.name} by a link code`);
}

/**
 * At a door sign-in with no link code (AFK-3294): where afk has never met
 * this identity, the chart names it as one of this hub's Admins, and any
 * person holds a link code still unspent and unexpired, no person is made.
 * The sign-in is held at {@link LINK_PATH}, where the code is redeemed,
 * since a stray tab or bookmark reaching the board first would make a new
 * person that the link then can't join (a merge, which afk doesn't do).
 * Once the code is spent or expired, sign-in is as it always was. The hold
 * is recorded, so a switch's record can show a stray sign-in was caught.
 */
async function holdForLink(db: Awaited<ReturnType<typeof store>>, signedIn: SignedIn): Promise<void> {
  if (!isChartAdmin(signedIn)) return;
  if (await db.personByIdentity(signedIn.issuer, signedIn.subject)) return;
  if (!(await db.linkCodeWaiting())) return;
  const key = `${signedIn.issuer} ${signedIn.subject}`;
  const at = holdsRecorded.get(key);
  if (!at || Date.now() - at >= HELD_MS) {
    holdsRecorded.set(key, Date.now());
    await recordQuietly(db, null, "sign-in held for a link code", { issuer: signedIn.issuer, subject: signedIn.subject });
    log.info("people", `held ${signedIn.issuer} ${signedIn.subject}'s first sign-in at ${LINK_PATH}, since a link code waits`);
  }
  throw new LinkWaiting("a link code waits for this sign-in: open the link from your Mac, or enter its code at /link");
}

/** Whether the hub's chart names this sign-in as one of its bootstrap Admins, the only ones who may redeem a link code. */
function isChartAdmin(signedIn: SignedIn): boolean {
  return bootstrapAdmins().some((a) => a.issuer === signedIn.issuer && a.subject === signedIn.subject);
}

async function recordQuietly(db: Awaited<ReturnType<typeof store>>, person: Actor | null, what: string, value: unknown): Promise<void> {
  try {
    await db.recordSettingWrite({ person, scope: "all", what, value });
  } catch (e) {
    log.error("people", `could not record ${what}`, e);
  }
}

function groupsKey(signedIn: SignedIn): string {
  return `${signedIn.signedInAt ?? ""} ${groupsJson(signedIn.groups)}`;
}

function groupsJson(groups: string[]): string {
  return JSON.stringify(groups);
}

/**
 * Whether a held sign-in already stands for this request: the same token
 * time and groups, or a token older than the held one, whose sign-in wrote
 * nothing (AFK-9128).
 */
function heldCovers(held: HeldSignIn, signedIn: SignedIn): boolean {
  const readAt = signedIn.signedInAt ?? null;
  const order = tokenOrder(readAt, held.readAt);
  if (order < 0) {
    noteOlder(held, readAt!);
    return true;
  }
  // A token with no time matches on its groups alone, as it always did.
  return (!readAt || readAt === held.readAt) && groupsJson(signedIn.groups) === held.groups;
}

/** Log an older token's sign-in once per identity and token time, never once per request. */
function noteOlder(held: HeldSignIn, readAt: string): void {
  if (held.older === readAt) return;
  held.older = readAt;
  log.info("people", `${held.person.id} signed in with an older token, of ${readAt}, than the stored ${held.readAt}: nothing written`);
}

/**
 * A token time against the stored one, as instants: 1 where it is newer
 * (or nothing is stored), -1 where it is older, 0 where they are the same
 * or the token carries no time.
 */
function tokenOrder(readAt: string | null, storedAt: string | null): number {
  if (!readAt) return 0;
  if (!storedAt) return 1;
  const a = Date.parse(readAt);
  const b = Date.parse(storedAt);
  return a > b ? 1 : a < b ? -1 : 0;
}
