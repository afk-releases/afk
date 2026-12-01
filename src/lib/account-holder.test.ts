import { describe, expect, it } from "vitest";
import { ACCOUNT_HOLD, accountRefusal, peopleWithRoleAt, pickerWarning } from "./account-holder";
import type { RoleGrant } from "./domain/delivery-chains";
import type { RoleWorld } from "./roles";

/* AFK-1053: a subscription serves only its holder. */

const ada = { id: "ada", name: "Ada Okafor" };
const sam = { id: "sam", name: "Sam Shah" };
const sub = { name: "Ada's Max", provider: "subscription" as const, holder: ada };
const paid = { name: "Bedrock", provider: "bedrock" as const, holder: null };

function grant(personId: string, scope: RoleGrant["scope"]): RoleGrant {
  return { id: `${personId}-${JSON.stringify(scope)}`, personId, scope, role: "member", grantedAt: "2026-10-17T09:00:00.000Z", grantedBy: null, removedAt: null, removedBy: null };
}

function world(over: Partial<RoleWorld> = {}): RoleWorld {
  return {
    hub: true,
    chartAdminIds: new Set(["ada"]),
    chartPending: [],
    macPersonId: null,
    grants: [],
    mappings: [],
    groups: new Map(),
    productClient: new Map([["p1", "c1"], ["p2", "c2"]]),
    ...over,
  };
}

describe("which work a subscription serves", () => {
  it("serves work its holder owns, and holds anyone else's with the reason", () => {
    expect(accountRefusal(sub, ada, () => [])).toBeNull();
    const why = accountRefusal(sub, sam, () => []);
    expect(why).toMatch(new RegExp(`^${ACCOUNT_HOLD}`));
    expect(why).toContain("Sam Shah owns this work");
  });

  it("serves unowned work only while its holder is the one person with a role at the scope", () => {
    expect(accountRefusal(sub, null, () => ["ada"])).toBeNull();
    expect(accountRefusal(sub, null, () => ["ada", "sam"])).toMatch(new RegExp(`^${ACCOUNT_HOLD}`));
    expect(accountRefusal(sub, null, () => ["sam"])).toMatch(new RegExp(`^${ACCOUNT_HOLD}`));
  });

  it("serves nobody while nobody holds it", () => {
    expect(accountRefusal({ ...sub, holder: null }, ada, () => ["ada"])).toContain("nobody holds yet");
  });

  it("never holds work on a paid account, and never asks who's at the scope for it", () => {
    let asked = false;
    expect(accountRefusal(paid, sam, () => ((asked = true), []))).toBeNull();
    expect(accountRefusal(paid, null, () => ((asked = true), []))).toBeNull();
    expect(asked).toBe(false);
  });
});

describe("who holds a role at a scope", () => {
  it("counts roles from above, and not a person holding one elsewhere", () => {
    const w = world({ grants: [grant("sam", { kind: "product", id: "p2" })] });
    expect(peopleWithRoleAt(w, { kind: "product", id: "p1" })).toEqual(["ada"]);
    expect(peopleWithRoleAt(w, { kind: "product", id: "p2" }).sort()).toEqual(["ada", "sam"]);
    const joined = world({ grants: [grant("sam", { kind: "client", id: "c1" })] });
    expect(peopleWithRoleAt(joined, { kind: "product", id: "p1" }).sort()).toEqual(["ada", "sam"]);
  });

  it("is a Mac's one person alone on a Mac", () => {
    const mac = world({ hub: false, chartAdminIds: new Set(), macPersonId: "avery" });
    expect(peopleWithRoleAt(mac, { kind: "product", id: "p1" })).toEqual(["avery"]);
  });
});

describe("the account pickers' warning", () => {
  it("names the holder where others at the scope would wait", () => {
    expect(pickerWarning(sub, ["ada", "sam"])).toBe(
      "Ada Okafor's subscription: work owned by anyone else here waits for another account.",
    );
  });

  it("says nothing for a paid account, or where the holder is alone", () => {
    expect(pickerWarning(paid, ["ada", "sam"])).toBeNull();
    expect(pickerWarning(sub, ["ada"])).toBeNull();
  });
});
