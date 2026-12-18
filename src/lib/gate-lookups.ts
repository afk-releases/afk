import type { SignedIn, TokenVerdict } from "./id-token";
import type { Actor } from "./domain/jobs";
import { configuredUser, type Lookups } from "./sign-in";
import { driverOf, isStagingHub, takesDriver } from "./gateway/environment-driver";

/**
 * What the sign-in gate asks `whoIs` with (AFK-13190, on the Security
 * lead's terms): every lookup and flag, built in one place, so the proxy's
 * gate (`proxy.ts`) and the runner's outbox posts answered before Next
 * (`runner-events-gate.ts`) can't drift apart. Guardrail code, held with
 * both.
 */
export function gateLookups(hub: boolean, request: { method: string; path: string; linkCode: string | null }): Lookups {
  return {
    // A hub's front door (AFK-810) is its only way in.
    door: hub,
    user: configuredUser,
    // A person is a row of afk's own (AFK-1036): the Mac's one, or whoever
    // a hub's verified ID token names.
    macPerson: hub ? undefined : async () => await (await import("./people")).macPerson(),
    idToken: hub ? idTokenCheck : undefined,
    // Each refresh binds a Guest seat named for the sign-in's verified email (AFK-14304).
    signIn: hub ? async (signedIn, linkCode) => await (await import("./hub-sign-in")).signInOnHub(signedIn, linkCode, bindGuestSeats) : undefined,
    // Only an off-Mac request with a bearer gets this far, so the store is
    // loaded only then.
    runner: async (hash) => await (await import("./store/bound/sessions")).sessionWithRunnerToken(hash),
    // A runner this server holds a link for says hello without the store
    // (AFK-2837), so it is answered through an outage. On a hub, whose
    // runners must also come from the cell that serves their client, only
    // with the cell token last verified for its link (AFK-2960).
    heldRunner: hub ? undefined : async (sessionId, bearer) => (await import("./runner-auth")).heldRunner(sessionId, bearer),
    heldInCell: hub ? async (sessionId, bearer, cellToken) => (await import("./runner-auth")).heldInCell(sessionId, bearer, cellToken) : undefined,
    mac: async (token) => await (await import("./mac-service/joining")).macInPool(token),
    cell: async (token) => await (await import("./cells/joining")).cellInPool(token),
    macJoinCode: hub ? async (code) => await (await import("./mac-service/joining")).joinCodeLive(code) : undefined,
    runnerInCell: async (sessionId, cellToken, bearer) => await (await import("./cells/runner-in-cell")).runnerInCell(sessionId, cellToken, bearer),
    research: async (hash) => (await import("./research/tokens")).researchWithToken(hash),
    researchInCell: async (id, cellToken) => await (await import("./cells/runner-in-cell")).researchInCell(id, cellToken),
    driver: hub && takesDriver() ? (token) => driverOf(token) : undefined,
    staging: isStagingHub(),
    request,
  };
}

/** A hub's check of the ID token its door forwarded: against the provider the chart names, or none. */
async function idTokenCheck(token: string): Promise<TokenVerdict> {
  const { idTokenConfig, verifyIdToken } = await import("./id-token");
  const config = idTokenConfig();
  if (!config) return { ok: false, reason: "this hub names no identity provider" };
  return verifyIdToken(token, config);
}

/** A Guest seat an Admin named for a sign-in's verified email before their first sign-in (AFK-14304), handed to the sign-in's refresh. */
async function bindGuestSeats(person: Actor, signedIn: SignedIn): Promise<unknown> {
  return (await import("./guests")).bindAtSignIn(person, signedIn.verifiedEmail);
}
