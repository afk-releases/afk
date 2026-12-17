import { describe, expect, it } from "vitest";
import type { RoleScope } from "./domain/jobs";
import type { Sight } from "./sight";
import { addressedWrite, mayWrite, sameRoute, writeNeed } from "./write-gate";

/**
 * AFK-2034. A write control is drawn by the need its route has in the route
 * manifest, at the scope its caller names: one table, sight × rule, for every
 * control's gate.
 */

const P1: RoleScope = { kind: "product", id: "p1" };
const at = (role: "viewer" | "member" | "admin" | null): Sight => ({ all: null, clients: {}, products: role ? { p1: role } : {} });
const adminAll: Sight = { all: "admin", clients: {}, products: {} };

describe("the need a write is drawn behind", () => {
  it("is its route's, by method", () => {
    expect(writeNeed("PATCH", "/api/products/p1")).toBe("admin");
    expect(writeNeed("POST", "/api/products/p1/pass-schedule")).toBe("steer");
    expect(writeNeed("POST", "/api/sessions/s1/end")).toBe("steer");
    expect(writeNeed("POST", "/api/accounts")).toBe("adminAll");
  });

  it("is none where the route checks its body, cuts its rows or is anyone's", () => {
    expect(writeNeed("POST", "/api/explorations")).toBeNull();
    expect(writeNeed("POST", "/api/push")).toBeNull();
  });

  it("ignores a query string", () => {
    expect(writeNeed("PATCH", "/api/products/p1?fields=all")).toBe("admin");
  });

  it("throws on a route or method the manifest doesn't name, a page, or a machine's route", () => {
    expect(() => writeNeed("POST", "/api/no-such-route")).toThrow(/names no/);
    expect(() => writeNeed("DELETE", "/api/products/p1/pace")).toThrow(/names no/);
    expect(() => writeNeed("POST", "/p/afk/tech-lead")).toThrow(/names no/);
    expect(() => writeNeed("GET", "/api/auth/callback")).toThrow(/machine/);
  });
});

describe("whether a control is drawn", () => {
  const table: [string, string, Sight, boolean][] = [
    ["PATCH", "/api/products/p1", at("viewer"), false],
    ["PATCH", "/api/products/p1", at("member"), false],
    ["PATCH", "/api/products/p1", at("admin"), true],
    ["PATCH", "/api/products/p1", adminAll, true],
    ["POST", "/api/products/p1/pass-schedule", at("viewer"), false],
    ["POST", "/api/products/p1/pass-schedule", at("member"), true],
    ["POST", "/api/products/p1/pass-schedule", at("admin"), true],
    ["POST", "/api/accounts", at("admin"), false],
    ["POST", "/api/accounts", adminAll, true],
    ["POST", "/api/provider-groups", at("admin"), false],
    ["POST", "/api/explorations", at("viewer"), true],
    ["POST", "/api/explorations", at(null), true],
  ];
  it.each(table)("%s %s for %j: %s", (method, url, sight, drawn) => {
    expect(mayWrite(sight, method, url, P1)).toBe(drawn);
  });

  it("reads a body's scope where the caller names it, and leaves the route to check it where not (AFK-2771)", () => {
    expect(mayWrite(at("member"), "PATCH", "/api/settings/models", P1, P1)).toBe(false);
    expect(mayWrite(at("admin"), "PATCH", "/api/settings/models", P1, P1)).toBe(true);
    expect(mayWrite(at("viewer"), "POST", "/api/explorations", P1, P1)).toBe(false);
    expect(mayWrite(at("member"), "POST", "/api/explorations", P1, P1)).toBe(true);
    expect(mayWrite(at("admin"), "POST", "/api/products", P1, { kind: "client", id: "c1" })).toBe(false);
    expect(mayWrite(at(null), "PATCH", "/api/settings/models", P1)).toBe(true);
  });

  // AFK-14294: an `addressed` route draws its press for the team's holder whatever their role, and only an `addressed` one.
  it("draws a team's record's presses for its holder whatever their role, and nothing else for holding it", () => {
    const client: RoleScope = { kind: "client", id: "c1" };
    // The team's Inbox item's raises and answers too (AFK-14296).
    const writes: [string, string][] = [["PATCH", "/api/teams/t1"], ["POST", "/api/teams/t1/notes"], ["POST", "/api/teams/t1/raises"], ["POST", "/api/teams/t1/answers"], ["PUT", "/api/teams/t1/holder"], ["DELETE", "/api/teams/t1"], ["POST", "/api/teams/t1/products"]];
    expect(writes.map(([method, url]) => [method, url, addressedWrite(method, url)])).toEqual(writes.map(([method, url], i) => [method, url, i < 4]));
    // Below steer, holding no team draws nothing; a steerer names the holder.
    expect([mayWrite(at("member"), "PATCH", "/api/teams/t1", client), mayWrite({ all: null, clients: { c1: "member" }, products: {} }, "PUT", "/api/teams/t1/holder", client)]).toEqual([false, true]);
  });

  it("reads the scope its caller names, not the route's id", () => {
    expect(mayWrite(at("admin"), "PATCH", "/api/products/p1", { kind: "product", id: "p2" })).toBe(false);
  });
});

describe("a sender's URL", () => {
  it("may differ from the hook's only in its ids", () => {
    expect(sameRoute("/api/sessions/a/end", "/api/sessions/b/end")).toBe(true);
    expect(sameRoute("/api/sessions/a/end", "/api/products/a/sittings/end")).toBe(false);
  });
});
