// @vitest-environment jsdom
//
// The phone's navigation (AFK-836): five tabs at the switcher's scope, and a
// More sheet holding the rest of the desk sidebar under its hide rules.

import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Scope } from "@/lib/scope";
import TabBar from "./TabBar";
import { SightProvider } from "./SightProvider";
import { StatusFailureContext } from "./useStatusFailure";
import { YouProvider } from "./you-context";
import { stubViewport } from "./test-viewport";
import { expectAccessible } from "./test-a11y";

// More measures the bar it sits on.
beforeEach(() => stubViewport());
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  status = READ;
});

let pathname = "/activity";
vi.mock("next/navigation", () => ({ usePathname: () => pathname }));

let scope: Scope = { kind: "all" };
vi.mock("./ScopeProvider", () => ({ useScope: () => ({ scope }) }));

const READ = {
    nav: {
      clients: [
        {
          id: "c1",
          name: "Personal",
          slug: "personal",
          products: [{ id: "p1", name: "afk", slug: "afk", demo: { state: "ready" }, rolesOn: ["tech_lead"] }],
        },
      ],
    },
};
// Held at null, the status hasn't answered (AFK-8508).
let status: typeof READ | null = READ;
vi.mock("./StatusProvider", () => ({ useAppStatus: () => status }));

vi.mock("./InboxProvider", () => ({ useInboxCount: () => 3 }));

let release: string | null = null;
vi.mock("./ReleaseControl", () => ({
  useRelease: () => null,
  releaseDot: () => release,
  releaseDotName: () => (release ? "Newer build" : null),
}));

vi.mock("./SheetGrip", () => ({ SheetGrip: () => null }));

const AFK: Scope = { kind: "product", id: "p1", slug: "afk", name: "afk", clientId: "c1", clientName: "Personal" };

function openMore() {
  fireEvent.click(screen.getByRole("button", { name: /More/ }));
  return screen.getByRole("dialog");
}

describe("TabBar", () => {
  it("holds Inbox, Plan, Activity, Explore and More, at the scope (AFK-3593)", () => {
    scope = AFK;
    pathname = "/p/afk/plan";
    render(<TabBar />);
    const bar = screen.getByRole("navigation", { name: "Main" });
    const links = within(bar).getAllByRole("link");
    expect(links.map((a) => [a.textContent, a.getAttribute("href")])).toEqual([
      ["3Inbox", "/p/afk/inbox"],
      ["Plan", "/p/afk/plan"],
      ["Activity", "/p/afk/activity"],
      ["Explore", "/p/afk/explorations"],
    ]);
    expect(within(bar).getByRole("button", { name: /More/ })).toBeTruthy();
    expect(within(bar).queryByText("Clients")).toBeNull();
    expect(within(bar).queryByText("Settings")).toBeNull();
    expect(screen.getByRole("link", { name: /Plan/ }).getAttribute("aria-current")).toBe("page");
  });

  // AFK-8508: until the status says which kind of product it is, only the tabs and pages every product has.
  it("holds no Plan or Activity, and More Loading… in its managers' place, until the status answers", async () => {
    scope = AFK;
    pathname = "/p/afk/inbox";
    status = null;
    render(<TabBar />);
    const bar = screen.getByRole("navigation", { name: "Main" });
    expect(within(bar).getAllByRole("link").map((a) => a.textContent)).toEqual(["3Inbox", "Explore"]);
    const sheet = openMore();
    expect(await within(sheet).findByText("Loading…")).toBeTruthy();
    expect(within(sheet).queryByText("Off")).toBeNull();
    expect(within(sheet).queryByRole("link", { name: /Tech lead/ })).toBeNull();
  });

  it("says the status couldn't be read in More's managers' place where its first read failed", () => {
    scope = AFK;
    pathname = "/p/afk/inbox";
    status = null;
    render(
      <StatusFailureContext.Provider value="afk didn't answer.">
        <TabBar />
      </StatusFailureContext.Provider>,
    );
    const line = within(openMore()).getByRole("status");
    expect(line.textContent).toBe("afk's status couldn't be read. afk didn't answer.");
    expect(line.className).toContain("text-muted-foreground");
  });

  it("puts no dot on any tab for a ready demo", () => {
    scope = { kind: "all" };
    pathname = "/activity";
    release = null;
    const { container } = render(<TabBar />);
    expect(container.querySelector(".bg-success")).toBeNull();
  });

  it("reaches every item at product scope, a manager that is off marked Off", () => {
    scope = AFK;
    pathname = "/p/afk/plan";
    render(<TabBar />);
    const sheet = openMore();
    const items = within(sheet).getAllByRole("link");
    expect(items.map((a) => a.getAttribute("href"))).toEqual([
      "/p/afk",
      "/p/afk/releases",
      "/p/afk/deployments",
      "/p/afk/journeys",
      "/p/afk/docs",
      "/p/afk/todos",
      "/p/afk/product-manager",
      "/p/afk/ux-manager",
      "/p/afk/tech-lead",
      "/p/afk/ops-manager",
      "/p/afk/security-lead",
      "/p/afk/delivery-lead",
      "/p/afk/architect",
      "/p/afk/spend",
      "/p/afk/metrics",
      "/p/afk/audit",
      "/p/afk/settings",
    ]);
    expect(within(sheet).getAllByText("Off")).toHaveLength(6);
  });

  it("hides what the scope hides: Docs at All, Todos and the managers below a product", () => {
    scope = { kind: "all" };
    pathname = "/activity";
    render(<TabBar />);
    expect(within(openMore()).getAllByRole("link").map((a) => a.textContent)).toEqual([
      "Overview",
      "Releases",
      "Deployments",
      "Spend",
      "Metrics",
      "Audit",
      "Settings",
    ]);
    cleanup();
    scope = { kind: "client", id: "c1", slug: "personal", name: "Personal" };
    pathname = "/c/personal/activity";
    render(<TabBar />);
    expect(within(openMore()).getAllByRole("link").map((a) => a.getAttribute("href"))).toEqual([
      "/c/personal",
      "/c/personal/releases",
      "/c/personal/deployments",
      "/c/personal/docs",
      "/c/personal/teams",
      "/c/personal/spend",
      "/c/personal/metrics",
      "/c/personal/audit",
      "/c/personal/settings",
    ]);
  });

  // AFK-14294 (UX manager AFK-14301): at a client reached only through its products.
  it("keeps Inbox, Plan and More, with Teams alone in More, for someone whose roles are only at the client's products", () => {
    scope = { kind: "client", id: "c1", slug: "personal", name: "Personal" };
    pathname = "/c/personal/inbox";
    render(
      <SightProvider sight={{ all: null, clients: {}, products: { p1: "member" } }}>
        <TabBar />
      </SightProvider>,
    );
    expect(screen.getAllByRole("link").map((a) => a.getAttribute("title"))).toEqual(["Inbox", "Plan"]);
    expect(within(openMore()).getAllByRole("link").map((a) => a.getAttribute("href"))).toEqual(["/c/personal/teams"]);
  });

  it("opens with you at the top, which turns the sheet into your own, with this phone's switch (AFK-978)", () => {
    scope = AFK;
    pathname = "/p/afk/plan";
    vi.stubGlobal("isSecureContext", false);
    render(
      <YouProvider you={{ id: "p-1", name: "Avery Quinn", signIn: "avery@github", signOut: null }}>
        <TabBar />
      </YouProvider>,
    );
    const sheet = openMore();
    const first = within(sheet).getAllByRole("button")[0];
    expect(first.textContent).toContain("Avery Quinn");
    expect(first.textContent).toContain("avery@github");
    fireEvent.click(first);
    const yours = screen.getByRole("dialog");
    expect(within(yours).getByRole("heading", { name: "Avery Quinn" })).toBeTruthy();
    expect(within(yours).getByText("Notifications on this phone")).toBeTruthy();
    expect(within(yours).queryByRole("link", { name: "Overview" })).toBeNull();
    expect(within(yours).queryByRole("link", { name: /Sign out/ })).toBeNull();
  });

  it("keeps the version dot on More's Settings row", () => {
    scope = AFK;
    pathname = "/p/afk/plan";
    release = "bg-primary";
    render(<TabBar />);
    const settings = within(openMore()).getByRole("link", { name: /Settings/ });
    expect(settings.querySelector(".bg-primary")).toBeTruthy();
    expect(within(settings).getByRole("img", { name: "Newer build" })).toBeTruthy();
    release = null;
  });

  it("names the dot on the More tab for the version's phase (AFK-2074)", () => {
    scope = AFK;
    pathname = "/p/afk/plan";
    release = "bg-primary";
    render(<TabBar />);
    const more = screen.getByRole("button", { name: /More/ });
    expect(within(more).getByRole("img", { name: "Newer build" })).toBeTruthy();
    release = null;
  });

  it("lights More over a page it holds", () => {
    scope = AFK;
    pathname = "/p/afk/tech-lead";
    render(<TabBar />);
    expect(screen.getByRole("button", { name: /More/ }).getAttribute("aria-current")).toBe("page");
  });

  it("reads as accessible to axe at a product (Q8)", async () => {
    scope = AFK;
    pathname = "/p/afk/plan";
    render(<TabBar />);
    await expectAccessible(document.body, "TabBar");
  });

  it("reads as accessible to axe with More open, you at its top (Q8)", async () => {
    scope = AFK;
    pathname = "/p/afk/plan";
    release = "bg-primary";
    render(
      <YouProvider you={{ id: "p-1", name: "Avery Quinn", signIn: "avery@github", signOut: null }}>
        <TabBar />
      </YouProvider>,
    );
    expect(openMore()).toBeTruthy();
    await expectAccessible(document.body, "TabBar More open");
    release = null;
  });

  it("reads as accessible to axe with your own sheet open (Q8)", async () => {
    scope = AFK;
    pathname = "/p/afk/plan";
    vi.stubGlobal("isSecureContext", false);
    render(
      <YouProvider you={{ id: "p-1", name: "Avery Quinn", signIn: "avery@github", signOut: "/sign-out" }}>
        <TabBar />
      </YouProvider>,
    );
    fireEvent.click(within(openMore()).getAllByRole("button")[0]);
    expect(within(screen.getByRole("dialog")).getByRole("heading", { name: "Avery Quinn" })).toBeTruthy();
    await expectAccessible(document.body, "TabBar you open");
  });

  // AFK-14304: a Guest and nothing more has Inbox and More, and More holds them and Sign out.
  it("gives a Guest Inbox and More, and More them and Sign out alone", () => {
    scope = { kind: "client", id: "c1", slug: "personal", name: "Personal" };
    pathname = "/c/personal/inbox";
    render(
      <YouProvider you={{ id: "p-2", name: "Maria Costa", signIn: "maria@acme.example", signOut: "/logout" }}>
        <SightProvider sight={{ all: null, clients: {}, products: {}, guest: ["c1"] }}>
          <TabBar />
        </SightProvider>
      </YouProvider>,
    );
    const bar = screen.getByRole("navigation", { name: "Main" });
    expect(within(bar).getAllByRole("link").map((a) => a.getAttribute("href"))).toEqual(["/c/personal/inbox"]);
    const more = openMore();
    expect(within(more).getByText("Maria Costa")).toBeTruthy();
    expect(within(more).getByRole("link", { name: /Sign out/ }).getAttribute("href")).toBe("/logout");
    expect(within(more).queryAllByRole("link").map((a) => a.textContent)).toEqual(["Sign out"]);
  });
});
