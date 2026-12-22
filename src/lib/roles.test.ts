// Roles at a scope (AFK-1037): where a role comes from, what it reaches, and
// which one wins.

import { describe, expect, it, vi } from "vitest";
import { createClient } from "./store/bound/clients";
import { createProduct } from "./store/bound/products";
import { addGroupMapping, grantRole, removeGroupMapping, removeRoleGrant } from "./store/bound/roles";
import { signInOnHub } from "./hub-sign-in";
import { decide, type Lookups } from "./route-manifest";
import { groupsAt, heldBy, holdsAnyRole, holdsUnder, loadRoleWorld, providerName, reaches, roleAt, rolesToList, sightIn, type RoleWorld } from "./roles";
import { clientOfProduct, homeOf, scopeOfThing } from "./scope-of";
import { createTeam, getTeam } from "./store/bound/teams";
import { teamRecord, teamsPayload } from "./teams";

const ALL = { kind: "all" } as const;

function world(over: Partial<RoleWorld> = {}): RoleWorld {
  return {
    hub: true,
    chartAdminIds: new Set(),
    chartPending: [],
    macPersonId: null,
    grants: [],
    mappings: [],
    groups: new Map(),
    productClient: new Map([["p1", "c1"], ["p2", "c2"]]),
    ...over,
  };
}

const at = "2026-10-16T09:00:00.000Z";

describe("what a role reaches", () => {
  it("reaches everything under its scope, and nothing beside or above it", () => {
    const pc = new Map([["p1", "c1"]]);
    expect(reaches(ALL, { kind: "product", id: "p1" }, pc)).toBe(true);
    expect(reaches({ kind: "client", id: "c1" }, { kind: "product", id: "p1" }, pc)).toBe(true);
    expect(reaches({ kind: "client", id: "c1" }, { kind: "client", id: "c2" }, pc)).toBe(false);
    expect(reaches({ kind: "client", id: "c1" }, ALL, pc)).toBe(false);
    expect(reaches({ kind: "product", id: "p1" }, { kind: "client", id: "c1" }, pc)).toBe(false);
  });
});

describe("which role wins", () => {
  const w = world({
    mappings: [
      { id: "m1", value: "afk-acme", scope: { kind: "client", id: "c1" }, role: "member", createdAt: at, createdBy: null },
      { id: "m2", value: "afk-prd", scope: { kind: "client", id: "c1" }, role: "production", createdAt: at, createdBy: null },
    ],
    groups: new Map([["sam", { personId: "sam", groups: ["afk-acme", "afk-prd"], readAt: at }]]),
    grants: [
      {
        id: "g1",
        personId: "sam",
        scope: { kind: "product", id: "p1" },
        role: "viewer",
        grantedAt: at,
        grantedBy: { id: "aq", name: "Avery Quinn" },
        removedAt: null,
        removedBy: null,
      },
    ],
  });

  it("is the highest reaching the scope, with where it came from", () => {
    expect(roleAt(w, "sam", { kind: "product", id: "p1" })).toMatchObject({
      role: "member",
      scope: { kind: "client", id: "c1" },
      source: { kind: "provider", group: "afk-acme" },
    });
    expect(roleAt(w, "sam", { kind: "product", id: "p2" })).toBeNull();
    expect(roleAt(w, "sam", ALL)).toBeNull();
    expect(groupsAt(w, "sam", { kind: "product", id: "p1" }).map((g) => g.role)).toEqual(["production"]);
  });

  it("never takes a chart Admin's role away", () => {
    const chart = world({ ...w, chartAdminIds: new Set(["sam"]) });
    expect(roleAt(chart, "sam", { kind: "product", id: "p1" })).toMatchObject({ role: "admin", source: { kind: "chart" } });
  });

  it("lists each role once, at the broadest scope it's held", () => {
    expect(rolesToList(w, "sam").map((h) => [h.role, h.scope.kind])).toEqual([
      ["member", "client"],
      ["viewer", "product"],
      ["production", "client"],
    ]);
  });

  it("admits only a role: an approver group alone does not", () => {
    const approverOnly = world({
      mappings: [{ id: "m", value: "afk-prd", scope: ALL, role: "production", createdAt: at, createdBy: null }],
      groups: new Map([["jo", { personId: "jo", groups: ["afk-prd"], readAt: at }]]),
    });
    expect(heldBy(approverOnly, "jo")).toHaveLength(1);
    expect(holdsAnyRole(approverOnly, "jo")).toBe(false);
  });

  it("makes a Mac's one person Admin at All clients and every approver, and nobody else anything", () => {
    const mac = world({ hub: false, macPersonId: "me" });
    expect(heldBy(mac, "me").map((h) => h.role)).toEqual(["admin", "production", "policy", "guardrail"]);
    expect(heldBy(mac, "other")).toEqual([]);
  });
});

describe("the provider's name", () => {
  it("is the chart's, or read from the issuer", () => {
    expect(providerName({ AFK_OIDC_ISSUER: "https://login.microsoftonline.com/t/v2.0" })).toBe("Entra");
    expect(providerName({ AFK_OIDC_ISSUER: "https://cognito-idp.eu-north-1.amazonaws.com/pool" })).toBe("Cognito");
    expect(providerName({ AFK_OIDC_ISSUER: "https://idp.example", AFK_OIDC_PROVIDER_NAME: "Keycloak" })).toBe("Keycloak");
    expect(providerName({})).toBe("Provider");
  });
});

describe("roles from the store, on a hub", () => {
  it("gives a mapped group's role at the next sign-in, and takes it at the one after the group is removed", async () => {
    const iss = `https://idp-${Math.random()}.example`;
    const env = { AFK_OIDC_ISSUER: iss, AFK_HUB_ADMINS: JSON.stringify([{ subject: "boss", label: "The boss" }]) };
    const client = await createClient(`Roles ${Math.random()}`);
    const product = await createProduct(`roles-${Math.random().toString(36).slice(2)}`, { clientId: client.id });
    const group = `afk-${Math.random().toString(36).slice(2)}`;
    const mapping = await addGroupMapping({ value: group, scope: { kind: "client", id: client.id }, role: "member", by: null });

    const sam = await signInOnHub({ issuer: iss, subject: "sam", name: "Sam", email: null, groups: [], signedInAt: "2026-10-16T08:00:00.000Z" });
    let w = await loadRoleWorld(true, env);
    expect(roleAt(w, sam.id, { kind: "product", id: product.id })).toBeNull();
    expect(w.chartPending.map((a) => a.label)).toEqual(["The boss"]);

    await signInOnHub({ issuer: iss, subject: "sam", name: "Sam", email: null, groups: [group], signedInAt: "2026-10-16T09:00:00.000Z" });
    w = await loadRoleWorld(true, env);
    expect(roleAt(w, sam.id, { kind: "product", id: product.id })).toMatchObject({ role: "member", source: { kind: "provider", group } });

    await signInOnHub({ issuer: iss, subject: "sam", name: "Sam", email: null, groups: [], signedInAt: "2026-10-16T10:00:00.000Z" });
    w = await loadRoleWorld(true, env);
    expect(roleAt(w, sam.id, { kind: "product", id: product.id })).toBeNull();

    // A mapping's removal bites at once, on the groups last read.
    await signInOnHub({ issuer: iss, subject: "sam", name: "Sam", email: null, groups: [group], signedInAt: "2026-10-16T11:00:00.000Z" });
    await removeGroupMapping(mapping.id);
    w = await loadRoleWorld(true, env);
    expect(roleAt(w, sam.id, { kind: "product", id: product.id })).toBeNull();
  });

  it("records who gave a role grant, and who removed it", async () => {
    const iss = `https://idp-${Math.random()}.example`;
    const boss = await signInOnHub({ issuer: iss, subject: "boss", name: "The Boss", email: null, groups: [] });
    const env = { AFK_OIDC_ISSUER: iss, AFK_HUB_ADMINS: JSON.stringify([{ subject: "boss" }]) };
    const priya = await signInOnHub({ issuer: iss, subject: "priya", name: "Priya", email: null, groups: [] });
    const client = await createClient(`Grants ${Math.random()}`);
    const grant = await grantRole({ personId: priya.id, scope: { kind: "client", id: client.id }, role: "viewer", by: boss });
    expect(grant.grantedBy).toEqual({ id: boss.id, name: "The Boss" });
    // Granting the same role again is the grant already held.
    expect((await grantRole({ personId: priya.id, scope: { kind: "client", id: client.id }, role: "viewer", by: null })).id).toBe(grant.id);

    let w = await loadRoleWorld(true, env);
    expect(roleAt(w, boss.id, ALL)).toMatchObject({ role: "admin", source: { kind: "chart" } });
    expect(roleAt(w, priya.id, { kind: "client", id: client.id })).toMatchObject({
      role: "viewer",
      source: { kind: "grant", grantId: grant.id, by: { id: boss.id, name: "The Boss" } },
    });
    const removed = await removeRoleGrant(grant.id, boss);
    expect(removed).toMatchObject({ removedBy: { id: boss.id, name: "The Boss" } });
    expect(removed!.removedAt).toBeTruthy();
    expect(await removeRoleGrant(grant.id, boss)).toBeNull();
    w = await loadRoleWorld(true, env);
    expect(roleAt(w, priya.id, { kind: "client", id: client.id })).toBeNull();
  });

  it("gives a client's Admin that client's Settings before it has a product (AFK-3184)", async () => {
    const iss = `https://idp-${Math.random()}.example`;
    const env = { AFK_OIDC_ISSUER: iss, AFK_HUB_ADMINS: JSON.stringify([]) };
    const ann = await signInOnHub({ issuer: iss, subject: "ann", name: "Ann", email: null, groups: [] });
    const client = await createClient(`Productless ${Math.random()}`);
    await grantRole({ personId: ann.id, scope: { kind: "client", id: client.id }, role: "admin", by: null });

    const sight = sightIn(await loadRoleWorld(true, env), ann.id);
    expect(sight).toMatchObject({ all: null, clients: { [client.id]: "admin" } });
    expect(await homeOf(sight)).toBe(`/c/${encodeURIComponent(client.slug)}`);

    const lookups: Lookups = { scopeOf: scopeOfThing, home: homeOf, clientOf: clientOfProduct };
    const routes: [string, string][] = [
      ["GET", `/api/clients/${client.id}`],
      ["PATCH", `/api/clients/${client.id}`],
      ["GET", `/api/pools?scope=client:${client.id}`],
      ["PUT", `/api/pools?scope=client:${client.id}`],
      ["GET", `/api/clients/${client.id}/credentials`],
      ["POST", `/api/clients/${client.id}/credentials`],
      ["POST", `/api/clients/${client.id}/grants`],
      ["GET", `/c/${client.slug}/settings`],
    ];
    for (const [method, path] of routes) {
      expect([method, path, (await decide(method, new URL(`http://afk.test${path}`), sight, lookups)).ok]).toEqual([method, path, true]);
    }
  });
});

/*
 * A team's holder under its client (AFK-14780): Jo holds a role at Globex,
 * then only at its product, then only Guest there, then only at Acme.
 */
describe("a team's holder under its client (AFK-14780)", () => {
  const grant = (personId: string, scope: { kind: "client" | "product"; id: string }, role: "viewer" | "admin" | "guest") =>
    ({ id: `g-${personId}-${scope.id}-${role}`, personId, scope, role, grantedAt: at, grantedBy: null, removedAt: null, removedBy: null }) as RoleWorld["grants"][number];

  it("holds under a client by a role at it or above, at one of its products, or Guest there, and nothing at another client", () => {
    expect(holdsUnder(world({ grants: [grant("jo", { kind: "client", id: "c1" }, "viewer")] }), "jo", "c1")).toBe(true);
    expect(holdsUnder(world({ grants: [grant("jo", { kind: "product", id: "p1" }, "viewer")] }), "jo", "c1")).toBe(true);
    expect(holdsUnder(world({ grants: [grant("jo", { kind: "client", id: "c1" }, "guest")] }), "jo", "c1")).toBe(true);
    expect(holdsUnder(world({ chartAdminIds: new Set(["jo"]) }), "jo", "c1")).toBe(true);
    expect(holdsUnder(world({ grants: [grant("jo", { kind: "client", id: "c2" }, "admin")] }), "jo", "c1")).toBe(false);
    expect(holdsUnder(world({ grants: [grant("jo", { kind: "product", id: "p2" }, "admin")] }), "jo", "c1")).toBe(false);
    expect(holdsUnder(world({ grants: [grant("jo", { kind: "client", id: "c2" }, "guest")] }), "jo", "c1")).toBe(false);
  });

  it("marks the team's holder on the Teams page's answer and its record once their last role under the client is removed", async () => {
    vi.stubEnv("AFK_HUB", "1");
    try {
      const iss = `https://idp-${Math.random()}.example`;
      const jo = await signInOnHub({ issuer: iss, subject: "jo", name: "Jo", email: null, groups: [] });
      const client = await createClient(`Holders ${Math.random()}`);
      const other = await createClient(`Elsewhere ${Math.random()}`);
      const team = await createTeam({ clientId: client.id, name: "Payments platform", people: [], holderPersonId: jo.id, productIds: [], by: null });
      const flagged = async () => {
        const listed = (await teamsPayload(client)).teams.find((t) => t.id === team.id)!;
        const record = await teamRecord((await getTeam(team.id))!);
        return [listed.holderHoldsNoRole ?? false, record.holderHoldsNoRole ?? false];
      };
      const held = await grantRole({ personId: jo.id, scope: { kind: "client", id: client.id }, role: "viewer", by: null });
      await grantRole({ personId: jo.id, scope: { kind: "client", id: other.id }, role: "member", by: null });
      expect(await flagged()).toEqual([false, false]);
      await removeRoleGrant(held.id, null);
      expect(await flagged()).toEqual([true, true]);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
