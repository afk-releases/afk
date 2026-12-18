// Guest (AFK-14304): a seat held only at a client that reaches nothing, the
// teams a Guest belongs to, and a holder or team person named before their
// first sign-in, bound once by a verified email (the Security standard's
// *Who is let in*, as AFK-14312 and AFK-14317 accepted it).

import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import type { RoleGrant } from "./domain/delivery-chains";
import { createClient } from "./store/bound/clients";
import { createProduct } from "./store/bound/products";
import { bindPendingGuests, getPendingGuest, lapsePendingGuests, listGuestLinks, listRoleGrants, namePendingGuest, removePendingHolder } from "./store/bound/roles";
import { createTeam, getTeam, setTeamHolder } from "./store/bound/teams";
import { deleteSetting, setSetting } from "./store/bound/settings";
import { signInOnHub } from "./hub-sign-in";
import { verifiedEmailOf, type SignedIn } from "./id-token";
import { bindAtSignIn, pendingExpiry, pendingRefusal } from "./guests";
import { belongsAsGuest, guestClients, guestOnlyAt, holdsAnyRole, isGuestAt, loadRoleWorld, PROVIDER_ONLY_KEY, roleAt, roleScopeRefusal, sightIn, teamGuests, type RoleWorld } from "./roles";

const at = "2026-12-17T09:00:00.000Z";

/** A hub sign-in as the gate makes it, which binds a Guest seat named for its verified email (`gate-lookups.ts`). */
const signIn = (s: SignedIn) => signInOnHub(s, null, (person, signedIn) => bindAtSignIn(person, signedIn.verifiedEmail));
const C1 = { kind: "client", id: "c1" } as const;
const P1 = { kind: "product", id: "p1" } as const;
const P3 = { kind: "product", id: "p3" } as const;

function grant(personId: string, scope: RoleGrant["scope"], role: RoleGrant["role"]): RoleGrant {
  return { id: randomUUID(), personId, scope, role, grantedAt: at, grantedBy: { id: "sam", name: "Sam Okafor" }, removedAt: null, removedBy: null };
}

function world(over: Partial<RoleWorld> = {}): RoleWorld {
  return {
    hub: true,
    chartAdminIds: new Set(),
    chartPending: [],
    macPersonId: null,
    grants: [],
    mappings: [],
    groups: new Map(),
    productClient: new Map([["p1", "c1"], ["p3", "c1"], ["p2", "c2"]]),
    ...over,
  };
}

describe("what Guest reaches (AFK-14304)", () => {
  it("reaches nothing: no role at its client or its products, yet it lets its holder past the no-role page", () => {
    const w = world({ grants: [grant("maria", C1, "guest")] });
    expect(roleAt(w, "maria", C1)).toBeNull();
    expect(roleAt(w, "maria", P1)).toBeNull();
    expect(sightIn(w, "maria")).toEqual({ all: null, clients: {}, products: {}, guest: ["c1"] });
    expect(holdsAnyRole(w, "maria")).toBe(true);
    expect([isGuestAt(w, "maria", "c1"), isGuestAt(w, "maria", "c2")]).toEqual([true, false]);
    expect([guestOnlyAt(w, "maria", C1), guestOnlyAt(w, "maria", P1), guestOnlyAt(w, "maria", { kind: "client", id: "c2" })]).toEqual([true, true, false]);
  });

  it("lets another role decide wherever that role reaches", () => {
    // A Viewer of p1 and a Guest at its client: at p1 she reads as a Viewer, at its client and at p3 she is a Guest alone where no role reaches.
    const w = world({ grants: [grant("maria", C1, "guest"), grant("maria", P1, "viewer")] });
    expect(sightIn(w, "maria")).toEqual({ all: null, clients: {}, products: { p1: "viewer" }, guest: ["c1"] });
    expect([guestOnlyAt(w, "maria", P1), guestOnlyAt(w, "maria", P3), guestOnlyAt(w, "maria", C1)]).toEqual([false, true, false]);
    // A Member of the client is no Guest there at all.
    const member = world({ grants: [grant("maria", C1, "guest"), grant("maria", C1, "member")] });
    expect(sightIn(member, "maria").guest).toBeUndefined();
    expect(guestOnlyAt(member, "maria", P1)).toBe(false);
  });

  it("is held only at a client: anywhere else it counts nowhere, and a grant or mapping there is refused", () => {
    const w = world({ grants: [grant("maria", P1, "guest"), grant("maria", { kind: "all" }, "guest")] });
    expect(guestClients(w, "maria")).toEqual([]);
    expect(holdsAnyRole(w, "maria")).toBe(false);
    expect(roleScopeRefusal("guest", P1)).toMatch(/only at a client/);
    expect(roleScopeRefusal("guest", { kind: "all" })).toMatch(/only at a client/);
    expect(roleScopeRefusal("guest", C1)).toBeNull();
    expect(roleScopeRefusal("member", P1)).toBeNull();
  });

  it("comes only from a provider group while Roles from ⟨provider⟩ only is on", () => {
    const granted = world({ providerOnly: true, grants: [grant("maria", C1, "guest")] });
    expect(holdsAnyRole(granted, "maria")).toBe(false);
    const mapped = world({
      providerOnly: true,
      chartAdminIds: new Set(["sam"]),
      mappings: [{ id: "m1", value: "acme-guests", scope: C1, role: "guest", createdAt: at, createdBy: null }],
      groups: new Map([["maria", { personId: "maria", groups: ["acme-guests"], readAt: at }]]),
    });
    expect(guestClients(mapped, "maria")).toEqual(["c1"]);
    expect(pendingRefusal(mapped, { id: "sam", name: "Sam Okafor" }, "c1")).toMatchObject({ status: 409 });
  });

  it("names a team's people as Guests only where the link stands and Guest is held at its client", () => {
    const team = { id: "t1", clientId: "c1" };
    const w = world({
      grants: [grant("lucy", C1, "guest"), grant("dev", { kind: "client", id: "c2" }, "guest")],
      guestLinks: [
        { teamId: "t1", personId: "lucy", rowName: "Lucy Green" },
        { teamId: "t1", personId: "dev", rowName: "Dev Patel" },
      ],
    });
    expect(teamGuests(w, team)).toEqual(["lucy"]);
    expect([belongsAsGuest(w, "lucy", team), belongsAsGuest(w, "dev", team), belongsAsGuest(w, "lucy", { id: "t2", clientId: "c1" })]).toEqual([true, false, false]);
  });

  it("lets only an Admin of the client name someone not in afk yet, and only on a hub", () => {
    const w = world({ grants: [grant("sam", C1, "admin"), grant("jo", C1, "member")] });
    expect(pendingRefusal(w, { id: "sam", name: "Sam" }, "c1")).toBeNull();
    expect(pendingRefusal(w, { id: "jo", name: "Jo" }, "c1")).toMatchObject({ status: 403 });
    expect(pendingRefusal(w, null, "c1")).toMatchObject({ status: 403 });
    expect(pendingRefusal(world({ hub: false }), { id: "sam", name: "Sam" }, "c1")).toMatchObject({ status: 409 });
  });
});

describe("the ID token's verified email (AFK-14304)", () => {
  it("is its own `email` claim only where `email_verified` is exactly true", () => {
    expect(verifiedEmailOf({ email: " maria.costa@acme.example ", email_verified: true })).toBe("maria.costa@acme.example");
    expect(verifiedEmailOf({ email: "maria.costa@acme.example", email_verified: "true" })).toBeNull();
    expect(verifiedEmailOf({ email: "maria.costa@acme.example" })).toBeNull();
    expect(verifiedEmailOf({ preferred_username: "maria.costa@acme.example", email_verified: true })).toBeNull();
  });
});

describe("someone named before their first sign-in (AFK-14304)", () => {
  afterEach(async () => {
    await deleteSetting(PROVIDER_ONLY_KEY);
  });

  async function acme() {
    const client = await createClient(`Acme ${randomUUID()}`);
    await createProduct(`acme-${randomUUID().slice(0, 8)}`, { clientId: client.id });
    const team = await createTeam({ clientId: client.id, name: "Brand and content", people: [{ name: "Lucy Green", role: "Content lead" }], holderPersonId: null, productIds: [], by: null });
    return { client, team };
  }
  const sam = { id: "sam-admin", name: "Sam Okafor" };
  // Each team here stays, so every naming writes its entry.
  const named = async (args: Parameters<typeof namePendingGuest>[0]) => (await namePendingGuest(args))!;

  it("binds a holder once, to the first sign-in whose verified email matches whole and without case, as a Guest at the client", async () => {
    const { client, team } = await acme();
    const email = `maria.${randomUUID()}@acme.example`;
    const entry = await named({ clientId: client.id, teamId: team.id, asHolder: true, rowName: null, name: "Maria Costa", email, by: sam, expiresAt: pendingExpiry() });
    const iss = `https://idp-${randomUUID()}.example`;
    // Someone who shares only her name gets nothing, nor does a sign-in whose email isn't verified.
    const namesake = await signIn({ issuer: iss, subject: "other", name: "Maria Costa", email: `other@acme.example`, groups: [], verifiedEmail: "other@acme.example" });
    const unverified = await signIn({ issuer: iss, subject: "unverified", name: "M Costa", email, groups: [], verifiedEmail: null });
    expect(await getPendingGuest(entry.id)).not.toBeNull();
    const maria = await signIn({ issuer: iss, subject: "maria", name: "Maria Costa", email, groups: [], verifiedEmail: email.toUpperCase() });
    const w = await loadRoleWorld(true, { AFK_OIDC_ISSUER: iss });
    expect([isGuestAt(w, maria.id, client.id), isGuestAt(w, namesake.id, client.id), isGuestAt(w, unverified.id, client.id)]).toEqual([true, false, false]);
    expect((await getTeam(team.id))?.holder).toEqual({ id: maria.id, name: "Maria Costa" });
    expect((await listRoleGrants()).find((g) => g.personId === maria.id)).toMatchObject({ role: "guest", scope: { kind: "client", id: client.id }, grantedBy: sam });
    // Used once: gone, and nobody else's sign-in with the address binds again.
    expect(await getPendingGuest(entry.id)).toBeNull();
    expect(await bindPendingGuests("someone-else", email)).toEqual([]);
  });

  it("links one of a team's people as a Guest, and never takes a holder the team has since been given", async () => {
    const { client, team } = await acme();
    const email = `lucy.${randomUUID()}@acme.example`;
    await named({ clientId: client.id, teamId: team.id, asHolder: false, rowName: "Lucy Green", name: "Lucy Green", email, by: sam, expiresAt: pendingExpiry() });
    const held = `held.${randomUUID()}@acme.example`;
    await named({ clientId: client.id, teamId: team.id, asHolder: true, rowName: null, name: "Held", email: held, by: sam, expiresAt: pendingExpiry() });
    await setTeamHolder(team.id, "someone-already");
    // People who have signed in, with no verified email, so their sign-in binds nothing by itself.
    const iss = `https://idp-${randomUUID()}.example`;
    const lucyPerson = await signInOnHub({ issuer: iss, subject: "lucy", name: "Lucy Green", email: null, groups: [] });
    const heldPerson = await signInOnHub({ issuer: iss, subject: "held", name: "Held", email: null, groups: [] });
    const [lucy] = await bindPendingGuests(lucyPerson.id, email);
    expect(lucy).toMatchObject({ asHolder: false, rowName: "Lucy Green" });
    expect((await listGuestLinks()).filter((l) => l.teamId === team.id)).toEqual([{ teamId: team.id, personId: lucyPerson.id, rowName: "Lucy Green" }]);
    await bindPendingGuests(heldPerson.id, held);
    expect((await getTeam(team.id))?.holder?.id ?? "someone-already").toBe("someone-already");
  });

  it("takes the team's holder and any holder named before when it names a new one", async () => {
    const { client, team } = await acme();
    await setTeamHolder(team.id, "old-holder");
    const first = await named({ clientId: client.id, teamId: team.id, asHolder: true, rowName: null, name: "First", email: `first.${randomUUID()}@acme.example`, by: sam, expiresAt: pendingExpiry() });
    const second = await named({ clientId: client.id, teamId: team.id, asHolder: true, rowName: null, name: "Second", email: `second.${randomUUID()}@acme.example`, by: sam, expiresAt: pendingExpiry() });
    expect((await getTeam(team.id))?.holder).toBeNull();
    expect([await getPendingGuest(first.id), (await getPendingGuest(second.id))?.name]).toEqual([null, "Second"]);
    expect((await removePendingHolder(team.id))?.id).toBe(second.id);
  });

  it("binds nothing once lapsed, and the lapse sweep deletes it", async () => {
    const { client, team } = await acme();
    const email = `late.${randomUUID()}@acme.example`;
    const entry = await named({ clientId: client.id, teamId: team.id, asHolder: false, rowName: "Lucy Green", name: "Late", email, by: sam, expiresAt: new Date(Date.now() - 60_000).toISOString() });
    expect(await bindPendingGuests("nobody-signed-in", email)).toEqual([]);
    expect((await lapsePendingGuests()).map((e) => e.id)).toContain(entry.id);
    expect(await getPendingGuest(entry.id)).toBeNull();
  });

  it("binds nothing at sign-in while Roles from ⟨provider⟩ only is on", async () => {
    const { client, team } = await acme();
    const email = `locked.${randomUUID()}@acme.example`;
    const entry = await named({ clientId: client.id, teamId: team.id, asHolder: true, rowName: null, name: "Locked", email, by: sam, expiresAt: pendingExpiry() });
    await setSetting(PROVIDER_ONLY_KEY, "on");
    await signIn({ issuer: `https://idp-${randomUUID()}.example`, subject: "locked", name: "Locked", email, groups: [], verifiedEmail: email });
    expect(await getPendingGuest(entry.id)).not.toBeNull();
  });
});
