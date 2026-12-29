// @vitest-environment jsdom
//
// AFK-2757. Each account in All clients' list says which levels' own pools
// hold it, in place of Picked by and the default badge: All clients, each
// client and each product, each a link to that level's pool.

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AccountLimitStatus } from "@/lib/domain/chrome-status";
import type { AccountWithClients } from "@/lib/domain/clients";
import { NO_BUDGETS } from "@/lib/domain/clients";
import { expectAccessible } from "./test-a11y";

vi.mock("@/lib/client-data", () => ({ useDetail: () => ({ data: null, refresh: () => {}, setData: () => {} }), mutate: vi.fn() }));
vi.mock("./StatusProvider", () => ({ useAppStatus: () => null }));

const { AccountWindows, SeatLine, Serves } = await import("./AllClientsSettings");

afterEach(cleanup);

const account = (over: Partial<AccountWithClients>): AccountWithClients =>
  ({
    id: "a1",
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
    createdAt: "2026-10-01T00:00:00.000Z",
    clients: [],
    products: [],
    inheriting: [],
    ...over,
  }) as AccountWithClients;

describe("an account's pools in All clients' list", () => {
  it("says In the pools of, linking All clients, each client and each product", async () => {
    render(
      <Serves
        account={account({
          isDefault: true,
          clients: [{ id: "c2", name: "Zeta Ltd", slug: "zeta" }, { id: "c1", name: "Acme", slug: "acme" }],
          products: [{ id: "p1", name: "Shop", slug: "shop" }],
          inheriting: [{ id: "c3", name: "Inherits Ltd", slug: "inherits" }],
        })}
      />,
    );
    const line = screen.getByText(/^In the pools of/);
    expect(line.textContent).toBe("In the pools of All clients, Acme, Zeta Ltd and Shop");
    expect(screen.getAllByRole("link").map((l) => l.getAttribute("href"))).toEqual([
      "/settings#default-pool",
      "/c/acme/settings#model-accounts",
      "/c/zeta/settings#model-accounts",
      "/p/shop/settings#model-accounts",
    ]);
    expect(screen.queryByText(/Picked by|default/)).toBeNull();
    await expectAccessible(document.body, "AllClientsSettings pools");
  });

  it("says In the pool of for one level, and In no pool yet for none", () => {
    render(<Serves account={account({ clients: [{ id: "c1", name: "Acme", slug: "acme" }] })} />);
    expect(screen.getByText(/^In the pool of/).textContent).toBe("In the pool of Acme");
    cleanup();
    render(<Serves account={account({})} />);
    expect(screen.getByText("In no pool yet")).toBeTruthy();
  });
});

// AFK-2692: the account's headline says how old its reading is, as the meter's card does.
describe("an account's usage in All clients' list", () => {
  const limit = (readAt: string): AccountLimitStatus => ({
    accountId: "a1",
    accountName: "Fixture subscription",
    isDefault: false,
    week: { utilization: 84, resetsAt: new Date(Date.now() + 3 * 86_400_000).toISOString(), stale: false, readAt },
    fiveHour: null,
    todayUsd: 0,
    todayPercent: null,
    weekUsd: 0,
    approx: false,
    startsWait: false,
  });

  it("names a reading two days old, and says nothing of one read two minutes ago", () => {
    render(<AccountWindows limit={limit(new Date(Date.now() - 2 * 86_400_000 - 60_000).toISOString())} />);
    expect(screen.getByText(/of the week .* · Read 2 days ago$/)).toBeTruthy();
    cleanup();
    render(<AccountWindows limit={limit(new Date(Date.now() - 2 * 60_000).toISOString())} />);
    expect(screen.queryByText(/Read .* ago/)).toBeNull();
  });
});

/* AFK-6742: a Kiro seat's row reads its share of the month's credits and when they reset. */
describe("a Kiro seat's usage line", () => {
  it("reads N% of the month's credits · resets <date>, with no five hours", async () => {
    const limit: AccountLimitStatus = {
      accountId: "k1",
      accountName: "Studio seat",
      provider: "kiro",
      isDefault: false,
      week: { utilization: 30, resetsAt: new Date(2099, 11, 1).toISOString(), startsAt: new Date(2099, 10, 1).toISOString(), stale: false, readAt: new Date().toISOString() },
      fiveHour: null,
      todayUsd: 0,
      todayPercent: null,
      weekUsd: 0,
      approx: false,
    };
    render(<AccountWindows limit={limit} />);
    const line = screen.getByLabelText("Studio seat's usage");
    expect(line.textContent).toMatch(/^30%of the month's credits · resets Tue 1 Dec, 00:00$/);
    await expectAccessible(document.body, "AllClientsSettings");
  });

  it("reads a seat with no cap as its credits used this month, no cap and its reset, never 0% (AFK-7193)", async () => {
    const limit: AccountLimitStatus = {
      accountId: "k2",
      accountName: "Open seat",
      provider: "kiro",
      isDefault: false,
      week: { utilization: 0, resetsAt: new Date(2099, 11, 1).toISOString(), startsAt: new Date(2099, 10, 1).toISOString(), stale: false, readAt: new Date().toISOString(), uncapped: { used: 32.28 } },
      fiveHour: null,
      todayUsd: 0,
      todayPercent: null,
      weekUsd: 0,
      approx: false,
    };
    render(<AccountWindows limit={limit} />);
    expect(screen.getByLabelText("Open seat's usage").textContent).toMatch(/^32\.3 credits usedthis month · no cap · resets Tue 1 Dec, 00:00$/);
    await expectAccessible(document.body, "AllClientsSettings");
  });
});

/* AFK-10905: under a Kiro seat's credits, its plan, overage and credits left, as its newest reading said them. */
describe("a Kiro seat's plan line", () => {
  const kiro = (seat?: NonNullable<AccountLimitStatus["week"]>["seat"]): AccountLimitStatus => ({
    accountId: "k3",
    accountName: "Studio seat",
    provider: "kiro",
    isDefault: false,
    week: { utilization: 4.4, resetsAt: new Date(2099, 11, 1).toISOString(), stale: false, readAt: new Date().toISOString(), ...(seat ? { seat } : {}) },
    fiveHour: null,
    todayUsd: 0,
    todayPercent: null,
    weekUsd: 0,
    approx: false,
  });

  it("reads the seat's line under its credits", async () => {
    render(<AccountWindows limit={kiro({ subscription: { type: "KIRO_PRO" }, overageStatus: "DISABLED", freeTrial: { status: "ACTIVE", usageLimit: 500, currentUsage: 0, expiresAt: new Date(2099, 10, 26, 12).toISOString() } })} />);
    expect(screen.getByText("Kiro Pro · overage off · 500 trial credits left, expiring 26 Nov 2099")).toBeTruthy();
    await expectAccessible(document.body, "AllClientsSettings");
  });

  it("shows no line with no seat facts, or none it words", () => {
    const { container } = render(<SeatLine limit={kiro()} />);
    expect(container.textContent).toBe("");
    const none = render(<SeatLine limit={kiro({ currency: "USD" })} />);
    expect(none.container.textContent).toBe("");
  });
});

// AFK-8027: an account on a sign-in offers Sign in again… to its holder alone, in place of Replace, and says
// while it waits for its holder to sign in.
describe("a Kiro account on a sign-in in All clients' list", () => {
  const signIn = (by: string | null) => ({ startUrl: "https://fixture.awsapps.com/start", idcRegion: "eu-west-2", profileName: "Stand-in seat", by, at: by ? "2026-11-18T00:00:00.000Z" : null });
  const seat = (over: Partial<AccountWithClients>) =>
    account({ id: "k1", name: "Dev Squad seat", provider: "kiro", providerSettings: { region: "eu-central-1", signIn: signIn("person-1") }, holder: { id: "person-1", name: "Example Admin" }, ...over });

  async function cardFor(accounts: AccountWithClients[], youId: string) {
    vi.resetModules();
    vi.doMock("@/lib/client-data", async (original) => ({
      ...(await original<typeof import("@/lib/client-data")>()),
      useDetail: (url: string) => ({ data: url.startsWith("/api/accounts") ? { accounts } : { hub: true, people: [], candidates: [] }, refresh: () => {}, setData: () => {} }),
      // Sign in again… starts its flow on open: a start that never answers keeps it at Starting.
      mutate: vi.fn(() => new Promise(() => {})),
    }));
    vi.doMock("./you-context", () => ({ useYou: () => ({ id: youId, name: "You", signIn: "you", signOut: null }) }));
    vi.doMock("./StatusProvider", () => ({ useAppStatus: () => null }));
    const { AccountsCard } = await import("./AllClientsSettings");
    const { fireEvent, act } = await import("@testing-library/react");
    render(<AccountsCard />);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "More for Dev Squad seat" }));
    });
  }

  it("offers its holder Sign in again… and no Replace", async () => {
    await cardFor([seat({})], "person-1");
    expect(await screen.findByRole("menuitem", { name: "Sign in again…" })).toBeTruthy();
    expect(screen.queryByRole("menuitem", { name: /Replace/ })).toBeNull();
  });

  it("offers anyone else neither", async () => {
    await cardFor([seat({})], "person-2");
    expect(await screen.findByRole("menuitem", { name: "Check" })).toBeTruthy();
    expect(screen.queryByRole("menuitem", { name: /Sign in again|Replace/ })).toBeNull();
  });

  it("heads the card Model accounts, its anchor model-accounts, and says what sessions run on (AFK-8560)", async () => {
    await cardFor([seat({})], "person-1");
    const card = document.getElementById("model-accounts")!;
    expect(card.dataset.section).toBe("Model accounts");
    expect(screen.getByRole("heading", { level: 2 }).textContent).toBe("Model accounts · 1");
    expect(card.textContent).toContain("What each client's sessions run their models on: a Claude subscription, a Kiro seat, or a provider that bills per token.");
  });

  it("says it waits for a new holder to sign in", async () => {
    await cardFor([seat({ providerSettings: { region: "eu-central-1", signIn: signIn(null) }, holder: { id: "person-3", name: "New Holder" } })], "person-1");
    expect(screen.getByText("Waiting for New Holder to sign in. Work on it can’t start until they do.")).toBeTruthy();
  });

  // AFK-8032: a sign-in Identity Center ended says so on its row, and its press is the holder's alone.
  const ended = () => seat({ providerSettings: { region: "eu-central-1", signIn: { ...signIn("person-1"), endedAt: new Date(Date.now() - 5 * 60_000).toISOString() } } });
  const endedLine = () => screen.getByText(/^Identity Center ended this sign-in/).closest("p")!;

  it("gives its holder signs in again as a press that opens Sign in again…, a 44pt target on a phone and in the words at a desk", async () => {
    await cardFor([ended()], "person-1");
    const { fireEvent, act } = await import("@testing-library/react");
    await act(async () => fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" }));
    expect(endedLine().textContent).toBe("Identity Center ended this sign-in 5 minutes ago. Work for clients on it stays paused until Example Admin signs in again.");
    const press = screen.getByRole("button", { name: "signs in again" });
    // Below lg a press in the words is 44pt (AGENTS.md); from lg it sits in the line.
    expect(press.className).toContain("min-h-11");
    expect(press.className).toContain("lg:min-h-0");
    await act(async () => fireEvent.click(press));
    expect(await screen.findByRole("dialog", { name: /Sign in again to Dev Squad seat/ })).toBeTruthy();
    await expectAccessible(document.body, "AccountsCard signed out");
  });

  it("gives anyone else the same words with nothing to press", async () => {
    await cardFor([ended()], "person-2");
    expect(endedLine().textContent).toBe("Identity Center ended this sign-in 5 minutes ago. Work for clients on it stays paused until Example Admin signs in again.");
    expect(screen.queryByRole("button", { name: "signs in again" })).toBeNull();
  });

  it("gives the row an anchor of its own, which the credential item opens", async () => {
    await cardFor([ended()], "person-2");
    expect(document.getElementById("model-account-k1")?.textContent).toContain("Identity Center ended this sign-in");
  });

  it("says a renewal's defect in Identity Center's words, with Check, and asks nobody to sign in", async () => {
    const fault = { at: new Date(Date.now() - 5 * 60_000).toISOString(), why: "Identity Center answered http_503" };
    await cardFor([seat({ providerSettings: { region: "eu-central-1", signIn: { ...signIn("person-1"), fault } } })], "person-1");
    const line = screen.getByText(/^afk couldn’t renew this sign-in/).closest("p")!;
    expect(line.textContent).toBe(
      "afk couldn’t renew this sign-in 5 minutes ago: Identity Center answered http_503. Work for clients on it stays paused until a renewal works, every ten minutes, or a Check passes.",
    );
    expect(line.querySelector("button")!.textContent).toBe("Check");
    expect(line.textContent).not.toMatch(/sign in again|signs in again/);
  });

  // AFK-15210: a Roles Anywhere trade failing in a cell says so in the renewal's form, after it and before a refusal.
  const trade = () => ({ cell: "Fixture cell", since: new Date(Date.now() - 5 * 60_000).toISOString(), why: "getaddrinfo EAI_AGAIN rolesanywhere.eu-west-2.amazonaws.com" });
  const tradeLine = "The gateway in Fixture cell began failing to get AWS credentials for this account 5 minutes ago: getaddrinfo EAI_AGAIN rolesanywhere.eu-west-2.amazonaws.com. Work for clients on it in Fixture cell stays paused until a trade there works, tried every two minutes.";
  const warnings = () => [...document.querySelectorAll("#model-account-b1 p.text-warning")].map((p) => p.textContent);

  it("says a failing trade with its cell, its start and the agent's words, and no Check, in place of a refusal", async () => {
    const bedrock = account({ id: "b1", name: "Dev Squad seat", provider: "bedrock", providerSettings: { region: "eu-west-2" }, gatewayTrade: trade(), tokenRefusedAt: new Date().toISOString() });
    await cardFor([bedrock], "person-1");
    expect(warnings()).toEqual([tradeLine]);
  });

  it("says an unreadable credential in place of a failing trade and a refusal", async () => {
    const bedrock = account({ id: "b1", name: "Dev Squad seat", provider: "bedrock", providerSettings: { region: "eu-west-2" }, gatewayTrade: trade(), tokenRefusedAt: new Date().toISOString(), credentialUnreadable: { at: new Date(Date.now() - 5 * 60_000).toISOString(), why: "gone" } });
    await cardFor([bedrock], "person-1");
    expect(warnings()).toEqual(["afk couldn’t read this key 5 minutes ago. Work for clients on it stays paused until you paste one."]);
  });

  it("says a renewal's defect in place of a failing trade", async () => {
    const fault = { at: new Date(Date.now() - 5 * 60_000).toISOString(), why: "Identity Center answered http_503" };
    await cardFor([seat({ id: "b1", providerSettings: { region: "eu-central-1", signIn: { ...signIn("person-1"), fault } }, gatewayTrade: trade() })], "person-1");
    expect(warnings()).toEqual(["afk couldn’t renew this sign-in 5 minutes ago: Identity Center answered http_503. Work for clients on it stays paused until a renewal works, every ten minutes, or a Check passes."]);
  });
});

// AFK-8508: a paid account's budgets read Loading… until the status answers, the shared line where
// its first read failed, and nothing for a reader the status sends no budgets.
/** All clients' Model accounts card over these accounts, the status as given. */
async function accountsCard(accounts: AccountWithClients[], status: unknown, opts: { failure?: string; sight?: import("@/lib/sight").Sight } = {}) {
  vi.resetModules();
  vi.doMock("@/lib/client-data", async (original) => ({
    ...(await original<typeof import("@/lib/client-data")>()),
    useDetail: (url: string) => ({ data: url.startsWith("/api/accounts") ? { accounts } : { hub: true, people: [], candidates: [] }, refresh: () => {}, setData: () => {} }),
    mutate: vi.fn(),
    useDelayed: () => true,
  }));
  vi.doMock("./you-context", () => ({ useYou: () => ({ id: "person-1", name: "You", signIn: "you", signOut: null }) }));
  vi.doMock("./StatusProvider", () => ({ useAppStatus: () => status }));
  const { AccountsCard } = await import("./AllClientsSettings");
  const { StatusFailureContext } = await import("./useStatusFailure");
  const { SightProvider } = await import("./SightProvider");
  const { EVERYTHING } = await import("@/lib/sight");
  render(
    <SightProvider sight={opts.sight ?? EVERYTHING}>
      <StatusFailureContext.Provider value={opts.failure ?? null}>
        <AccountsCard />
      </StatusFailureContext.Provider>
    </SightProvider>,
  );
}

describe("a paid account's budgets before the status answers", () => {
  const paid = account({ id: "p1", name: "Fixture API", provider: "anthropic" });
  const card = (status: unknown, opts: { failure?: string; sight?: import("@/lib/sight").Sight } = {}) => accountsCard([paid], status, opts);

  it("reads Loading…, never No budgets set, while the status is held", async () => {
    await card(null);
    expect(screen.getByText("Loading…")).toBeTruthy();
    expect(screen.queryByText(/No budgets set/)).toBeNull();
  });

  it("says the status couldn't be read, muted and as a status, where its first read failed", async () => {
    await card(null, { failure: "afk didn't answer." });
    const line = screen.getByRole("status");
    expect(line.textContent).toBe("afk's status couldn't be read. afk didn't answer.");
    expect(line.className).toContain("text-muted-foreground");
    expect(screen.queryByText(/No budgets set/)).toBeNull();
  });

  it("says No budgets set once the status answers with none set", async () => {
    await card({ limits: [], budgets: [{ accountId: "p1", accountName: "Fixture API", provider: "anthropic", isDefault: false, periods: [], nearest: null, stopLine: null }] });
    expect(screen.getByText(/No budgets set/)).toBeTruthy();
  });

  it("claims none for a client's Admin, whom the status sends no budgets", async () => {
    await card({ limits: [], budgets: [] }, { sight: { all: null, clients: { c1: "admin" }, products: {} } });
    expect(screen.queryByText(/No budgets set/)).toBeNull();
    expect(screen.queryByText("Loading…")).toBeNull();
  });
});

// AFK-10638: a Claude subscription's resets in hand, off its ⋯ menu, and its row's line.
// AFK-11829: a stop whose words name when access comes back says so, and has lifted once that time passes.
describe("a paid account its provider stopped on money", () => {
  const status = { limits: [], budgets: [] };
  const stopped = (reason: string) => account({ id: "p1", name: "Fixture API", provider: "anthropic", providerStop: { at: "2026-11-29T00:01:00.000Z", reason } });
  const named = (day: string) => `You have reached your specified workspace API usage limits. You will regain access on ${day} at 00:00 UTC.`;

  it("says work resumes at the time the provider names, or sooner on a Check", async () => {
    vi.useFakeTimers({ now: Date.parse("2026-11-29T15:00:00Z"), toFake: ["Date"] });
    try {
      await accountsCard([stopped(named("2026-12-01"))], status);
      const line = screen.getByText(/stopped this account/);
      expect(line.textContent).toMatch(/regain access on 2026-12-01 at 00:00 UTC\. Work for clients on it resumes at Tue 1 Dec 00:00, or sooner once it’s raised there and a Check passes\.$/);
      expect(screen.getByRole("button", { name: "Check" })).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps it paused until a Check where the words name no time", async () => {
    await accountsCard([stopped("Your credit balance is too low to access the Anthropic API.")], status);
    expect(screen.getByText(/stopped this account/).textContent).toMatch(/Work for clients on it stays paused until it’s raised there and a Check passes\.$/);
  });

  it("says nothing once the time it named has passed", async () => {
    await accountsCard([stopped(named("2026-01-01"))], status);
    expect(screen.queryByText(/stopped this account/)).toBeNull();
  });
});

describe("a subscription's resets in All clients' list", () => {
  async function cardFor(accounts: AccountWithClients[], name: string) {
    vi.resetModules();
    vi.doMock("@/lib/client-data", async (original) => ({
      ...(await original<typeof import("@/lib/client-data")>()),
      useDetail: (url: string) => ({ data: url.startsWith("/api/accounts") ? { accounts } : { hub: true, people: [], candidates: [] }, refresh: () => {}, setData: () => {} }),
      mutate: vi.fn(),
    }));
    vi.doMock("./you-context", () => ({ useYou: () => ({ id: "person-1", name: "You", signIn: "you", signOut: null }) }));
    vi.doMock("./StatusProvider", () => ({ useAppStatus: () => null }));
    const { AccountsCard } = await import("./AllClientsSettings");
    const { fireEvent, act } = await import("@testing-library/react");
    render(<AccountsCard />);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: `More for ${name}` }));
    });
    return { fireEvent, act };
  }

  it("offers Resets… on a subscription, opening a dialog of its own in the Words table's words", async () => {
    const { fireEvent, act } = await cardFor([account({ holder: { id: "person-2", name: "Jo" } })], "Fixture subscription");
    await act(async () => {
      fireEvent.click(await screen.findByRole("menuitem", { name: "Resets…" }));
    });
    const dialog = await screen.findByRole("dialog");
    expect(screen.getByRole("heading", { name: "Resets for Fixture subscription" })).toBeTruthy();
    expect(dialog.textContent).toContain(
      "Resets Anthropic has given this subscription that haven’t been used. afk counts them as room, so new work starts rather than waiting for the week to reset, and tells Jo when using one gains most. A reset is used on claude.ai, signed in as Fixture subscription.",
    );
    expect((screen.getByLabelText("Resets held") as HTMLInputElement).placeholder).toBe("None");
    expect((screen.getByLabelText("Usable until") as HTMLInputElement).type).toBe("date");
    expect(dialog.textContent).toContain("The last day the offer allows. afk counts them until that day starts, London time, then asks for them to be used that day.");
    expect(screen.getByRole("button", { name: "Cancel" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Save" })).toBeTruthy();
  });

  it("offers it on no other provider", async () => {
    await cardFor([account({ id: "p1", name: "Fixture API", provider: "anthropic" })], "Fixture API");
    expect(await screen.findByRole("menuitem", { name: "Check" })).toBeTruthy();
    expect(screen.queryByRole("menuitem", { name: "Resets…" })).toBeNull();
  });

  it("says the resets in hand under the row, and nothing while none is held", async () => {
    vi.resetModules();
    vi.doMock("@/lib/client-data", async (original) => ({
      ...(await original<typeof import("@/lib/client-data")>()),
      useDetail: (url: string) =>
        url.startsWith("/api/accounts")
          ? { data: { accounts: [account({ resets: { held: 3, until: "2099-12-10", recordedAt: null, usedAt: null } }), account({ id: "a2", name: "Other" })] }, refresh: () => {}, setData: () => {} }
          : { data: null, refresh: () => {}, setData: () => {} },
      mutate: vi.fn(),
    }));
    vi.doMock("./StatusProvider", () => ({ useAppStatus: () => null }));
    const { AccountsCard } = await import("./AllClientsSettings");
    render(<AccountsCard />);
    expect(screen.getByText(/^3 resets in hand, usable until \w{3} 10 Dec$/)).toBeTruthy();
    expect(screen.queryAllByText(/in hand/)).toHaveLength(1);
  });
});
