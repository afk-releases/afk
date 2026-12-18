// @vitest-environment jsdom
//
// The desk sidebar (AFK-978): Overview first, then Inbox, Plan at
// a product (AFK-1185), Activity and Explorations; Docs and Todos; the managers; Spend, Metrics and
// Settings. The foot is the terminal and you.

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Scope } from "@/lib/scope";
import { SidebarProvider, SidebarTrigger } from "@/components/ui/sidebar";
import NavRail from "./NavRail";
import { SightProvider } from "./SightProvider";
import { StatusFailureContext } from "./useStatusFailure";
import { YouProvider } from "./you-context";
import { stubViewport } from "./test-viewport";
import { expectAccessible } from "./test-a11y";

beforeEach(() => {
  stubViewport();
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  status = READ;
});

vi.mock("next/navigation", () => ({ usePathname: () => "/p/afk/activity" }));
let scope: Scope = { kind: "all" };
vi.mock("./ScopeProvider", () => ({ useScope: () => ({ scope }) }));
const READ = {
  explorationsWaiting: 0,
  nav: { clients: [{ id: "c1", products: [{ id: "p1", rolesOn: [] }, { id: "p2", rolesOn: ["security_lead"], managed: false }] }] },
};
// Held at null, the status hasn't answered (AFK-8508).
let status: typeof READ | null = READ;
vi.mock("./StatusProvider", () => ({ useAppStatus: () => status }));
vi.mock("./InboxProvider", () => ({ useInboxCount: () => 0 }));
vi.mock("./Switcher", () => ({ default: () => null }));
vi.mock("./ReleaseControl", () => ({ SidebarVersion: () => null }));
vi.mock("./TerminalDrawer", () => ({ TerminalRailButton: () => <button type="button">Terminal</button> }));

const AFK: Scope = { kind: "product", id: "p1", slug: "afk", name: "afk", clientId: "c1", clientName: "Personal" };

function rail(open = true) {
  render(
    <YouProvider you={{ id: "p-1", name: "Avery Quinn", signIn: "avery@github", signOut: null }}>
      <SidebarProvider defaultOpen={open}>
        <SidebarTrigger />
        <NavRail />
      </SidebarProvider>
    </YouProvider>,
  );
}

// What Tab can land on: jsdom walks no tab order, so this is every control
// not under an `inert` box, as a browser reads it.
function tabbable(root: Element): Element[] {
  return [...root.querySelectorAll("a[href], button, input, select, textarea, [tabindex]")].filter(
    (el) => el.getAttribute("tabindex") !== "-1" && !el.closest("[inert]"),
  );
}

describe("NavRail", () => {
  it("reads Overview first and Settings with Spend and Metrics, at a product", () => {
    scope = AFK;
    rail();
    expect(screen.getAllByRole("link").map((a) => a.getAttribute("title"))).toEqual([
      "Overview",
      "Inbox",
      "Plan",
      "Activity",
      "Releases",
      "Deployments",
      "Explorations",
      "Journeys",
      "Docs",
      "Todos",
      "Product manager",
      "UX manager",
      "Tech lead",
      "Ops manager",
      "Security lead",
      "Delivery lead",
      "Architect",
      "Spend",
      "Metrics",
      "Audit",
      "Settings",
    ]);
    expect(screen.getByRole("link", { name: "Settings" }).getAttribute("href")).toBe("/p/afk/settings");
  });

  // AFK-2647, board 3 of AFK-2418's design: only what applies to a product another team runs.
  it("lists only what applies at an unmanaged product, its four managers Off but the one that's on", () => {
    scope = { kind: "product", id: "p2", slug: "team-app", name: "Team app", clientId: "c1", clientName: "Personal" };
    rail();
    expect(screen.getAllByRole("link").map((a) => a.getAttribute("title"))).toEqual([
      "Overview",
      "Inbox",
      "Explorations",
      "Docs",
      "Architect",
      "Security lead",
      "Tech lead",
      "Ops manager",
      "Spend",
      "Audit",
      "Settings",
    ]);
    const offs = ["Architect", "Security lead", "Tech lead", "Ops manager"].filter((name) =>
      screen.getByRole("link", { name: new RegExp(`^${name}`) }).textContent?.includes("Off"),
    );
    expect(offs).toEqual(["Architect", "Tech lead", "Ops manager"]);
  });

  // AFK-8508: until the status says which kind of product it is, only what every product has, and Loading… for its managers.
  it("lists only what every product has, and Loading… in its managers' place, until the status answers", async () => {
    scope = AFK;
    status = null;
    rail();
    expect(screen.getAllByRole("link").map((a) => a.getAttribute("title"))).toEqual(["Overview", "Inbox", "Explorations", "Docs", "Spend", "Audit", "Settings"]);
    expect(await screen.findByText("Loading…")).toBeTruthy();
    expect(screen.queryByText("Off")).toBeNull();
  });

  it("says the status couldn't be read in its managers' place where its first read failed", () => {
    scope = AFK;
    status = null;
    render(
      <StatusFailureContext.Provider value="afk didn't answer.">
        <YouProvider you={{ id: "p-1", name: "Avery Quinn", signIn: "avery@github", signOut: null }}>
          <SidebarProvider>
            <NavRail />
          </SidebarProvider>
        </YouProvider>
      </StatusFailureContext.Provider>,
    );
    const line = screen.getByRole("status");
    expect(line.textContent).toBe("afk's status couldn't be read. afk didn't answer.");
    expect(line.className).toContain("text-muted-foreground");
  });

  it("reaches Releases after Activity at a client and at All clients (AFK-1662)", () => {
    scope = { kind: "client", id: "c1", slug: "personal", name: "Personal" };
    rail();
    const titles = screen.getAllByRole("link").map((a) => a.getAttribute("title"));
    expect(titles.indexOf("Releases")).toBe(titles.indexOf("Activity") + 1);
    expect(screen.getByRole("link", { name: "Releases" }).getAttribute("href")).toBe("/c/personal/releases");
    cleanup();
    scope = { kind: "all" };
    rail();
    expect(screen.getByRole("link", { name: "Releases" }).getAttribute("href")).toBe("/releases");
  });

  // A client's teams (AFK-14294, UX manager AFK-14301).
  it("shows Teams after Docs at a client alone, and Inbox and Teams alone to someone whose roles are only at its products", () => {
    scope = { kind: "client", id: "c1", slug: "personal", name: "Personal" };
    rail();
    const titles = screen.getAllByRole("link").map((a) => a.getAttribute("title"));
    expect(titles.indexOf("Teams")).toBe(titles.indexOf("Docs") + 1);
    expect(screen.getByRole("link", { name: "Teams" }).getAttribute("href")).toBe("/c/personal/teams");
    cleanup();
    render(
      <YouProvider you={{ id: "p-1", name: "Jo Bell", signIn: "jo@github", signOut: null }}>
        <SightProvider sight={{ all: null, clients: {}, products: { p1: "member" } }}>
          <SidebarProvider defaultOpen>
            <NavRail />
          </SidebarProvider>
        </SightProvider>
      </YouProvider>,
    );
    expect(screen.getAllByRole("link").map((a) => a.getAttribute("title"))).toEqual(["Inbox", "Teams"]);
    cleanup();
    scope = AFK;
    rail();
    expect(screen.queryByRole("link", { name: "Teams" })).toBeNull();
    cleanup();
    scope = { kind: "all" };
    rail();
    expect(screen.queryByRole("link", { name: "Teams" })).toBeNull();
  });

  // AFK-14304: a Guest and nothing more holds the Inbox alone, wherever the switcher stands.
  it("shows a Guest the Inbox alone, and no managers, Settings or terminal", () => {
    scope = { kind: "client", id: "c1", slug: "personal", name: "Personal" };
    render(
      <YouProvider you={{ id: "p-2", name: "Maria Costa", signIn: "maria@acme.example", signOut: "/logout" }}>
        <SightProvider sight={{ all: null, clients: {}, products: {}, guest: ["c1"] }}>
          <SidebarProvider defaultOpen>
            <NavRail />
          </SidebarProvider>
        </SightProvider>
      </YouProvider>,
    );
    expect(screen.getAllByRole("link").map((a) => [a.getAttribute("title"), a.getAttribute("href")])).toEqual([["Inbox", "/c/personal/inbox"]]);
    expect(screen.queryByRole("button", { name: "Terminal" })).toBeNull();
  });

  // Journeys belong to a product (AFK-1856): hidden at a client and at All, as Todos are.
  it("shows Journeys at a product only, between Explorations and Docs", () => {
    scope = { kind: "client", id: "c1", slug: "personal", name: "Personal" };
    rail();
    expect(screen.queryByRole("link", { name: "Journeys" })).toBeNull();
    cleanup();
    scope = { kind: "all" };
    rail();
    expect(screen.queryByRole("link", { name: "Journeys" })).toBeNull();
  });

  it("ends with the terminal, then you", () => {
    scope = { kind: "all" };
    rail();
    const buttons = screen.getAllByRole("button").map((b) => b.textContent ?? "");
    const terminal = buttons.findIndex((t) => t === "Terminal");
    const you = buttons.findIndex((t) => t.includes("Avery Quinn") && t.includes("avery@github"));
    expect(terminal).toBeGreaterThanOrEqual(0);
    expect(you).toBe(terminal + 1);
  });

  // AFK-9905: collapsed at desk, the box narrows to nothing but holds every
  // control, so it is inert and Tab meets only the header's Show the sidebar.
  it("leaves no control Tab reaches in the sidebar while it is collapsed", async () => {
    scope = AFK;
    rail(false);
    const sidebar = document.querySelector('[data-slot="sidebar-container"]')!;
    expect(sidebar.querySelectorAll("a[href]").length).toBeGreaterThan(0);
    expect(tabbable(sidebar)).toEqual([]);
    expect(tabbable(document.body)).toEqual([screen.getByRole("button", { name: "Show the sidebar" })]);
    await expectAccessible(document.body, "NavRail collapsed");
  });

  it("walks the sidebar with Tab while it is open", () => {
    scope = AFK;
    rail();
    const sidebar = document.querySelector('[data-slot="sidebar-container"]')!;
    expect(sidebar.hasAttribute("inert")).toBe(false);
    expect(tabbable(sidebar).length).toBeGreaterThan(20);
  });

  it("hands focus to Show the sidebar when Ctrl+B collapses it with focus on a page link", () => {
    scope = AFK;
    rail();
    const link = screen.getByRole("link", { name: "Settings" });
    link.focus();
    expect(document.activeElement).toBe(link);
    fireEvent.keyDown(window, { key: "b", ctrlKey: true });
    const trigger = screen.getByRole("button", { name: "Show the sidebar" });
    expect(document.activeElement).toBe(trigger);
    expect(document.querySelector('[data-slot="sidebar-container"]')!.hasAttribute("inert")).toBe(true);
  });

  it("hands focus to the page's first control where the header's trigger is out of reach", () => {
    scope = AFK;
    render(
      <YouProvider you={{ id: "p-1", name: "Avery Quinn", signIn: "avery@github", signOut: null }}>
        <SidebarProvider>
          <NavRail />
          <main>
            <div inert>
              <SidebarTrigger />
            </div>
            <a href="/inbox">Back to Inbox</a>
          </main>
        </SidebarProvider>
      </YouProvider>,
    );
    screen.getByRole("link", { name: "Settings" }).focus();
    fireEvent.keyDown(window, { key: "b", ctrlKey: true });
    expect(document.activeElement).toBe(screen.getByRole("link", { name: "Back to Inbox" }));
  });

  it("closes the user menu as the sidebar shuts", async () => {
    scope = AFK;
    rail();
    fireEvent.click(screen.getByRole("button", { name: /Avery Quinn/ }));
    expect(await screen.findByRole("dialog")).toBeTruthy();
    fireEvent.keyDown(window, { key: "b", ctrlKey: true });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Show the sidebar" }));
  });

  it("reads as accessible to axe at a product (Q8)", async () => {
    scope = AFK;
    rail();
    await expectAccessible(document.body, "NavRail");
  });

  it("reads as accessible to axe with the user menu open (Q8)", async () => {
    scope = AFK;
    rail();
    fireEvent.click(screen.getByRole("button", { name: /Avery Quinn/ }));
    expect(await screen.findByRole("dialog")).toBeTruthy();
    await expectAccessible(document.body, "NavRail user menu open");
  });
});
