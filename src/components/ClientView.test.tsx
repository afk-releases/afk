// @vitest-environment jsdom
//
// AFK-2052, Q8. A client's Overview, with its three bands drawn and a row
// for each of its products below them — one archived — and the New product
// control offered to an Admin, reads as accessible to axe.

import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { OverviewProductRow, OverviewRead } from "@/lib/domain/delivery-chains";
import type { ClientDetail } from "@/lib/domain/route-contracts";
import type { Scope } from "@/lib/scope";
import { expectAccessible } from "./test-a11y";

const NOW = Date.now();

const rows: OverviewProductRow[] = [
  {
    id: "p1",
    name: "Fixture shop",
    slug: "fixture-shop",
    archived: false,
    needsYou: 2,
    working: 1,
    ready: 3,
    weekUsd: 98.25,
    weekSince: new Date(2026, 9, 30, 12).toISOString(),
  },
  { id: "p2", name: "Fixture tools", slug: "fixture-tools", archived: true, needsYou: 0, working: 0, ready: 0, weekUsd: null, weekSince: null },
  // Products another team runs (AFK-2661): one with a silence past the follow-up, one with none.
  { id: "p3", name: "Fixture API", slug: "fixture-api", archived: false, managed: false, asked: { open: 4, noReply: 1 }, needsYou: 0, working: 0, ready: 0, weekUsd: null, weekSince: null },
  { id: "p4", name: "Fixture points", slug: "fixture-points", archived: false, managed: false, asked: { open: 1, noReply: 0 }, needsYou: 0, working: 0, ready: 0, weekUsd: null, weekSince: null },
];

const read: OverviewRead = {
  scope: { kind: "client", id: "c1", name: "Fixture client" },
  now: {
    needsYou: {
      count: 2,
      kinds: [
        { kind: "question", count: 1 },
        { kind: "stuck", count: 1 },
      ],
      oldestAt: new Date(NOW - 3 * 3600_000).toISOString(),
      explorations: 0,
    },
    working: { sessions: 1, live: 1, cap: null, since: new Date(NOW - 41 * 60_000).toISOString() },
    ready: { count: 3, held: [], next: null, runOut: null },
    landedToday: { since: new Date(NOW).toISOString(), landings: 0, deliveries: 0, last: null },
  },
  week: {
    computedAt: new Date(NOW).toISOString(),
    mondays: ["a", "b", "c", "d", "e", "f"],
    handsOff: [0, 0, 0, 0, 10, 10].map((ended) => ({ ended, handsOff: 8 })),
    leadTime: [null, null, null, null, 3600_000 * 10, 3600_000 * 33].map((ms) => ({ ms, count: 4 })),
    startToClose: [null, null, null, null, 60_000 * 54, 60_000 * 64].map((ms) => ({ ms, count: 4 })),
    costPerDone: [null, null, null, null, 7.5, 7.1].map((usd) => ({ usd, count: 4 })),
    spend: null,
  },
  worthALook: [],
  below: { kind: "products", products: rows },
};

// The page reads only the client's name, slug, docs and products' icons and statuses.
const detail = {
  client: {
    id: "c1",
    name: "Fixture client",
    slug: "fixture-client",
    docs: [{ id: "d1" }],
    products: [
      { id: "p1", status: "active", icon: "" },
      { id: "p2", status: "archived", icon: "" },
      { id: "p3", status: "active", icon: "" },
      { id: "p4", status: "active", icon: "" },
    ],
  },
} as unknown as ClientDetail;

vi.mock("@/lib/client-data", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/client-data")>()),
  useDetail: (endpoint: string) => ({
    data: endpoint === "/api/clients/c1" ? detail : endpoint.startsWith("/api/overview") ? read : null,
    missing: false,
    refresh: () => {},
  }),
}));
vi.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(),
  useRouter: () => ({ back: vi.fn(), push: vi.fn(), replace: vi.fn() }),
  usePathname: () => "/c/fixture-client",
}));
// The header carries the sidebar toggle, the gauge and the terminal button,
// each wanting the app's providers; it draws what it is given.
vi.mock("./PageHeader", () => ({
  default: ({ title, meta, controls }: { title: string; meta?: React.ReactNode; controls?: React.ReactNode }) => (
    <header>
      <h1>{title}</h1>
      {meta}
      {controls}
    </header>
  ),
}));

const { default: ClientView } = await import("./ClientView");

afterEach(cleanup);

const scope: Extract<Scope, { kind: "client" }> = { kind: "client", id: "c1", slug: "fixture-client", name: "Fixture client" };

describe("a client's Overview", () => {
  it("reads as accessible to axe: names, roles and labels (Q8)", async () => {
    render(<ClientView scope={scope} />);
    expect(screen.getByRole("link", { name: /Fixture shop/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: "New product…" })).toBeTruthy();
    await expectAccessible(document.body, "ClientView");
  });

  it("heads the spend column Spent, each cell saying the date its account's window started (AFK-3212)", () => {
    render(<ClientView scope={scope} />);
    const products = screen.getByRole("region", { name: "Products" });
    expect(within(products).queryByText("This week")).toBeNull();
    expect(within(products).getByText("Spent")).toBeTruthy();
    expect(screen.getByRole("link", { name: /Fixture shop/ }).textContent).toContain("$98.25since 30 Oct");
  });

  it("reads a product another team runs as Unmanaged, with what afk asked of it and the silences in peach (AFK-2661)", () => {
    render(<ClientView scope={scope} />);
    const api = screen.getByRole("link", { name: /Fixture API/ });
    expect(api.textContent).toBe("FFixture APIUnmanaged · 4 asked of them · 1 with no reply");
    expect(within(api).getByText("1 with no reply").className).toContain("text-warning");
    expect(screen.getByRole("link", { name: /Fixture points/ }).textContent).toContain("Unmanaged · 1 asked of them · nothing waiting");
  });
});
