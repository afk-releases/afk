// @vitest-environment jsdom
//
// AFK-5740. All clients' Cells, Shares, Macs, Apps and integrations and Connections cards
// read routes only an Admin at All clients may read. For anyone else each
// card makes no such read and says, in one line, who sees it: never
// Loading… for good, nor the refusal's words, nor a lead written for a Mac.

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Sight } from "@/lib/sight";
import { SightProvider } from "./SightProvider";
import { expectAccessible } from "./test-a11y";

const read: string[] = [];
vi.mock("@/lib/client-data", async (actual) => ({
  ...(await actual<typeof import("@/lib/client-data")>()),
  useDetail: (url: string) => {
    read.push(url);
    return url === "/api/accounts/shares"
      ? { data: { clients: [], accounts: [] }, failure: null, missing: false, refresh: () => {}, setData: () => {} }
      : { data: null, failure: null, missing: false, refresh: () => {}, setData: () => {} };
  },
  mutate: async () => ({ ok: true, status: 200, data: {} }),
}));
vi.mock("./StatusProvider", () => ({ useStatusRefresh: () => () => {} }));

const [{ default: CellsCard, SharesCard }, { default: MacsCard }, { default: AppsAndIntegrationsCard }, { default: AllConnectionsCard }] = await Promise.all([
  import("./CellsCard"),
  import("./MacsCard"),
  import("./AppsAndIntegrationsCard"),
  import("./AllConnectionsCard"),
]);

afterEach(() => {
  cleanup();
  read.length = 0;
});

const MEMBER_ALL: Sight = { all: "member", clients: {}, products: {} };
const MEMBER_OF_A_PRODUCT: Sight = { all: null, clients: {}, products: { p1: "member" } };
const ADMIN_ONLY = ["/api/cells", "/api/macs", "/api/git-of-record", "/api/vercel/integration", "/api/connections"];

describe("All clients' Admin-only cards, for anyone but an Admin there", () => {
  it.each([
    ["Cells", CellsCard, "Only an Admin at All clients sees the cells."],
    ["Shares", SharesCard, "Only an Admin at All clients sees each cell’s shares."],
    ["Macs", MacsCard, "Only an Admin at All clients sees the Macs."],
    // AFK-9812, `all-reader.html`: the Git of record card's Apps moved here.
    ["Apps and integrations", AppsAndIntegrationsCard, "Only an Admin at All clients sees afk’s Apps and integrations."],
    // AFK-9810, `all-reader.html`.
    ["Connections", AllConnectionsCard, "Only an Admin at All clients sees every client’s connections."],
  ])("the %s card says who sees it and reads nothing it may not", async (label, Card, line) => {
    for (const sight of [MEMBER_ALL, MEMBER_OF_A_PRODUCT]) {
      render(
        <SightProvider sight={sight}>
          <Card />
        </SightProvider>,
      );
      expect(screen.getByRole("heading", { name: label })).toBeTruthy();
      expect(screen.getByText(line)).toBeTruthy();
      expect(screen.queryByText("Loading…")).toBeNull();
      expect(document.body.textContent).not.toContain("Mac there is one cell");
      expect(read.filter((url) => ADMIN_ONLY.some((a) => url.startsWith(a)))).toEqual([]);
      await expectAccessible(document.body, `${label} card for a Member`);
      cleanup();
      read.length = 0;
    }
  });

  it("still reads each card's value for an Admin at All clients", () => {
    render(
      <SightProvider sight={{ all: "admin", clients: {}, products: {} }}>
        <CellsCard />
        <SharesCard />
        <MacsCard />
        <AppsAndIntegrationsCard />
        <AllConnectionsCard />
      </SightProvider>,
    );
    for (const url of ADMIN_ONLY) expect(read).toContain(url);
    expect(screen.queryByText(/Only an Admin at All clients sees/)).toBeNull();
  });
});
