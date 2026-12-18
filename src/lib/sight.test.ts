import { describe, expect, it } from "vitest";
import { ownerScopeOf } from "./domain/activity";
import { adminAll, EVERYTHING, guestAt, may, onlyAtProducts, onlyGuest, reachesAny, readsUnder, roleIn, productOwner, seesClient, seesOwner, seesProduct, type Sight } from "./sight";
import { SIGHT_HEADER, sightFrom } from "./sight-header";

/* A person's reach (AFK-1039): the highest role reaching a scope, and what each role may do. */

const viewerOnGlobex: Sight = { all: null, clients: {}, products: { globex: "viewer" } };
const memberAtClient: Sight = { all: null, clients: { acme: "member" }, products: { till: "member", shop: "admin" } };
const viewerAtAll: Sight = { all: "viewer", clients: {}, products: { globex: "admin" } };

describe("what a person may do at a scope (AFK-1039)", () => {
  it("lets a Viewer read and nothing more, and only where they hold it", () => {
    expect(may(viewerOnGlobex, "read", { kind: "product", id: "globex" })).toBe(true);
    expect(may(viewerOnGlobex, "steer", { kind: "product", id: "globex" })).toBe(false);
    expect(may(viewerOnGlobex, "read", { kind: "product", id: "till" })).toBe(false);
    expect(may(viewerOnGlobex, "read", { kind: "all" })).toBe(false);
    expect(seesClient(viewerOnGlobex, "globex")).toBe(false);
  });

  it("takes All clients' role as the floor, and a narrower higher role over it", () => {
    expect(roleIn(viewerAtAll, { kind: "product", id: "till" })).toBe("viewer");
    expect(roleIn(viewerAtAll, { kind: "product", id: "globex" })).toBe("admin");
    expect(may(viewerAtAll, "admin", { kind: "product", id: "globex" })).toBe(true);
    expect(adminAll(viewerAtAll)).toBe(false);
  });

  it("keeps a Member from an Admin's acts, and an Admin of a product from All clients'", () => {
    expect(may(memberAtClient, "steer", { kind: "client", id: "acme" })).toBe(true);
    expect(may(memberAtClient, "admin", { kind: "product", id: "till" })).toBe(false);
    expect(may(memberAtClient, "admin", { kind: "product", id: "shop" })).toBe(true);
    expect(may(memberAtClient, "adminAll", { kind: "product", id: "shop" })).toBe(false);
  });

  it("shows what belongs to no scope only to someone who reads All clients (AFK-2033)", () => {
    expect(seesOwner(viewerOnGlobex, null)).toBe(false);
    expect(seesOwner(viewerOnGlobex, undefined)).toBe(false);
    expect(seesOwner(viewerAtAll, null)).toBe(true);
    expect(seesOwner(viewerOnGlobex, productOwner("globex"))).toBe(true);
    expect(seesOwner(viewerOnGlobex, productOwner("till"))).toBe(false);
    expect(seesOwner(viewerOnGlobex, productOwner(null))).toBe(false);
  });

  it("shows a client's things to a role at that client or above, never to a role on one of its products alone", () => {
    expect(seesOwner(memberAtClient, { kind: "client", id: "acme" })).toBe(true);
    expect(seesOwner(viewerOnGlobex, { kind: "client", id: "acme" })).toBe(false);
    expect(seesOwner(viewerAtAll, { kind: "client", id: "acme" })).toBe(true);
    expect(seesOwner(viewerOnGlobex, { kind: "all" })).toBe(false);
    expect(seesOwner(viewerAtAll, { kind: "all" })).toBe(true);
  });

  it("leaves a Mac's one person, and anyone with no sight of their own, everything", () => {
    expect(may(EVERYTHING, "adminAll", { kind: "all" })).toBe(true);
    expect(seesProduct(EVERYTHING, "anything")).toBe(true);
  });
});

describe("whose an Inbox item is (AFK-8606)", () => {
  const atClient = { product: null, client: { id: "acme", name: "Acme" } };
  it("cuts a client session's question by its client: its people see it, another client's and a product's alone don't", () => {
    expect(ownerScopeOf(atClient)).toEqual({ kind: "client", id: "acme" });
    expect(seesOwner(memberAtClient, ownerScopeOf(atClient))).toBe(true);
    expect(seesOwner(viewerOnGlobex, ownerScopeOf(atClient))).toBe(false);
    expect(seesOwner({ all: null, clients: {}, products: { till: "admin" } }, ownerScopeOf(atClient))).toBe(false);
    expect(seesOwner(viewerAtAll, ownerScopeOf(atClient))).toBe(true);
  });

  it("keeps a product's item its product's, and one with neither at All clients", () => {
    expect(ownerScopeOf({ product: { id: "till" } })).toEqual(productOwner("till"));
    expect(ownerScopeOf({ product: null })).toBeNull();
    expect(seesOwner(memberAtClient, ownerScopeOf({ product: null }))).toBe(false);
  });
});

describe("a client reached only through its products (AFK-14294)", () => {
  it("is a reader of its teams who holds no role at the client, and a role at one of its products", () => {
    // Globex the product is Acme's; till and shop too.
    expect(onlyAtProducts(viewerOnGlobex, "acme", ["globex", "till"])).toBe(true);
    expect(readsUnder(viewerOnGlobex, "acme", ["globex", "till"])).toBe(true);
    // A role at the client, or at All clients, is no such reach: they read the client whole.
    expect(onlyAtProducts(memberAtClient, "acme", ["till"])).toBe(false);
    expect(readsUnder(memberAtClient, "acme", [])).toBe(true);
    expect(onlyAtProducts(viewerAtAll, "acme", ["globex"])).toBe(false);
    // A role at none of the client's products reads none of its teams.
    expect(readsUnder(viewerOnGlobex, "acme", ["till", "shop"])).toBe(false);
  });
});

// AFK-14304: Guest reaches nothing, and rides the sight only for what is addressed to them and the chrome.
describe("a Guest's sight (AFK-14304)", () => {
  const maria: Sight = { all: null, clients: {}, products: {}, guest: ["acme"] };
  it("reaches no scope, and names the clients where they are a Guest alone", () => {
    expect([may(maria, "read", { kind: "client", id: "acme" }), seesClient(maria, "acme"), reachesAny(maria), onlyGuest(maria), guestAt(maria)]).toEqual([false, false, false, true, ["acme"]]);
    const alsoViewer: Sight = { ...maria, products: { till: "viewer" } };
    expect([reachesAny(alsoViewer), onlyGuest(alsoViewer), guestAt(alsoViewer)]).toEqual([true, false, ["acme"]]);
    expect(guestAt(viewerOnGlobex)).toEqual([]);
  });

  it("crosses the proxy's header whole, and nothing a header adds beside ids", () => {
    const h = new Headers({ [SIGHT_HEADER]: JSON.stringify({ ...maria, guest: ["acme", 7] }) });
    expect(sightFrom(h)).toEqual(maria);
    expect(sightFrom(new Headers({ [SIGHT_HEADER]: JSON.stringify(viewerOnGlobex) }))).toEqual(viewerOnGlobex);
  });
});
