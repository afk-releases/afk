// @vitest-environment jsdom
//
// The sidebar's switcher (AFK-829), open on All, a client and its products
// with their counts and a ready kick-off, reads as accessible to axe (Q8).

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { StatusFailureContext } from "./useStatusFailure";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { AppStatus } from "@/lib/domain/chrome-status";
import { ALL, type Scope } from "@/lib/scope";
import Switcher, { PhoneSwitcher } from "./Switcher";
import { SightProvider } from "./SightProvider";
import { expectAccessible } from "./test-a11y";
import { SidebarProvider } from "@/components/ui/sidebar";

const PRODUCT: Scope = { kind: "product", id: "p1", slug: "fixture-app", name: "Fixture app", clientId: "c1", clientName: "Acme" };

const ANSWERED = {
  nav: {
    clients: [
      {
        id: "c1",
        name: "Acme",
        slug: "acme",
        products: [
          { id: "p1", name: "Fixture app", slug: "fixture-app", demo: null, rolesOn: [] },
          { id: "p2", name: "Fixture site", slug: "fixture-site", demo: { state: "ready" }, rolesOn: [] },
          { id: "p3", name: "Team API", slug: "team-api", demo: null, rolesOn: [], managed: false },
        ],
      },
    ],
  },
  inbox: { products: ["p1", "p2", "p2", null] },
} as unknown as AppStatus;

let status: AppStatus | null = ANSWERED;
let scope: Scope = PRODUCT;

vi.mock("next/navigation", () => ({ usePathname: () => "/p/fixture-app/activity", useRouter: () => ({ push: vi.fn() }) }));
vi.mock("./ScopeProvider", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./ScopeProvider")>()),
  useScope: () => ({ scope, choose: vi.fn() }),
}));
vi.mock("./StatusProvider", () => ({ useAppStatus: () => status, useStatusRefresh: () => () => {} }));

afterEach(() => {
  cleanup();
  scope = PRODUCT;
  status = ANSWERED;
});

describe("the switcher", () => {
  it("reads as accessible to axe, open on its scopes (Q8)", async () => {
    render(<Switcher page="activity" />);
    fireEvent.click(screen.getByRole("button", { name: "Acme Fixture app" }));
    const open = await screen.findByRole("dialog", { name: "Switch client or product" });
    expect(open.textContent).toContain("All clients");
    expect(screen.getByRole("link", { name: /Fixture app/ }).getAttribute("aria-current")).toBe("true");
    expect(screen.getByRole("link", { name: /Fixture site/ }).textContent).toContain("Kick-off");
    expect(screen.getByRole("button", { name: "New client…" })).toBeTruthy();
    // A product another team runs says so under its name (AFK-2647), and opens at its Overview from a page it doesn't list.
    const team = screen.getByRole("link", { name: /Team API/ });
    expect(team.textContent).toContain("Unmanaged");
    expect(team.getAttribute("href")).toBe("/p/team-api");
    expect(screen.getByRole("link", { name: /Fixture app/ }).textContent).not.toContain("Unmanaged");
    await expectAccessible(document.body, "Switcher open");
  });

  // AFK-14294 (UX manager AFK-14301): a client is a row anyone can pick who reaches a page of it.
  it("lets someone whose roles are only at a client's products pick the client, and no client where they hold nothing", async () => {
    render(
      <SightProvider sight={{ all: null, clients: {}, products: { p1: "member" } }}>
        <Switcher page="teams" />
      </SightProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Acme Fixture app" }));
    const open = await screen.findByRole("dialog", { name: "Switch client or product" });
    expect(within(open).getByRole("link", { name: /^Acme/ }).getAttribute("href")).toBe("/c/acme/teams");
    expect(within(open).queryByText("All clients")).toBeNull();
    expect(within(open).queryByRole("button", { name: "New client…" })).toBeNull();
    cleanup();
    // On main a client is a row only for a role at it; a sight reaching none of its products leaves its name a heading.
    render(
      <SightProvider sight={{ all: null, clients: {}, products: { other: "member" } }}>
        <Switcher page="teams" />
      </SightProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Acme Fixture app" }));
    const shut = await screen.findByRole("dialog", { name: "Switch client or product" });
    expect(within(shut).queryByRole("link", { name: /^Acme/ })).toBeNull();
    expect(within(shut).getByText("Acme")).toBeTruthy();
  });

  // AFK-9905: the sidebar shuts inert, so the popup it opened shuts with it.
  it("closes as the sidebar shuts", async () => {
    vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
    onTestFinished(() => {
      vi.unstubAllGlobals();
    });
    render(
      <SidebarProvider>
        <Switcher page="activity" />
      </SidebarProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Acme Fixture app" }));
    expect(await screen.findByRole("dialog", { name: "Switch client or product" })).toBeTruthy();
    fireEvent.keyDown(window, { key: "b", ctrlKey: true });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Switch client or product" })).toBeNull());
  });

  // AFK-2088: named by the scope it shows, owner then name, so saying what is
  // on it presses it (WCAG 2.5.3); what it opens is named for what it does.
  it("is named by the scope it shows, at All and at a product, on the desk and the phone", () => {
    scope = ALL;
    const all = render(<><Switcher page="activity" /><PhoneSwitcher /></>);
    expect(screen.getAllByRole("button", { name: "Everything All clients" })).toHaveLength(2);
    all.unmount();
    scope = PRODUCT;
    render(<><Switcher page="activity" /><PhoneSwitcher /></>);
    expect(screen.getAllByRole("button", { name: "Acme Fixture app" })).toHaveLength(2);
    expect(screen.queryByRole("button", { name: "Switch client or product" })).toBeNull();
  });

  it("says the status couldn't be read in place of the list where its first read failed (AFK-8508)", async () => {
    status = null;
    render(
      <StatusFailureContext.Provider value="afk answered 504: upstream request timeout. It may still go through.">
        <Switcher page="activity" />
      </StatusFailureContext.Provider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Acme Fixture app" }));
    const open = await screen.findByRole("dialog", { name: "Switch client or product" });
    fireEvent.change(screen.getByRole("searchbox", { name: "Find a client or product" }), { target: { value: "zzz" } });
    const line = within(open).getByRole("status");
    expect(line.textContent).toBe("afk's status couldn't be read. afk answered 504: upstream request timeout. It may still go through.");
    expect(line.className).toContain("text-muted-foreground");
    expect(open.textContent).not.toContain("Nothing matches.");
  });

  // AFK-4708: until the status answers, the list isn't known, so nothing typed is said not to match it.
  it("says Nothing matches. only once its list is known, and Loading… before", async () => {
    status = null;
    const held = render(<Switcher page="activity" />);
    fireEvent.click(screen.getByRole("button", { name: "Acme Fixture app" }));
    const open = await screen.findByRole("dialog", { name: "Switch client or product" });
    fireEvent.change(screen.getByRole("searchbox", { name: "Find a client or product" }), { target: { value: "zzz" } });
    expect(await screen.findByText("Loading…")).toBeTruthy();
    expect(open.textContent).not.toContain("Nothing matches.");
    held.unmount();
    status = ANSWERED;
    render(<Switcher page="activity" />);
    fireEvent.click(screen.getByRole("button", { name: "Acme Fixture app" }));
    await screen.findByRole("dialog", { name: "Switch client or product" });
    fireEvent.change(screen.getByRole("searchbox", { name: "Find a client or product" }), { target: { value: "zzz" } });
    expect(screen.getByText("Nothing matches.")).toBeTruthy();
    expect(screen.queryByText("Loading…")).toBeNull();
  });
});
