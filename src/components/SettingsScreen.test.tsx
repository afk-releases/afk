// @vitest-environment jsdom
//
// AFK-2052, Q8. Settings at a product reads as accessible to axe: its level
// tabs (All clients' wearing the version dot), the section list read off its
// cards, and the cards; and read-only, as a Member sees it.

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Scope } from "@/lib/scope";
import type { Sight } from "@/lib/sight";
import Card from "./SettingsCard";
import { SightProvider } from "./SightProvider";
import { expectAccessible } from "./test-a11y";

vi.mock("@/lib/client-data", () => ({
  useDelayed: () => true,
  useDetail: () => ({ data: { id: "fixture-product" }, missing: false, refresh: () => {} }),
  mutate: async () => ({ ok: true, status: 200, data: {} }),
}));
vi.mock("next/navigation", () => ({ usePathname: () => "/p/fixture/settings", useRouter: () => ({ push: () => {} }) }));
// A version waiting to install, so All clients' tab wears its dot.
vi.mock("./StatusProvider", () => ({
  useAppStatus: () => ({ release: { running: "abc1234", main: "def5678", checkedAt: null, checkError: null, phase: "available", commits: [], install: null } }),
  useStatusRefresh: () => () => {},
}));
vi.mock("./you-context", () => ({ useYou: () => null }));
// The header carries the bell, the terminal button and the gauge, each
// wanting the app's providers, and none under test here.
vi.mock("./PageHeader", () => ({
  default: ({ title, meta }: { title: string; meta?: React.ReactNode }) => (
    <header>
      <h1>{title}</h1>
      {meta}
    </header>
  ),
}));
// Each level's cards are held to axe in their own render tests; the screen
// is what is under test here, so a level draws two plain sections.
vi.mock("./ProductSettings", () => ({
  default: () => (
    <>
      <Card id="fixture-one" label="Fixture one">
        <label>
          A fixture setting <input type="checkbox" />
        </label>
      </Card>
      <Card id="fixture-two" section="Fixture two" label="Fixture two · 3">
        <p>A fixture row.</p>
      </Card>
    </>
  ),
}));
vi.mock("./ClientSettings", () => ({ default: () => null }));
vi.mock("./AllClientsSettings", () => ({ default: () => null }));

const { default: SettingsScreen } = await import("./SettingsScreen");

afterEach(cleanup);

const scope: Scope = { kind: "product", id: "fixture-product", slug: "fixture", name: "Fixture product", clientId: "fixture-client", clientName: "Fixture client" };

describe("Settings", () => {
  it("reads as accessible to axe: names, roles and labels (Q8)", async () => {
    render(
      <main>
        <SettingsScreen scope={scope} level="product" />
      </main>,
    );
    await screen.findByRole("link", { name: "Fixture two" });
    await expectAccessible(document.body, "SettingsScreen");
  });

  it("reads as accessible to axe read-only, as a Member sees it (Q8)", async () => {
    const member: Sight = { all: null, clients: {}, products: { "fixture-product": "member" } };
    render(
      <SightProvider sight={member}>
        <main>
          <SettingsScreen scope={scope} level="product" />
        </main>
      </SightProvider>,
    );
    await screen.findByText(/You can read these settings/);
    await expectAccessible(document.body, "SettingsScreen");
  });

  it("names the version dot on All clients' tab for its phase (AFK-2074)", async () => {
    render(<SettingsScreen scope={scope} level="product" />);
    const all = await screen.findByRole("link", { name: /All clients/ });
    expect(all.querySelector('[role="img"]')?.getAttribute("aria-label")).toBe("Newer build");
  });
});
