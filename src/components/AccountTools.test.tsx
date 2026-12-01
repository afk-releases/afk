// @vitest-environment jsdom
//
// AFK-7507. How an account's sessions reach afk's tools: Tools… on the
// account's ⋯ menu for an Admin at All clients alone, opening a dialog of its
// own with As tools or As a shell command, and a muted line on the row,
// which every reader of the card sees, while the setting is on.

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
  isDefault: true,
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
  ...over,
});

const accounts = [account({}), account({ id: "acc-2", name: "Fixture paid", provider: "anthropic", toolsByCommand: true })];
const writes: { url: string; body: unknown }[] = [];
vi.mock("@/lib/client-data", () => ({
  useDetail: (url: string) => ({ data: url === "/api/accounts" ? { accounts } : { hub: false }, refresh: () => {}, setData: () => {} }),
  mutate: async (url: string, opts: { body?: unknown }) => {
    writes.push({ url, body: opts.body });
    return { ok: true, status: 200, data: { accounts } };
  },
  // The account dialog reads a stored account's check back on the live channel's cadence (AFK-4711).
  usePollCadence: () => 60_000,
  // Its one-shot reads, such as a keyless account's issuer, have not answered (AFK-8509).
  useReadOnce: () => ({ data: null, missing: false, failure: null }),
  // A paid account's budgets read Loading… while the status is held (AFK-8508).
  useDelayed: () => false,
}));
vi.mock("./StatusProvider", () => ({ useAppStatus: () => null }));

const { AccountsCard } = await import("./AllClientsSettings");

afterEach(() => {
  cleanup();
  writes.length = 0;
});

const adminAll: Sight = { all: "admin", clients: {}, products: {} };
const member: Sight = { all: "member", clients: {}, products: {} };

const LINE = "Sessions reach afk's tools as a shell command";

async function openMenu(name: string) {
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: `More for ${name}` }));
  });
}

describe("an account's Tools… (AFK-7507)", () => {
  it("offers an Admin at All clients Tools…, whose dialog saves As a shell command, accessibly", async () => {
    render(
      <SightProvider sight={adminAll}>
        <AccountsCard />
      </SightProvider>,
    );
    await openMenu("Fixture subscription");
    await act(async () => {
      fireEvent.click(await screen.findByRole("menuitem", { name: "Tools…" }));
    });
    expect(screen.getByRole("heading", { name: "How sessions on Fixture subscription reach afk's tools" })).toBeTruthy();
    expect(screen.getByRole("radio", { name: "As tools" }).getAttribute("aria-checked")).toBe("true");
    expect(screen.getByText("Sessions that start after you save use this. Sessions already running keep what they started with, when revived too.")).toBeTruthy();
    const save = screen.getByRole("button", { name: "Save" }) as HTMLButtonElement;
    expect(save.disabled, "nothing changed yet").toBe(true);
    await expectAccessible(document.body, "Tools dialog");
    await act(async () => {
      fireEvent.click(screen.getByRole("radio", { name: "As a shell command" }));
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Save" }));
    });
    expect(writes).toEqual([{ url: "/api/accounts/acc-1", body: { toolsByCommand: true } }]);
  });

  it("shows every reader the muted line on an account set to the command, and nothing at the default", () => {
    render(
      <SightProvider sight={member}>
        <AccountsCard />
      </SightProvider>,
    );
    expect(screen.getAllByText(LINE)).toHaveLength(1);
  });

  it("offers anyone else no Tools…", async () => {
    render(
      <SightProvider sight={member}>
        <AccountsCard />
      </SightProvider>,
    );
    await openMenu("Fixture subscription");
    expect(await screen.findByRole("menuitem", { name: "Rename" })).toBeTruthy();
    expect(screen.queryByRole("menuitem", { name: "Tools…" })).toBeNull();
  });
});
