import type { ClockSpec } from "./clock";
import type { PendingGuest } from "./domain/delivery-chains";
import type { Actor } from "./domain/jobs";
import { log } from "./log";
import { isAdminAt, providerName, type RoleWorld } from "./roles";

/**
 * Guest (AFK-14304, part I of AFK-14150's plan; the Security standard's
 * *Who is let in*, *Scopes* and *Routes*): a seat held only at a client
 * that reaches nothing there, and admits its holder only to what is
 * addressed to them. This module keeps who a Guest is to a team, and the
 * holder or team person an Admin names before their first sign-in, bound
 * once by a verified email.
 */

/** How long one named before their first sign-in waits for it before lapsing. */
export const PENDING_DAYS = 14;

/**
 * Why an Admin may not name someone before their first sign-in at this
 * client, or null where they may: only on a hub, only an Admin of the
 * client, and never while *Roles from ⟨provider⟩ only* is on, when a Guest
 * comes only from a provider group.
 */
export function pendingRefusal(world: RoleWorld, actor: Actor | null, clientId: string): { status: number; error: string } | null {
  if (!world.hub) return { status: 409, error: "Only a hub names someone before their first sign-in: a Mac has one person." };
  if (!actor) return { status: 403, error: "Only a person names someone before their first sign-in." };
  if (!isAdminAt(world, actor.id, { kind: "client", id: clientId })) return { status: 403, error: "Only an Admin of the client names someone not in afk yet, since it grants them Guest." };
  if (world.providerOnly) return { status: 409, error: `Roles from ${providerName()} only is on, so a Guest comes only from a ${providerName()} group: add them there.` };
  return null;
}

/** When an entry made now lapses. */
export function pendingExpiry(now: Date = new Date()): string {
  return new Date(now.getTime() + PENDING_DAYS * 24 * 3600_000).toISOString();
}

/**
 * At a hub sign-in, bind every entry an Admin made for this verified email
 * (AFK-14304): only where the token's own `email` claim is verified
 * (`verifiedEmail`), it comes from the installation's own issuer (the
 * gate's ID token check), and *Roles from ⟨provider⟩ only* is off. Each
 * entry grants Guest at its client and is used once. Audit records each
 * match as the person's own, as named by the Admin. A failure is logged
 * and never refuses the sign-in.
 */
export async function bindAtSignIn(person: Actor, verifiedEmail: string | null | undefined): Promise<PendingGuest[]> {
  if (!verifiedEmail) return [];
  try {
    const { getSetting } = await import("./store/bound/settings");
    const { PROVIDER_ONLY_KEY } = await import("./roles");
    if ((await getSetting(PROVIDER_ONLY_KEY)) === "on") return [];
    const { bindPendingGuests } = await import("./store/bound/roles");
    const bound = await bindPendingGuests(person.id, verifiedEmail);
    for (const entry of bound) await recordEntry(person, entry, "bound");
    if (bound.length) log.info("people", `${person.name}'s sign-in took ${bound.length} Guest seat${bound.length === 1 ? "" : "s"} named before it`);
    return bound;
  } catch (e) {
    log.error("people", `could not bind the Guest seats named for ${person.name}'s sign-in`, e);
    return [];
  }
}

/** What Audit says of an entry's making, its match, its taking back and its lapse. */
export async function recordEntry(person: Actor | null, entry: PendingGuest, what: "named" | "bound" | "removed" | "lapsed"): Promise<void> {
  const { recordDecision } = await import("./approvals");
  const { getTeam } = await import("./store/bound/teams");
  const { getClient } = await import("./store/bound/clients");
  const [team, client] = await Promise.all([getTeam(entry.teamId), getClient(entry.clientId)]);
  const as = `${entry.asHolder ? "holder" : "one of the people"} of ${team?.name ?? "a team since removed"}`;
  const at = client?.name ?? "a client since removed";
  const by = entry.createdBy?.name ?? "an Admin";
  const words = {
    named: `Named ${entry.name}, not in afk yet, as ${as}, a Guest at ${at} from their first sign-in`,
    bound: `${entry.name}'s first sign-in took the Guest seat at ${at} that ${by} named, as ${as}`,
    removed: `Took back ${entry.name}'s Guest seat at ${at}, named by ${by} before their first sign-in`,
    lapsed: `${entry.name}'s Guest seat at ${at}, named by ${by}, lapsed unused after ${PENDING_DAYS} days`,
  }[what];
  // A lapse has nobody acting: it is recorded as the Admin's who named them, who alone may name them again.
  const who = what === "lapsed" ? entry.createdBy : person;
  if (!who) return log.warn("people", `nobody to record "${words}" as`);
  const asWhat = what === "bound" ? { asRole: "Guest", asSource: `named by ${by}` } : what === "lapsed" ? { asRole: "Admin", asSource: "lapsed by afk" } : undefined;
  await recordDecision({ person: who, kind: "role", what: words, scope: { kind: "client", id: entry.clientId }, ...(asWhat ? { as: asWhat } : {}) });
}

/** Lapse every entry past its days, each recorded on Audit. How many lapsed. */
export async function lapsePending(): Promise<number> {
  const { lapsePendingGuests } = await import("./store/bound/roles");
  const gone = await lapsePendingGuests();
  for (const entry of gone) await recordEntry(null, entry, "lapsed");
  return gone.length;
}

/** The lapse sweep, hourly, its first a minute after boot. */
export const pendingGuestsClock: ClockSpec = { name: "pending guests lapse", everyMs: 60 * 60_000, first: 60_000, on: "both", tick: () => lapsePending() };
