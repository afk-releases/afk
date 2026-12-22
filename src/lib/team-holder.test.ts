// A team's holder under its client (AFK-14780): who holds a role there by
// the role world, and how the Teams page's answer and a team's record say
// a holder holds none.

import { describe, expect, it, vi } from "vitest";
import { signInOnHub } from "./hub-sign-in";
import { decide, type Lookups } from "./route-manifest";
import { holdsUnder, sightIn, type RoleWorld } from "./roles";
import { createClient } from "./store/bound/clients";
import { grantRole, removeRoleGrant } from "./store/bound/roles";
import { createTeam, getTeam } from "./store/bound/teams";
import { teamRecord, teamsPayload } from "./teams";

const at = "2026-12-22T09:00:00.000Z";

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

  // The gate reads the same fact from the holder's sight (`heldUnder`): over one world, the two agree wherever the holder isn't only a Guest there.
  it("decides a holder's `addressed` press as `holdsUnder` reads their roles, from the sight the same world gives", async () => {
    const worlds = [
      world({ grants: [grant("jo", { kind: "client", id: "c1" }, "viewer")] }),
      world({ grants: [grant("jo", { kind: "product", id: "p1" }, "viewer")] }),
      world({ chartAdminIds: new Set(["jo"]) }),
      world({ grants: [grant("jo", { kind: "client", id: "c2" }, "admin")] }),
      world({ grants: [grant("jo", { kind: "product", id: "p2" }, "admin")] }),
    ];
    for (const w of worlds) {
      const lookups: Lookups = {
        scopeOf: async () => ({ kind: "client", id: "c1" }),
        holds: async () => true,
        home: async () => null,
        clientOf: async (id) => w.productClient.get(id) ?? null,
      };
      const pressed = (await decide("PATCH", new URL("http://afk.test/api/teams/t1"), sightIn(w, "jo"), lookups)).ok === true;
      expect([w.grants, pressed]).toEqual([w.grants, holdsUnder(w, "jo", "c1")]);
    }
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
