import { execFile } from "node:child_process";
import { tmpdir, userInfo } from "node:os";
import { promisify } from "node:util";
import type { Person } from "./domain/delivery-chains";
import type { Actor } from "./domain/jobs";
import { actorFrom } from "./actor";
import { HELD_MS, sharedFlight } from "./hub-sign-in";
import { configuredUser, configuredUserName } from "./sign-in";
import { log } from "./log";
import { pressedByFrom } from "./proof-session";

/**
 * People (AFK-1036, ADR 0075): who a request's person is, and who did an act.
 *
 * - **On a Mac** there is one person, {@link macPerson}, made from
 *   {@link configuredUser}: the tailnet login, `AFK_USER`, or the macOS
 *   account where neither names one. The tailnet's sign-in and loopback are
 *   both that person, so everything single-user works as it did. Whichever
 *   way it is named, it is the same person: an identity met for the first
 *   time on a Mac whose person already exists is linked to them.
 * - **On a hub**, whoever the verified ID token names: `signInOnHub`, in the
 *   listed `hub-sign-in.ts` with the link codes (AFK-2461).
 *
 * An act records its person with `actorFrom` (`actor.ts`): their id, and
 * their name as it was then.
 */

/** The issuers of a Mac's own identities: the tailnet's login, and the macOS account. */
export const TAILNET_ISSUER = "tailnet";
export const MAC_ISSUER = "mac";

const run = promisify(execFile);

const g = globalThis as unknown as {
  __afkMacPerson?: { person: Actor; at: number; key: string };
  __afkMacAccount?: Promise<{ short: string; full: string }>;
};

/** The macOS account afk runs as: its short name, and its full name (`id -F`) where it has one. */
export function macAccount(): Promise<{ short: string; full: string }> {
  g.__afkMacAccount ??= (async () => {
    const short = userInfo().username;
    try {
      const { stdout } = await run("id", ["-F"], { cwd: tmpdir(), timeout: 2_000 });
      return { short, full: stdout.trim() || short };
    } catch {
      return { short, full: short };
    }
  })();
  return g.__afkMacAccount;
}

async function store() {
  return await import("./store/bound/people");
}

/**
 * The Mac's one person, made the first time it is asked for (at boot, by
 * `instrumentation.ts`). Named by the tailnet's display name or the macOS
 * account's full name, as the user menu has always named it. Their email is
 * `AFK_USER_EMAIL` where it's set, as the hub's provider would give it, so
 * a commit's trailers name the same address before and after a cutover
 * (AFK-1042); else a tailnet login that looks like one.
 */
export async function macPerson(): Promise<Actor> {
  const login = await configuredUser();
  const account = await macAccount();
  const identity = login ? { issuer: TAILNET_ISSUER, subject: login } : { issuer: MAC_ISSUER, subject: account.short };
  const key = `${identity.issuer} ${identity.subject}`;
  const held = g.__afkMacPerson;
  if (held && held.key === key && Date.now() - held.at < HELD_MS) return held.person;
  return sharedFlight(`mac ${key}`, async () => {
    const name = login ? ((await configuredUserName(login)) ?? login) : account.full;
    const db = await store();
    if (!(await db.personByIdentity(identity.issuer, identity.subject))) {
      // A Mac is one person: where another of its identities already made
      // them (the tailnet was down at a boot, say), this one is theirs too.
      const existing = await macOwnPerson(db);
      if (existing) await db.linkIdentity(existing.id, identity.issuer, identity.subject);
    }
    const email = process.env.AFK_USER_EMAIL?.trim() || (login && login.includes("@") ? login : null);
    const person = await db.signInPerson({ ...identity, name, email });
    const actor = { id: person.id, name: person.name };
    g.__afkMacPerson = { person: actor, at: Date.now(), key };
    return actor;
  });
}

/** The person already holding one of a Mac's own identities, if any does. */
async function macOwnPerson(db: Awaited<ReturnType<typeof store>>): Promise<Person | null> {
  for (const p of await db.listPeople()) {
    const ids = await db.personIdentities(p.id);
    if (ids.some((i) => i.issuer === TAILNET_ISSUER || i.issuer === MAC_ISSUER)) return p;
  }
  return null;
}

/* ---------------------------------------------------------------------------
 * Settings writes (AFK-1036).
 * ------------------------------------------------------------------------- */

/**
 * Record a settings write by this request's person: the scope (`all`,
 * `client:<id>` or `product:<id>`), what was set, and to what. Never a
 * secret's value: a credential's write records its name alone. A record that
 * fails to write is logged and never fails the write it records. Proof
 * session's write (AFK-13307) records beside its value, as `pressedBy`, the
 * ref of the session whose steps pressed, as the proxy took it from the
 * lease's token.
 */
export async function noteSettingWrite(
  req: Request,
  scope: "all" | `client:${string}` | `product:${string}`,
  what: string,
  value?: unknown,
): Promise<void> {
  try {
    const pressedBy = pressedByFrom(req);
    const recorded = pressedBy ? { ...(value !== null && typeof value === "object" && !Array.isArray(value) ? value : { value }), pressedBy } : value;
    await (await store()).recordSettingWrite({ person: await actorFrom(req), scope, what, value: recorded });
  } catch (e) {
    log.error("people", `could not record the settings write ${what} at ${scope}`, e);
  }
}
