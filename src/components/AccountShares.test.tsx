// @vitest-environment jsdom
//
// AFK-7488. The account half of the Shares card lists every account, each
// with the clients a pool or a share ties to it. A client that holds only a
// share reads "Runs on only" and splits none of the money, and an Admin at
// All clients alone may share an account with another client, at weight 1.

import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Sight } from "@/lib/sight";
import { SightProvider } from "./SightProvider";
import { expectAccessible } from "./test-a11y";

const mutated: [string, any][] = [];
const details = new Map<string, { data: unknown; failure: string | null }>();
vi.mock("@/lib/client-data", () => ({
  useDetail: (url: string) => ({ data: null, failure: null, missing: false, ...details.get(url), refresh: () => {} }),
  mutate: async (url: string, opts: any) => {
    mutated.push([url, opts]);
    return { ok: true, status: 200, data: {} };
  },
}));
vi.mock("./StatusProvider", () => ({ useStatusRefresh: () => () => {} }));

const { AccountShares, SharesCard, unheldWords } = await import("./CellsCard");

afterEach(() => {
  cleanup();
  mutated.length = 0;
  details.clear();
});

const acme = { id: "c-acme", name: "Acme Ltd", slug: "acme" };
const globex = { id: "c-globex", name: "Globex Ltd", slug: "globex" };
const initech = { id: "c-initech", name: "Initech", slug: "initech" };
const view = {
  clients: [acme, globex, initech],
  accounts: [
    { id: "a-idle", name: "Idle seat", provider: "subscription" as const, clients: [], products: [] },
    { id: "a-placed", name: "Placed seat", provider: "kiro" as const, clients: [], products: ["Fixture Website"] },
    { id: "a-kiro", name: "Fixture Kiro", provider: "kiro" as const, clients: [{ ...acme, weight: 1, pool: false }], products: ["Fixture Website"] },
    {
      id: "a-split",
      name: "Split seat",
      provider: "subscription" as const,
      clients: [
        { ...acme, weight: 3, pool: true },
        { ...globex, weight: 1, pool: true },
        { ...initech, weight: 2, pool: false },
      ],
      products: [],
    },
  ],
};

const ADMIN_ALL: Sight = { all: "admin", clients: {}, products: {} };
const card = (sight: Sight, onChanged = () => {}) =>
  render(
    <SightProvider sight={sight}>
      {/* The card's read after a press never lands here, so what a press draws stands. */}
      <AccountShares view={view} onChanged={() => (onChanged(), new Promise<void>(() => {}))} />
    </SightProvider>,
  );
const group = (name: string) => screen.getByText(name, { exact: false }).closest("div.flex-col") as HTMLElement;

describe("the Shares card's account half (AFK-7488)", () => {
  it("lists an account with no holder, one with a share-only client, and one with two pool holders, as the body's table words them", async () => {
    card(ADMIN_ALL);
    expect(screen.getByText("Idle seat · Claude subscription")).toBeTruthy();
    expect(within(group("Idle seat")).getByText("No pool holds it, and it isn’t shared with any client.")).toBeTruthy();
    // A product pool's hold is said, so a seat a product pool holds never reads as held by nothing.
    expect(within(group("Placed seat")).getByText("Only Fixture Website’s pool holds it, and it isn’t shared with any client.")).toBeTruthy();
    expect(unheldWords(["A", "B"])).toBe("Only A’s and B’s pools hold it, and it isn’t shared with any client.");
    expect(screen.getByText("Fixture Kiro · Kiro")).toBeTruthy();
    expect(within(group("Fixture Kiro")).getByText("Runs on only")).toBeTruthy();
    // The share-only client's weight is left out of the pool holders' split: 3 and 1 make 75% and 25%.
    const split = group("Split seat");
    expect(within(split).getByText("75%")).toBeTruthy();
    expect(within(split).getByText("25%")).toBeTruthy();
    expect(within(split).getByText("Runs on only")).toBeTruthy();
    await expectAccessible(document.body, "AccountShares");
  });

  it("withdraws a share-only client's grant from 1 with −, writing weight 0", async () => {
    card(ADMIN_ALL);
    const withdraw = screen.getByRole("button", { name: "Withdraw Acme Ltd's share of Fixture Kiro" });
    await act(async () => fireEvent.click(withdraw));
    expect(mutated).toEqual([["/api/accounts/shares", expect.objectContaining({ method: "PUT", body: { accountId: "a-kiro", clientId: "c-acme", weight: 0 } })]]);
    expect(within(group("Fixture Kiro")).getByText("Not shared")).toBeTruthy();
    // A pool holder's − still lowers its weight.
    expect(within(group("Split seat")).getByRole("button", { name: "Lower Acme Ltd's weight" })).toBeTruthy();
  });

  it("shares an account with a client not yet listed at weight 1", async () => {
    card(ADMIN_ALL);
    const kiro = group("Fixture Kiro");
    await act(async () => fireEvent.click(within(kiro).getByRole("button", { name: "Share with a client" })));
    expect(screen.getByText(/A Kiro seat runs only its holder’s work/)).toBeTruthy();
    const items = await screen.findAllByRole("menuitem");
    expect(items.map((i) => i.textContent)).toEqual(["Globex Ltd", "Initech"]);
    await act(async () => fireEvent.click(items[0]));
    expect(mutated).toEqual([["/api/accounts/shares", expect.objectContaining({ method: "PUT", body: { accountId: "a-kiro", clientId: "c-globex", weight: 1 } })]]);
  });

  // AFK-11892: Sharing… stands after afk answers the share, until the shares are read back.
  it("keeps Sharing… on Share with a client until the shares' read after it lands", async () => {
    let land = () => {};
    const onChanged = vi.fn(() => new Promise<void>((resolve) => (land = resolve)));
    render(
      <SightProvider sight={ADMIN_ALL}>
        <AccountShares view={view} onChanged={onChanged} />
      </SightProvider>,
    );
    await act(async () => fireEvent.click(within(group("Fixture Kiro")).getByRole("button", { name: "Share with a client" })));
    const [globexItem] = await screen.findAllByRole("menuitem");
    await act(async () => fireEvent.click(globexItem));
    expect(mutated).toEqual([["/api/accounts/shares", expect.objectContaining({ method: "PUT", body: { accountId: "a-kiro", clientId: "c-globex", weight: 1 } })]]);
    expect(onChanged).toHaveBeenCalledTimes(1);
    const press = within(group("Fixture Kiro")).getByRole("button", { name: "Sharing…" });
    expect(press.getAttribute("aria-disabled") === "true" || (press as HTMLButtonElement).disabled).toBe(true);
    expect(within(group("Fixture Kiro")).queryByRole("button", { name: "Share with a client" })).toBeNull();
    await act(async () => land());
    expect(within(group("Fixture Kiro")).queryByText("Sharing…")).toBeNull();
    expect(within(group("Fixture Kiro")).getByRole("button", { name: "Share with a client" })).toBeTruthy();
  });

  it("offers no Share with a client where every client is listed", () => {
    card(ADMIN_ALL);
    expect(within(group("Split seat")).queryByRole("button", { name: "Share with a client" })).toBeNull();
  });

  it("offers Share with a client to nobody but an Admin at All clients", () => {
    for (const sight of [
      { all: "viewer", clients: {}, products: {} },
      { all: "member", clients: {}, products: {} },
      { all: null, clients: { "c-acme": "admin" }, products: {} },
    ] as Sight[]) {
      card(sight);
      expect(screen.queryByRole("button", { name: "Share with a client" })).toBeNull();
      // Each weight is drawn with its value, and neither a Withdraw nor a Lower or Raise can be pressed.
      const kiro = within(group("Fixture Kiro")).getByRole("group", { name: "Weight for Acme Ltd" });
      expect(within(kiro).getByText("1")).toBeTruthy();
      for (const press of within(kiro).getAllByRole("button")) expect((press as HTMLButtonElement).disabled).toBe(true);
      for (const press of within(group("Split seat")).getAllByRole("button")) expect((press as HTMLButtonElement).disabled).toBe(true);
      cleanup();
    }
  });
});

describe("the Shares card", () => {
  it("shows the account half, with no Loading…, where the cells route refuses the sight", () => {
    details.set("/api/cells", { data: null, failure: "You don't have access to this." });
    details.set("/api/accounts/shares", { data: view, failure: null });
    render(
      <SightProvider sight={ADMIN_ALL}>
        <SharesCard />
      </SightProvider>,
    );
    expect(screen.queryByText("Loading…")).toBeNull();
    expect(screen.getByText("Idle seat · Claude subscription")).toBeTruthy();
  });

  it("draws nothing once both halves have read empty", () => {
    details.set("/api/cells", { data: { cells: [] }, failure: null });
    details.set("/api/accounts/shares", { data: { clients: [], accounts: [] }, failure: null });
    const { container } = render(
      <SightProvider sight={ADMIN_ALL}>
        <SharesCard />
      </SightProvider>,
    );
    expect(container.textContent).toBe("");
  });
});
