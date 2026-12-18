import { describe, expect, it } from "vitest";
import { guestClientOf, guestRefusal, guestTitle, reachedLead, reachedPages, refusalLine, refusedHeader, underLine, underPages } from "./refused-page";
import type { Scope } from "./scope";

const fixture: Scope = { kind: "product", id: "p1", slug: "fixture", name: "Fixture", clientId: "c1", clientName: "Personal" };
const personal: Scope = { kind: "client", id: "c1", slug: "personal", name: "Personal" };

describe("the refused page's words (AFK-5740)", () => {
  it("titles the page by its own name, and a page of one thing by its address alone", () => {
    expect(refusedHeader("/p/fixture/settings")).toEqual({ title: "Settings", page: "settings" });
    expect(refusedHeader("/p/fixture/settings/client")).toEqual({ title: "Settings", page: "settings" });
    expect(refusedHeader("/spend")).toEqual({ title: "Spend", page: "spend" });
    expect(refusedHeader("/c/personal/product-manager")).toEqual({ title: "Product manager", page: "product-manager" });
    expect(refusedHeader("/todos/FIX-12")).toEqual({ title: "FIX-12", page: "todos" });
    expect(refusedHeader("/sessions/s1")).toEqual({ title: "Session", page: null });
    expect(refusedHeader("/docs/d1")).toEqual({ title: "Doc", page: null });
  });

  it("keeps New product's parent, up to its client's Overview", () => {
    expect(refusedHeader("/c/personal/products/new")).toEqual({
      title: "New product",
      page: null,
      parent: { href: "/c/personal", label: "Overview" },
    });
  });

  it("names the role the page needs at the scope it was checked at, and the one the person holds", () => {
    expect(refusalLine("Settings", "steer", { kind: "product", id: "p1" }, "Fixture", "viewer")).toBe(
      "Settings is for a Member or an Admin of Fixture, and you're a Viewer there.",
    );
    expect(refusalLine("Settings", "steer", { kind: "client", id: "c1" }, "Personal", "viewer")).toBe(
      "Settings is for a Member or an Admin of Personal, and you're a Viewer there.",
    );
    expect(refusalLine("New product", "admin", { kind: "client", id: "c1" }, "Personal", "member")).toBe(
      "New product is for an Admin of Personal, and you're a Member there.",
    );
    expect(refusalLine("Spend", "steer", { kind: "all" }, null, "viewer")).toBe("Spend is for a Member or an Admin at All clients, and you're a Viewer there.");
  });

  it("says nothing of the scope or the need to someone with no role there", () => {
    expect(refusalLine("Session", "read", { kind: "product", id: "p2" }, null, null)).toBe("You hold no role where this page is.");
    expect(reachedPages(fixture, true, null, "settings")).toEqual([]);
  });

  it("lists the pages the person reaches there in the sidebar's order, the refused one left out", () => {
    expect(reachedLead(fixture)).toBe("At Fixture you can open:");
    expect(reachedLead({ kind: "all" })).toBe("At All clients you can open:");
    expect(reachedPages(fixture, true, "viewer", "settings")).toEqual([
      "overview", "inbox", "plan", "activity", "releases", "deployments", "explorations", "journeys", "docs", "todos",
    ]);
    // Teams is a client's (AFK-14294).
    expect(reachedPages(personal, true, "viewer", "settings")).toEqual(["overview", "inbox", "activity", "releases", "deployments", "explorations", "docs", "teams"]);
    // A Member refused New product reaches the managers and Settings too.
    const member = reachedPages(fixture, true, "member", null);
    expect(member.slice(-5)).toEqual(["architect", "spend", "metrics", "audit", "settings"]);
    expect(member).toContain("product-manager");
    // A product another team runs lists only what applies to it (AFK-2647).
    expect(reachedPages(fixture, false, "viewer", "settings")).toEqual(["overview", "inbox", "explorations", "docs"]);
  });

  // AFK-14294 (UX manager AFK-14301): a person whose roles are only at the client's products.
  it("tells someone whose roles are only at a client's products who the page is for, and offers Inbox and Teams", () => {
    expect(underLine("Overview", "read", "Acme Ltd")).toBe("Overview is for anyone with a role at Acme Ltd, and you hold a role only at its products.");
    expect(underLine("Spend", "steer", "Acme Ltd")).toBe("Spend is for a Member or an Admin of Acme Ltd, and you hold a role only at its products.");
    expect(underPages("overview")).toEqual(["inbox", "teams"]);
    expect(underPages("inbox")).toEqual(["teams"]);
  });
});

// AFK-14304: a Guest's refused page is worded from the address alone, names no person, and reads the same whether or not what it names exists.
describe("a Guest's refused page (AFK-14304)", () => {
  it("takes its title from the address: a ref where it names one, else the page", () => {
    expect(guestTitle("/p/acme-shop/todos/ACME-145")).toBe("ACME-145");
    expect(guestTitle("/todos/ACME-999")).toBe("ACME-999");
    expect(guestTitle("/c/acme-ltd/teams")).toBe("Teams");
    expect(guestTitle("/c/acme-ltd")).toBe("Overview");
  });

  it("names the client as an Admin's, never a person", () => {
    expect(guestRefusal("ACME-145", "Acme Ltd")).toEqual({
      line: "ACME-145 is outside what your Guest seat reaches.",
      seat: "At Acme Ltd you see what is addressed to you: the teams you hold, the asks assigned to you and the questions that name you. Your Inbox holds them.",
      more: "To reach more of Acme Ltd, ask an Admin of Acme Ltd.",
    });
  });

  it("names the Guest client the address opens with, else their first by name", () => {
    const mine = [{ slug: "globex", name: "Globex" }, { slug: "acme-ltd", name: "Acme Ltd" }];
    expect(guestClientOf("/c/globex/teams", mine)?.name).toBe("Globex");
    expect(guestClientOf("/p/acme-shop/todos/ACME-1", mine)?.name).toBe("Acme Ltd");
    expect(guestClientOf("/c/initech", mine)?.name).toBe("Acme Ltd");
  });
});
