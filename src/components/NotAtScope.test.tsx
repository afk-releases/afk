// @vitest-environment jsdom
//
// Q8. A page that does not exist at the scope reads as accessible to axe, at
// All clients with each client's products headed, and for Docs at a client.

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SidebarProvider } from "@/components/ui/sidebar";
import { expectAccessible } from "./test-a11y";

vi.mock("@/lib/store/bound/clients", () => ({
  listClients: async () => [
    { id: "c1", slug: "acme", name: "Acme" },
    { id: "c2", slug: "fixture-client", name: "Fixture client" },
  ],
}));
vi.mock("@/lib/store/bound/products", () => ({
  listProductNames: async () => [
    { id: "p1", slug: "fixture", name: "Fixture", clientId: "c1", status: "active" },
    { id: "p2", slug: "fixture-shop", name: "Fixture shop", clientId: "c1", status: "active" },
    { id: "p3", slug: "old", name: "Old fixture", clientId: "c2", status: "archived" },
  ],
}));
vi.mock("next/navigation", () => ({ usePathname: () => "/todos", useSearchParams: () => new URLSearchParams() }));
vi.mock("./ScopeProvider", () => ({ useScope: () => ({ scope: { kind: "all" } }) }));
vi.mock("./LimitGauge", () => ({ default: () => null }));

const { default: NotAtScope, TeamsNotAtScope } = await import("./NotAtScope");

beforeEach(() => {
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("NotAtScope", () => {
  it("reads as accessible to axe for Todos at All clients (Q8)", async () => {
    render(<SidebarProvider>{await NotAtScope({ page: "todos", scope: { kind: "all" } })}</SidebarProvider>);
    expect(screen.getByRole("heading", { level: 2, name: "Acme" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "Fixture shop" })).toBeTruthy();
    await expectAccessible(document.body, "NotAtScope");
  });

  it("reads as accessible to axe for Docs at a client (Q8)", async () => {
    const scope = { kind: "client", id: "c1", slug: "acme", name: "Acme" } as const;
    render(<SidebarProvider>{await NotAtScope({ page: "docs", scope })}</SidebarProvider>);
    expect(screen.getByRole("link", { name: "Acme" })).toBeTruthy();
    await expectAccessible(document.body, "NotAtScope docs");
  });

  // AFK-14294: teams belong to a client, so a product names its client and All lists them.
  it("says where Teams are at a product and at All clients, linking each client's", async () => {
    const shop = { kind: "product" as const, id: "p2", slug: "fixture-shop", name: "Fixture shop", clientId: "c1", clientName: "Acme" };
    render(<SidebarProvider>{await TeamsNotAtScope({ scope: shop })}</SidebarProvider>);
    expect(screen.getByText("Teams belong to a client. Fixture shop is Acme's.")).toBeTruthy();
    expect(screen.getAllByRole("link").map((a) => a.getAttribute("href"))).toEqual(["/c/acme/teams"]);
    await expectAccessible(document.body, "Teams at a product");
    cleanup();
    render(<SidebarProvider>{await TeamsNotAtScope({ scope: { kind: "all" } })}</SidebarProvider>);
    expect(screen.getByText("Teams belong to a client. Pick one.")).toBeTruthy();
    expect(screen.getAllByRole("link").map((a) => a.getAttribute("href"))).toEqual(["/c/acme/teams", "/c/fixture-client/teams"]);
  });
});
