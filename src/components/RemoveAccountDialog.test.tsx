// @vitest-environment jsdom
//
// AFK-8556. Removing a model account: Remove… on the account's ⋯ menu for an
// Admin at All clients, on an account nothing uses, asking once in a dialog
// that says the credential goes and Spend and past sessions keep the name;
// in its place, on an account something uses, a line naming what uses it.

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AccountWithClients } from "@/lib/domain/clients";
import { NO_BUDGETS } from "@/lib/domain/clients";
import type { Sight } from "@/lib/sight";
import { SightProvider } from "./SightProvider";
import { expectAccessible } from "./test-a11y";

const account = (over: Partial<AccountWithClients>): AccountWithClients => ({
  id: "acc-1",
  name: "Fixture subscription",
  provider: "subscription",
  tokenPath: "",
  providerSettings: {},
  modelMap: {},
  isDefault: false,
  tokenRefusedAt: null,
  holder: null,
  budgets: NO_BUDGETS,
  providerStop: null,
  usageLimit: null,
  credentialUnreadable: null,
  toolsByCommand: false,
  createdAt: "2026-10-01T09:00:00.000Z",
  clients: [],
  products: [],
  inheriting: [],
  uses: {},
  ...over,
});

const listed = {
  accounts: [
    account({}),
    account({ id: "acc-2", name: "Fixture paid", provider: "anthropic", isDefault: true, uses: { pools: ["All clients"], todos: ["FIX-12"], sessions: 2 } }),
  ],
};
const writes: { url: string; method?: string; body: unknown }[] = [];
let answer: { ok: boolean; status: number; data: unknown; line?: string } = { ok: true, status: 200, data: { accounts: [listed.accounts[1]] } };
vi.mock("@/lib/client-data", () => ({
  useDetail: (url: string) => ({ data: url === "/api/accounts" ? listed : { hub: false }, refresh: () => {}, setData: () => {} }),
  mutate: async (url: string, opts: { method?: string; body?: unknown }) => {
    writes.push({ url, method: opts.method, body: opts.body });
    return answer;
  },
  failureWords: () => "afk couldn't be reached.",
  usePollCadence: () => 60_000,
  // A paid account's budgets read Loading… while the status is held (AFK-8508).
  useDelayed: () => false,
}));
vi.mock("./StatusProvider", () => ({ useAppStatus: () => null }));

const { AccountsCard } = await import("./AllClientsSettings");

afterEach(() => {
  cleanup();
  writes.length = 0;
  answer = { ok: true, status: 200, data: { accounts: [listed.accounts[1]] } };
});

const adminAll: Sight = { all: "admin", clients: {}, products: {} };
const member: Sight = { all: "member", clients: {}, products: {} };

async function openMenu(name: string) {
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: `More for ${name}` }));
  });
}

function card(sight: Sight) {
  render(
    <SightProvider sight={sight}>
      <AccountsCard />
    </SightProvider>,
  );
}

describe("removing a model account (AFK-8556)", () => {
  it("offers an Admin at All clients Remove… on an account nothing uses, asks once, accessibly, and sends the removal", async () => {
    card(adminAll);
    await openMenu("Fixture subscription");
    await act(async () => {
      fireEvent.click(await screen.findByRole("menuitem", { name: "Remove…" }));
    });
    expect(screen.getByRole("heading", { name: "Remove this model account?" })).toBeTruthy();
    expect(
      screen.getByText("Fixture subscription’s token leaves afk for good, and no work can run on it again. Spend and past sessions keep naming Fixture subscription."),
    ).toBeTruthy();
    await expectAccessible(document.body, "RemoveAccountDialog");
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Remove" }));
    });
    expect(writes).toEqual([{ url: "/api/accounts/acc-1", method: "PATCH", body: { remove: true } }]);
    expect(screen.queryByRole("heading", { name: "Remove this model account?" })).toBeNull();
  });

  it("shows the route's refusal in the dialog and keeps it open", async () => {
    answer = { ok: false, status: 409, data: {}, line: "Couldn't remove it: Fixture subscription can't be removed while it's used by Acme's pool." };
    card(adminAll);
    await openMenu("Fixture subscription");
    await act(async () => {
      fireEvent.click(await screen.findByRole("menuitem", { name: "Remove…" }));
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Remove" }));
    });
    expect(screen.getByRole("alert").textContent).toBe(answer.line);
    expect(screen.getByRole("heading", { name: "Remove this model account?" })).toBeTruthy();
  });

  // AFK-11246: a removal afk never got reads in the dialog, as role="alert", never the browser's alert().
  it("reads a removal afk never got in the dialog, never in the browser's alert()", async () => {
    const alert = vi.spyOn(window, "alert").mockImplementation(() => {});
    answer = { ok: false, status: 0, data: {}, line: "afk couldn't be reached." };
    card(adminAll);
    await openMenu("Fixture subscription");
    await act(async () => {
      fireEvent.click(await screen.findByRole("menuitem", { name: "Remove…" }));
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Remove" }));
    });
    const line = await screen.findByRole("alert");
    expect(line.textContent).toBe("afk couldn't be reached.");
    expect(screen.getByRole("dialog").contains(line)).toBe(true);
    expect(screen.getByRole("button", { name: "Remove" }).textContent).toBe("Remove");
    expect(alert).not.toHaveBeenCalled();
    alert.mockRestore();
  });

  it("names what uses an account in place of Remove", async () => {
    card(adminAll);
    await openMenu("Fixture paid");
    expect(await screen.findByText("Can't be removed while it's used by All clients' pool, the pin on FIX-12 and 2 sessions not yet ended.")).toBeTruthy();
    expect(screen.queryByRole("menuitem", { name: "Remove…" })).toBeNull();
  });

  it("offers anyone else neither", async () => {
    card(member);
    await openMenu("Fixture paid");
    expect(await screen.findByRole("menuitem", { name: "Rename" })).toBeTruthy();
    expect(screen.queryByRole("menuitem", { name: "Remove…" })).toBeNull();
    expect(screen.queryByText(/Can't be removed/)).toBeNull();
  });
});
