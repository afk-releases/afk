import { describe, expect, it } from "vitest";
import type { NavTree } from "./domain/chrome-status";
import {
  ALL,
  clientAt,
  inboxCountAt,
  inboxItemAt,
  inScope,
  oldPagePath,
  pageAtScope,
  pageHref,
  resolveScope,
  scopeOfPath,
  scopeProductIds,
  settingsHref,
  settingsTabs,
  switcherCounts,
  type Scope,
} from "./scope";

const nav: NavTree = {
  clients: [
    {
      id: "personal",
      name: "Personal",
      slug: "personal",
      products: [{ id: "p-afk", name: "afk", slug: "afk", demo: null, rolesOn: [], managed: true }],
    },
    {
      id: "c-acme",
      name: "Acme Limited",
      slug: "acme-limited",
      products: [
        { id: "p-web", name: "Acme Orders", slug: "acme-orders", demo: null, rolesOn: [], managed: true },
        { id: "p-shop", name: "acme-shop", slug: "acme-shop", demo: null, rolesOn: [], managed: true },
      ],
    },
  ],
};
const client: Scope = { kind: "client", id: "c-acme", slug: "acme-limited", name: "Acme Limited" };
const product: Scope = { kind: "product", id: "p-afk", slug: "afk", name: "afk", clientId: "personal", clientName: "Personal" };

describe("scopeOfPath", () => {
  it("reads the scope and the page from a scoped path, and bare paths as All", () => {
    expect(scopeOfPath("/activity")).toEqual({ page: "activity", scope: { kind: "all" } });
    expect(scopeOfPath("/c/acme-limited/inbox")).toEqual({
      page: "inbox",
      scope: { kind: "client", by: "slug", key: "acme-limited" },
    });
    expect(scopeOfPath("/p/afk/explorations").page).toBe("explorations");
    expect(scopeOfPath("/c/acme-limited/ux-manager").page).toBe("ux-manager");
    expect(scopeOfPath("/").page).toBe("overview");
    expect(scopeOfPath("/todos")).toEqual({ page: "todos", scope: { kind: "all" } });
  });

  it("reads Overview as the scope's own path, and Docs beneath it (AFK-834)", () => {
    expect(scopeOfPath("/c/acme-limited")).toEqual({
      page: "overview",
      scope: { kind: "client", by: "slug", key: "acme-limited" },
    });
    expect(scopeOfPath("/p/afk")).toEqual({ page: "overview", scope: { kind: "product", by: "slug", key: "afk" } });
    expect(scopeOfPath("/p/afk/docs").page).toBe("docs");
    expect(scopeOfPath("/docs")).toEqual({ page: "docs", scope: { kind: "all" } });
  });

  it("leaves the scope alone on a todo alone", () => {
    expect(scopeOfPath("/todos/AFK-1")).toEqual({ page: "todos", scope: null });
  });

  // The refused page draws at `/refused/<path>` on the server and at `<path>` in the browser: the same scope both sides (AFK-14394).
  it("reads a refused page's scope from the address asked for", () => {
    for (const path of ["/p/afk/settings", "/c/acme-limited", "/todos/AFK-1", "/activity", "/"]) {
      expect([path, scopeOfPath(`/refused${path === "/" ? "" : path}`)]).toEqual([path, scopeOfPath(path)]);
    }
  });
});

describe("Settings by scope (AFK-980)", () => {
  const product: Scope = { kind: "product", id: "p1", slug: "afk", name: "afk", clientId: "c1", clientName: "Dev Squad" };
  const client: Scope = { kind: "client", id: "c1", slug: "dev-squad", name: "Dev Squad" };

  it("is a page of the scope, its tabs above it included", () => {
    expect(scopeOfPath("/settings")).toEqual({ page: "settings", scope: { kind: "all" } });
    expect(scopeOfPath("/c/dev-squad/settings")).toEqual({
      page: "settings",
      scope: { kind: "client", by: "slug", key: "dev-squad" },
    });
    // A level above keeps the switcher on the scope you are at.
    expect(scopeOfPath("/p/afk/settings/client")).toEqual({
      page: "settings",
      scope: { kind: "product", by: "slug", key: "afk" },
    });
    expect(scopeOfPath("/c/dev-squad/settings/all").scope).toEqual({ kind: "client", by: "slug", key: "dev-squad" });
    expect(pageAtScope("settings", ALL)).toBe(true);
    expect(pageAtScope("settings", product)).toBe(true);
  });

  it("goes to the scope's own Settings from the sidebar", () => {
    expect(pageHref("settings", ALL)).toBe("/settings");
    expect(pageHref("settings", client)).toBe("/c/dev-squad/settings");
    expect(pageHref("settings", product)).toBe("/p/afk/settings");
  });

  it("names the levels above a scope, narrowest first, and none at All", () => {
    expect(settingsTabs(ALL)).toEqual([]);
    expect(settingsTabs(client)).toEqual([
      { level: "client", href: "/c/dev-squad/settings" },
      { level: "all", href: "/c/dev-squad/settings/all" },
    ]);
    expect(settingsTabs(product)).toEqual([
      { level: "product", href: "/p/afk/settings" },
      { level: "client", href: "/p/afk/settings/client" },
      { level: "all", href: "/p/afk/settings/all" },
    ]);
    expect(settingsHref(product, "client", "credentials")).toBe("/p/afk/settings/client#credentials");
    expect(settingsHref(ALL, "all", "model-accounts")).toBe("/settings#model-accounts");
  });
});

describe("Spend and Metrics at each scope (AFK-830)", () => {
  it("read their scope from the path, bare as All", () => {
    expect(scopeOfPath("/spend")).toEqual({ page: "spend", scope: { kind: "all" } });
    expect(scopeOfPath("/c/acme-limited/metrics")).toEqual({
      page: "metrics",
      scope: { kind: "client", by: "slug", key: "acme-limited" },
    });
    expect(scopeOfPath("/p/afk/spend").page).toBe("spend");
  });

  it("keep the scope in the sidebar's links", () => {
    expect(pageHref("spend", ALL)).toBe("/spend");
    expect(pageHref("spend", client)).toBe("/c/acme-limited/spend");
    expect(pageHref("metrics", product)).toBe("/p/afk/metrics");
    expect(pageAtScope("spend", client)).toBe(true);
  });
});

describe("pageHref", () => {
  it("keeps the page across scopes", () => {
    expect(pageHref("activity", ALL)).toBe("/activity");
    expect(pageHref("activity", client)).toBe("/c/acme-limited/activity");
    expect(pageHref("activity", product)).toBe("/p/afk/activity");
  });

  it("sends a page that isn't at the scope to its not-at-this-scope page", () => {
    expect(pageHref("todos", client)).toBe("/c/acme-limited/todos");
    expect(pageHref("todos", ALL)).toBe("/todos");
    expect(pageHref("ux-manager", client)).toBe("/c/acme-limited/ux-manager");
    expect(pageHref("docs", ALL)).toBe("/docs");
  });

  it("sends Overview to the scope's own path, and Docs, Todos and a manager beneath it (AFK-832, AFK-833, AFK-834)", () => {
    expect(pageHref("overview", ALL)).toBe("/");
    expect(pageHref("overview", client)).toBe("/c/acme-limited");
    expect(pageHref("overview", product)).toBe("/p/afk");
    expect(pageHref("docs", client)).toBe("/c/acme-limited/docs");
    expect(pageHref("docs", product)).toBe("/p/afk/docs");
    expect(pageHref("todos", product)).toBe("/p/afk/todos");
    expect(pageHref("ops-manager", product)).toBe("/p/afk/ops-manager");
  });
});

describe("oldPagePath (AFK-834)", () => {
  it("sends each of the product page's tabs to its own page, the other parameters riding along", () => {
    expect(oldPagePath("product", "afk", {})).toBe("/p/afk");
    expect(oldPagePath("product", "afk", { tab: "overview" })).toBe("/p/afk");
    expect(oldPagePath("product", "afk", { tab: "explorations" })).toBe("/p/afk");
    expect(oldPagePath("product", "afk", { tab: "docs", doc: "d1" })).toBe("/p/afk/docs?doc=d1");
    expect(oldPagePath("product", "afk", { tab: "details" })).toBe("/p/afk/docs");
    expect(oldPagePath("product", "afk", { doc: "d1" })).toBe("/p/afk/docs?doc=d1");
    expect(oldPagePath("product", "afk", { tab: "todos", todo: "AFK-1", epic: "AFK-2" })).toBe(
      "/p/afk/todos/AFK-1?epic=AFK-2",
    );
    expect(oldPagePath("product", "afk", { tab: "managers", session: "s1" })).toBe("/p/afk/product-manager?session=s1");
    expect(oldPagePath("product", "afk", { tab: "tech-lead" })).toBe("/p/afk/tech-lead");
  });

  it("sends the client page to its Overview, or its Docs where the link names a document", () => {
    expect(oldPagePath("client", "acme-limited", {})).toBe("/c/acme-limited");
    expect(oldPagePath("client", "acme-limited", { doc: "d1" })).toBe("/c/acme-limited/docs?doc=d1");
  });
});

describe("pageAtScope", () => {
  it("hides Docs at All, and Todos and the managers below product scope", () => {
    expect(pageAtScope("docs", ALL)).toBe(false);
    expect(pageAtScope("docs", client)).toBe(true);
    expect(pageAtScope("todos", client)).toBe(false);
    expect(pageAtScope("todos", product)).toBe(true);
    expect(pageAtScope("product-manager", client)).toBe(false);
    expect(pageAtScope("product-manager", product)).toBe(true);
    expect(pageAtScope("inbox", ALL)).toBe(true);
  });
});

describe("resolveScope and scopeProductIds", () => {
  it("names a path's scope from the nav, and a client holds its live products", () => {
    expect(resolveScope({ kind: "client", by: "slug", key: "acme-limited" }, nav)).toEqual(client);
    expect(resolveScope({ kind: "product", by: "id", key: "p-afk" }, nav)).toEqual(product);
    expect(resolveScope({ kind: "product", by: "slug", key: "gone" }, nav)).toBeNull();
    expect([...scopeProductIds(client, nav)!]).toEqual(["p-web", "p-shop"]);
    expect(scopeProductIds(ALL, nav)).toBeNull();
  });
});

describe("the Inbox by scope", () => {
  const inbox = { products: ["p-afk", "p-afk", "p-shop", null, "p-archived"] };

  it("shows an item at every scope holding its product, and one with none everywhere", () => {
    expect(inScope(null, new Set(["p-afk"]))).toBe(true);
    expect(inScope("p-shop", new Set(["p-afk"]))).toBe(false);
    expect(inboxCountAt(inbox, null)).toBe(5);
    expect(inboxCountAt(inbox, scopeProductIds(product, nav))).toBe(3);
    expect(inboxCountAt(inbox, scopeProductIds(client, nav))).toBe(2);
  });

  it("counts the switcher's rows by what each owns, and All by everything", () => {
    const counts = switcherCounts(inbox, nav);
    expect(counts.all).toBe(5);
    expect(counts.products.get("p-afk")).toBe(2);
    expect(counts.clients.get("personal")).toBe(2);
    expect(counts.clients.get("c-acme")).toBe(1);
  });

  // AFK-2031: a client's own item (a client session's question or stuck row) is its client's, and no product's.
  const withClients = { products: ["p-shop", null, null, null], clients: [null, "c-acme", "personal", null] };

  it("shows a client's own item at All clients and at its client alone, and one nothing owns everywhere", () => {
    expect(inboxItemAt(null, "c-acme", null, null)).toBe(true);
    expect(inboxItemAt(null, "c-acme", scopeProductIds(client, nav), clientAt(client))).toBe(true);
    expect(inboxItemAt(null, "c-acme", scopeProductIds(product, nav), clientAt(product))).toBe(false);
    expect(inboxItemAt(null, null, scopeProductIds(product, nav), clientAt(product))).toBe(true);
    expect(inboxItemAt("p-shop", null, scopeProductIds(client, nav), clientAt(client))).toBe(true);
    expect(inboxCountAt(withClients, scopeProductIds(client, nav), clientAt(client))).toBe(3);
    expect(inboxCountAt(withClients, scopeProductIds(product, nav), clientAt(product))).toBe(1);
  });

  // AFK-14296: a team's item, its client's own, lists too at each of the client's products its requests are about.
  const withTeam = { products: ["p-shop", null, null], clients: [null, "c-acme", "c-acme"], places: [null, ["p-web", "p-shop"], []] };
  const shopOnly = { kind: "product" as const, id: "p-shop", slug: "acme-shop", name: "acme-shop", clientId: "c-acme", clientName: "Acme Limited" };

  it("lists a team's item at its client and at each product it is about, and nowhere else", () => {
    expect(inboxItemAt(null, "c-acme", scopeProductIds(shopOnly, nav), clientAt(shopOnly), ["p-web", "p-shop"])).toBe(true);
    expect(inboxItemAt(null, "c-acme", scopeProductIds(product, nav), clientAt(product), ["p-web", "p-shop"])).toBe(false);
    expect(inboxItemAt(null, "c-acme", scopeProductIds(client, nav), clientAt(client), ["p-web", "p-shop"])).toBe(true);
    // The client's own item that lists nowhere else stays at its client alone.
    expect(inboxCountAt(withTeam, scopeProductIds(shopOnly, nav), clientAt(shopOnly))).toBe(2);
    expect(inboxCountAt(withTeam, scopeProductIds(client, nav), clientAt(client))).toBe(3);
  });

  it("counts a team's item once on each row that lists it, its client's included, however many of its products it is about", () => {
    const counts = switcherCounts(withTeam, nav);
    expect(counts.all).toBe(3);
    expect(counts.clients.get("c-acme")).toBe(3);
    expect(counts.products.get("p-shop")).toBe(2);
    expect(counts.products.get("p-web")).toBe(1);
    expect(counts.clients.get("personal")).toBe(0);
  });

  it("counts a client's own item on its client's row, and on no product's", () => {
    const counts = switcherCounts(withClients, nav);
    expect(counts.all).toBe(4);
    expect(counts.clients.get("c-acme")).toBe(2);
    expect(counts.clients.get("personal")).toBe(1);
    expect([...counts.products.values()].reduce((a, b) => a + b, 0)).toBe(1);
  });
});
