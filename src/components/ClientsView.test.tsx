// @vitest-environment jsdom
//
// AFK-2052, Q8. Overview at All clients, with its three bands drawn and a
// row for each client below them, the New client control offered to an
// Admin, reads as accessible to axe.

import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { OverviewClientRow, OverviewRead } from "@/lib/domain/delivery-chains";
import { expectAccessible } from "./test-a11y";

const NOW = Date.now();

const rows: OverviewClientRow[] = [
  { id: "c1", name: "Fixture client", slug: "fixture-client", products: 2, needsYou: 3, working: 1, ready: 4, weekUsd: 1234.56, weekSince: new Date(2026, 9, 30, 12).toISOString() },
  { id: "c2", name: "Example client", slug: "example-client", products: 1, needsYou: 0, working: 0, ready: 0, weekUsd: null, weekSince: null },
];

const read: OverviewRead = {
  scope: { kind: "all" },
  now: {
    needsYou: {
      count: 3,
      kinds: [{ kind: "question", count: 3 }],
      oldestAt: new Date(NOW - 3 * 3600_000).toISOString(),
      explorations: 1,
    },
    working: { sessions: 2, live: 1, cap: 4, since: new Date(NOW - 41 * 60_000).toISOString() },
    ready: { count: 4, held: [], next: null, runOut: null },
    landedToday: {
      since: new Date(NOW).toISOString(),
      landings: 2,
      deliveries: 1,
      last: { kind: "landing", ref: "FIX-12", productId: "p1", repo: "app", at: new Date(NOW - 12 * 60_000).toISOString() },
    },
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
  below: { kind: "clients", clients: rows },
};

// Every endpoint the page reads.
const fetched = new Set<string>();

vi.mock("@/lib/client-data", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/client-data")>()),
  useDetail: (endpoint: string) => {
    fetched.add(endpoint);
    return { data: endpoint.startsWith("/api/overview") ? read : null, missing: false, refresh: () => {} };
  },
}));
vi.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(),
  useRouter: () => ({ back: vi.fn(), push: vi.fn(), replace: vi.fn() }),
  usePathname: () => "/",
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

const { default: ClientsView } = await import("./ClientsView");

afterEach(cleanup);

describe("Overview at All clients", () => {
  it("reads as accessible to axe: names, roles and labels (Q8)", async () => {
    render(<ClientsView />);
    expect(screen.getByRole("link", { name: /Fixture client/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: "New client…" })).toBeTruthy();
    await expectAccessible(document.body, "ClientsView");
  });

  it("counts the clients and their live products in the header from Overview's own rows, reading no list of clients (AFK-3278)", () => {
    fetched.clear();
    render(<ClientsView />);
    expect(screen.getByText("2 clients · 3 products")).toBeTruthy();
    expect([...fetched].some((e) => e.startsWith("/api/clients"))).toBe(false);
    expect([...fetched].some((e) => e.startsWith("/api/overview"))).toBe(true);
  });

  it("heads the spend column Spent, each cell saying the date its account's window started beneath a four-figure sum (AFK-3212)", () => {
    render(<ClientsView />);
    const clients = screen.getByRole("region", { name: "Clients" });
    expect(within(clients).queryByText("This week")).toBeNull();
    expect(within(clients).getByText("Spent")).toBeTruthy();
    const cell = screen.getByText("since 30 Oct");
    expect(cell.className).toContain("block");
    expect(cell.parentElement?.textContent).toBe("$1,234.56since 30 Oct");
    expect(screen.getByRole("link", { name: /Example client/ }).textContent).not.toContain("since");
  });
});
