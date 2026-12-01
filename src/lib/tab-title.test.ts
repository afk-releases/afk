import { describe, expect, it } from "vitest";
import { FALLBACK_TITLE, PAGE_TITLE, refTitle, scopeName, tabTitle } from "./tab-title";
import { ALL, type Scope } from "./scope";

const client: Scope = { kind: "client", id: "c1", slug: "acme", name: "Acme Limited" };
const product: Scope = {
  kind: "product",
  id: "p1",
  slug: "shop",
  name: "shop",
  clientId: "c1",
  clientName: "Acme Limited",
};

// AFK-867's table, row by row.
describe("tabTitle", () => {
  it("names Overview at All by its name alone", () => {
    expect(tabTitle({ name: "Overview", scope: scopeName(ALL) })).toBe("Overview");
  });

  it("names a page at All by its name alone", () => {
    for (const name of ["Inbox", "Activity", "Explorations"]) {
      expect(tabTitle({ name, scope: scopeName(ALL) })).toBe(name);
    }
  });

  it("follows the page with the client or the product it is at", () => {
    expect(tabTitle({ name: "Activity", scope: scopeName(client) })).toBe("Activity · Acme Limited");
    expect(tabTitle({ name: "Activity", scope: scopeName(product) })).toBe("Activity · shop");
  });

  it("leads the Inbox with its count while items are open, and only then", () => {
    expect(tabTitle({ name: "Inbox", scope: "shop", count: 3 })).toBe("(3) Inbox · shop");
    expect(tabTitle({ name: "Inbox", scope: "shop", count: 0 })).toBe("Inbox · shop");
    expect(tabTitle({ name: "Inbox", count: null })).toBe("Inbox");
  });

  it("gives an Inbox item the count, then its subject", () => {
    expect(tabTitle({ name: "Inbox", scope: "shop", selected: "Deploy window", count: 3 })).toBe(
      "(3) Deploy window",
    );
  });

  it("leads with a todo or an epic selected in place, ref first, and no scope", () => {
    const selected = refTitle("AFK-833", "Todos at product scope: a list…");
    expect(tabTitle({ name: "Activity", scope: "shop", selected })).toBe("AFK-833 Todos at product scope: a list…");
  });

  it("names a doc open in place by its title", () => {
    expect(tabTitle({ name: "Docs", scope: "shop", selected: "Overview" })).toBe("Overview");
  });

  it("names a session by its ref and title, or its title where it has no ref", () => {
    expect(tabTitle({ name: refTitle("AFK-866", "Browser tab titles") })).toBe("AFK-866 Browser tab titles");
    expect(tabTitle({ name: refTitle(null, "Ops manager pass") })).toBe("Ops manager pass");
  });

  it("names a manager's page with its product", () => {
    expect(tabTitle({ name: PAGE_TITLE["ops-manager"], scope: "shop" })).toBe("Ops manager · shop");
  });

  it("names a client's or a product's own page once, and its other pages after it", () => {
    expect(tabTitle({ name: "shop", scope: "shop" })).toBe("shop");
    expect(tabTitle({ name: "Acme Limited", scope: "Acme Limited" })).toBe("Acme Limited");
    expect(tabTitle({ name: "Todos", scope: "shop" })).toBe("Todos · shop");
    expect(tabTitle({ name: "Docs", scope: "Acme Limited" })).toBe("Docs · Acme Limited");
  });

  it("names a page that isn't at this scope with the scope it was asked at", () => {
    expect(tabTitle({ name: "Todos", scope: scopeName(client) })).toBe("Todos · Acme Limited");
  });

  it("names Spend and Metrics with their scope, and Settings with none", () => {
    expect(tabTitle({ name: "Spend", scope: "shop" })).toBe("Spend · shop");
    expect(tabTitle({ name: "Metrics", scope: null })).toBe("Metrics");
    expect(tabTitle({ name: "Settings", scope: null })).toBe("Settings");
  });

  it("falls back to afk where nothing is named", () => {
    expect(tabTitle({})).toBe(FALLBACK_TITLE);
    expect(tabTitle({ name: "  ", scope: "shop" })).toBe("afk");
  });

  it("keeps a long title whole, for the browser to truncate", () => {
    const long = "x".repeat(300);
    expect(tabTitle({ selected: refTitle("AFK-1", long) })).toBe(`AFK-1 ${long}`);
  });
});
