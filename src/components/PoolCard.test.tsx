// @vitest-environment jsdom
//
// AFK-2757. The pool editor at every level, as the design's boards draw it:
// a client's own pool with a member at its ceiling, one out of usage and one
// in use; the Add an account menu; a product on its client's pool; All
// clients' Default pool with a paid member; a product's own pool not in
// effect; and a week figure read on its own side of its threshold.

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AccountWithClients } from "@/lib/domain/clients";
import { NO_BUDGETS } from "@/lib/domain/clients";
import type { PoolMemberPayload, PoolPayload } from "./PoolCard";
import { expectAccessible } from "./test-a11y";

const DAY = 24 * 60 * 60 * 1000;
const at = (ms: number) => new Date(Date.now() + ms).toISOString();

const member = (over: Partial<PoolMemberPayload> & Pick<PoolMemberPayload, "accountId" | "name">): PoolMemberPayload => ({
  provider: "subscription",
  stopAt: 100,
  week: { percent: 10, resetsAt: at(3 * DAY) },
  passed: null,
  ...over,
});

const devSquad = member({
  accountId: "a-ds",
  name: "Dev Squad Ltd",
  stopAt: 90,
  week: { percent: 96, resetsAt: at(1 * DAY) },
  passed: { kind: "ceiling", why: "Dev Squad Ltd is at its ceiling", until: at(1 * DAY) },
});
const lh2 = member({
  accountId: "a-lh2",
  name: "LH (2)",
  week: { percent: 100, resetsAt: at(4 * DAY) },
  passed: { kind: "week", why: "its usage window is full", until: at(4 * DAY) },
});
const lh1 = member({ accountId: "a-lh1", name: "LH (1)", week: { percent: 1, resetsAt: at(6 * DAY) } });
const api = member({ accountId: "a-api", name: "Dev Squad API", provider: "anthropic", stopAt: null, week: null });

const pool = (over: Partial<PoolPayload>): PoolPayload => ({
  own: true,
  inEffect: true,
  whyNot: null,
  fromName: "The Dev Squad Ltd",
  members: [devSquad, lh2, lh1],
  pick: { accountId: "a-lh1", name: "LH (1)", backAt: null },
  usable: [
    { accountId: "a-ds", name: "Dev Squad Ltd", provider: "subscription" },
    { accountId: "a-lh2", name: "LH (2)", provider: "subscription" },
    { accountId: "a-lh1", name: "LH (1)", provider: "subscription" },
    { accountId: "a-sp", name: "Globex Ltd", provider: "subscription" },
    { accountId: "a-api", name: "Dev Squad API", provider: "anthropic" },
  ],
  ...over,
});

const account = (id: string, name: string, provider: AccountWithClients["provider"]): AccountWithClients =>
  ({
    id,
    name,
    provider,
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
    createdAt: "2026-10-01T00:00:00.000Z",
    clients: [],
    products: [],
    inheriting: [],
  }) as AccountWithClients;

let pools: Record<string, PoolPayload> = {};
const mutate = vi.fn(async (_url: string, opts: { body?: { members: unknown } }) => ({ ok: true, status: 200, data: pools[Object.keys(pools)[0]] ?? opts }));
const daily = { period: "daily", budgetUsd: 40, spentUsd: 12.4, guessedUsd: 0, startsAt: at(-DAY), resetsAt: at(DAY), resets: "at 00:00", label: "", reached: false };
const weekly = { ...daily, period: "weekly", budgetUsd: 200, spentUsd: 61.2, resets: "Mon 24 Nov" };

// The holds read as the hook would have it (AFK-8506): answered, held (`data: null`), or failed.
let holdsRead: "answered" | "held" | "failed" = "answered";
let poolsFailed: Record<string, string> = {};
vi.mock("@/lib/client-data", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/client-data")>()),
  useDetail: (url: string) => {
    if (url.startsWith("/api/accounts/holds") && holdsRead !== "answered") {
      return { data: null, failure: holdsRead === "failed" ? "afk couldn't be reached." : null, missing: false, refresh: () => {}, setData: () => {} };
    }
    // A pool read a test set failed answers as the hook does: no data, afk's words for why (AFK-9161).
    const poolFailure = url.startsWith("/api/pools") ? (poolsFailed[decodeURIComponent(url.split("scope=")[1])] ?? null) : null;
    if (poolFailure !== null) return { data: null, failure: poolFailure, missing: false, refresh: () => {}, setData: () => {} };
    const data = url.startsWith("/api/pools")
      ? pools[decodeURIComponent(url.split("scope=")[1])]
      : url.startsWith("/api/accounts/holds")
        ? { current: null, clientId: null, warnings: { "a-sp": "Globex Ltd is held by Example Member: work owned by anyone else waits on it." } }
        : { accounts: [account("a-ds", "Dev Squad Ltd", "subscription"), account("a-lh2", "LH (2)", "subscription"), account("a-lh1", "LH (1)", "subscription"), account("a-sp", "Globex Ltd", "subscription"), account("a-api", "Dev Squad API", "anthropic")] };
    return { data: data ?? null, failure: null, missing: false, refresh: () => {}, setData: () => {} };
  },
  // Loading's 200 ms wait, passed at once.
  useDelayed: () => true,
}));
vi.mock("./useWrite", () => ({
  useWrite: (method: string, url: string) => async (opts: { body?: { members: unknown } }) => mutate(url, { ...opts, method } as never),
}));
const READ = {
    limits: [
      { accountId: "a-ds", accountName: "Dev Squad Ltd", isDefault: false, week: { utilization: 96, resetsAt: at(DAY), stale: false, readAt: at(-2 * DAY - 60_000) }, fiveHour: { utilization: 1, resetsAt: at(3_600_000), stale: false, readAt: at(-2 * DAY - 60_000) } },
      { accountId: "a-sp", accountName: "Globex Ltd", isDefault: false, week: { utilization: 24.7, resetsAt: at(4 * DAY), stale: false, readAt: at(-2 * 60_000) }, fiveHour: null },
      { accountId: "a-open", accountName: "Open seat", provider: "kiro", isDefault: false, week: { utilization: 0, resetsAt: at(20 * DAY), stale: false, readAt: at(-2 * 60_000), uncapped: { used: 32.28 } }, fiveHour: null },
    ],
    budgets: [{ accountId: "a-api", accountName: "Dev Squad API", provider: "anthropic", isDefault: false, periods: [daily, weekly], nearest: daily, stopLine: null }],
};
// Held at null, the status hasn't answered (AFK-8508).
let status: typeof READ | { limits: []; budgets: [] } | null = READ;
vi.mock("./StatusProvider", () => ({ useAppStatus: () => status }));

const { default: PoolCard } = await import("./PoolCard");
const { StatusFailureContext } = await import("./useStatusFailure");
const { SightProvider } = await import("./SightProvider");

beforeEach(() => {
  pools = {};
  holdsRead = "answered";
  poolsFailed = {};
  status = READ;
  mutate.mockClear();
});
afterEach(cleanup);

const client = () => (
  <PoolCard
    level={{ kind: "client", id: "c1" }}
    name="The Dev Squad Ltd"
    parent={{ name: "All clients", level: { kind: "all" }, href: "/settings#default-pool" }}
    accountsHref="/settings#model-accounts"
  />
);
const product = () => (
  <PoolCard
    level={{ kind: "product", id: "p1" }}
    name="afk"
    parent={{ name: "The Dev Squad Ltd", level: { kind: "client", id: "c1" }, href: "/c/dev-squad/settings#model-accounts" }}
    accountsHref="/settings#model-accounts"
  />
);

describe("a client's own pool (boards 1 and 5)", () => {
  beforeEach(() => {
    pools = { "client:c1": pool({}), all: pool({ members: [lh2, api], pick: { accountId: "a-api", name: "Dev Squad API", backAt: null } }) };
  });

  it("lists its members in the rule's order, each with its pill, Stop at and Remove, Same as … first", async () => {
    render(client());
    const radios = screen.getAllByRole("radio");
    expect(radios.map((r) => r.closest("label")!.textContent)).toEqual(["Same as All clients · LH (2) and Dev Squad API", "A pool of its own"]);
    expect((radios[1] as HTMLInputElement).checked).toBe(true);
    expect(screen.getByText("New work goes to LH (1).")).toBeTruthy();
    expect(screen.getByText(/Dev Squad Ltd is at its ceiling until the week resets on .* at .* and LH \(2\) is out of usage until/)).toBeTruthy();
    const rows = screen.getAllByRole("listitem");
    expect(rows.map((r) => within(r).getByText(/^(Dev Squad Ltd|LH \(2\)|LH \(1\))$/).textContent)).toEqual(["Dev Squad Ltd", "LH (2)", "LH (1)"]);
    expect(within(rows[0]).getByText(/^At ceiling until /)).toBeTruthy();
    expect(within(rows[0]).getByText("96%")).toBeTruthy();
    expect(rows[0].querySelector("[data-ceiling-tick]")).toBeTruthy();
    expect(within(rows[0]).getByText(/of 5 hours/)).toBeTruthy();
    expect(within(rows[1]).getByText(/^Out of usage until /)).toBeTruthy();
    expect(within(rows[2]).getByText("In use")).toBeTruthy();
    expect(rows[2].querySelector("[data-ceiling-tick]")).toBeNull();
    expect(screen.getAllByRole("spinbutton").map((i) => (i as HTMLInputElement).value)).toEqual(["90", "100", "100"]);
    expect(screen.getAllByRole("button", { name: /^Remove .* from this pool$/ })).toHaveLength(3);
    // A client's pool card is its Model accounts section (AFK-8560).
    expect(document.getElementById("model-accounts")!.dataset.section).toBe("Model accounts");
    expect(screen.getByRole("link", { name: "All clients › Model accounts" })).toBeTruthy();
    await expectAccessible(document.body, "PoolCard client");
  });

  it("says how old a member's reading is once past 15 minutes, and nothing for one read just now (AFK-2692)", () => {
    const globex = member({ accountId: "a-sp", name: "Globex Ltd", week: { percent: 24.7, resetsAt: at(4 * DAY) } });
    pools["client:c1"] = pool({ members: [devSquad, globex] });
    render(client());
    const rows = screen.getAllByRole("listitem");
    expect(within(rows[0]).getByText("Read 2 days ago")).toBeTruthy();
    expect(within(rows[1]).queryByText(/^Read /)).toBeNull();
  });

  it("builds Stop at on the input's sizes, 16px below md, so a phone never zooms", () => {
    render(client());
    const field = screen.getByRole("spinbutton", { name: "Stop at, percent of the week, for Dev Squad Ltd" });
    expect(field.className).toMatch(/(^| )text-base( |$)/);
    expect(field.className).toMatch(/md:text-sm/);
  });

  it("writes the pool whole through the pool API: Stop at, Remove and Same as …", async () => {
    render(client());
    const field = screen.getByRole("spinbutton", { name: "Stop at, percent of the week, for LH (2)" });
    fireEvent.change(field, { target: { value: "80" } });
    await act(async () => fireEvent.blur(field));
    expect(mutate).toHaveBeenLastCalledWith("/api/pools?scope=client%3Ac1", expect.objectContaining({
      method: "PUT",
      body: { members: [{ accountId: "a-ds", stopAt: 90 }, { accountId: "a-lh2", stopAt: 80 }, { accountId: "a-lh1", stopAt: 100 }] },
    }));
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Remove LH (1) from this pool" })));
    expect(mutate).toHaveBeenLastCalledWith("/api/pools?scope=client%3Ac1", expect.objectContaining({
      body: { members: [{ accountId: "a-ds", stopAt: 90 }, { accountId: "a-lh2", stopAt: 100 }] },
    }));
    await act(async () => fireEvent.click(screen.getAllByRole("radio")[0]));
    expect(mutate).toHaveBeenLastCalledWith("/api/pools?scope=client%3Ac1", expect.objectContaining({ body: { members: null } }));
  });

  it("says a write that never reached afk above the pool's accounts, never in alert() (AFK-11246)", async () => {
    const said = vi.spyOn(window, "alert").mockImplementation(() => {});
    mutate.mockImplementationOnce(async () => ({ ok: false, status: 0, data: {}, line: "afk couldn't be reached." }) as never);
    render(client());
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Remove LH (1) from this pool" })));
    const line = await screen.findByRole("alert");
    expect(line.textContent).toBe("Could not change the pool: afk couldn't be reached.");
    expect(line.compareDocumentPosition(screen.getAllByRole("listitem")[0]) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(said).not.toHaveBeenCalled();
    said.mockRestore();
  });

  it("says Saving… until afk answers with the pool it now holds (AFK-11246)", async () => {
    let answer: (() => void) | null = null;
    mutate.mockImplementationOnce(() => new Promise((done) => (answer = () => done({ ok: true, status: 200, data: pools["client:c1"] }))) as never);
    render(client());
    fireEvent.click(screen.getByRole("button", { name: "Remove LH (1) from this pool" }));
    await waitFor(() => expect(answer).not.toBeNull());
    expect(document.getElementById("model-accounts")!.textContent).toContain("Saving…");
    await act(async () => answer!());
    await waitFor(() => expect(document.getElementById("model-accounts")!.textContent).not.toContain("Saving…"));
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("names a date for a weekly reset seven days off, read on the reset weekday after the reset time (AFK-4754)", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date(2026, 10, 12, 22, 0));
      const next = new Date(2026, 10, 19, 21, 0).toISOString();
      pools["client:c1"] = pool({ members: [{ ...devSquad, passed: { ...devSquad.passed!, until: next } }, { ...lh2, passed: { ...lh2.passed!, until: next } }, lh1] });
      render(client());
      expect(screen.getByText(/Dev Squad Ltd is at its ceiling until the week resets on Thu 19 Nov at 21:00 and LH \(2\) is out of usage until Thu 19 Nov, 21:00/)).toBeTruthy();
      const rows = screen.getAllByRole("listitem");
      expect(within(rows[0]).getByText("At ceiling until Thu 19 Nov, 21:00")).toBeTruthy();
      expect(within(rows[1]).getByText("Out of usage until Thu 19 Nov, 21:00")).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });

  it("names a reset later today by its time alone (AFK-4754)", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date(2026, 10, 12, 9, 0));
      const later = new Date(2026, 10, 12, 21, 0).toISOString();
      pools["client:c1"] = pool({ members: [{ ...devSquad, passed: { ...devSquad.passed!, until: later } }, { ...lh2, passed: { ...lh2.passed!, until: later } }, lh1] });
      render(client());
      expect(screen.getByText(/Dev Squad Ltd is at its ceiling until the week resets at 21:00 and LH \(2\) is out of usage until 21:00/)).toBeTruthy();
      expect(within(screen.getAllByRole("listitem")[0]).getByText("At ceiling until 21:00")).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });

  it("offers no Remove on an own pool's last member", () => {
    pools["client:c1"] = pool({ members: [lh1] });
    render(client());
    expect(screen.queryByRole("button", { name: /^Remove / })).toBeNull();
  });
});

describe("the Add an account menu (board 2)", () => {
  it("lists the accounts not in the pool, a subscription's week and a paid account's budget", async () => {
    pools = { "client:c1": pool({}), all: pool({ members: [lh2] }) };
    render(client());
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Add an account" })));
    const items = await screen.findAllByRole("menuitem");
    expect(items.map((i) => i.textContent)).toEqual([
      expect.stringMatching(/^Globex Ltd · Claude subscription24% of the week · resets .*Globex Ltd is held by Example Member/),
      expect.stringMatching(/^Dev Squad API · Anthropic API key\$12\.40 of the \$40 daily budget · used only while no subscription or seat here is under its ceiling$/),
    ]);
    await expectAccessible(document.body, "PoolCard add");
    await act(async () => fireEvent.click(items[1]));
    expect(mutate).toHaveBeenLastCalledWith("/api/pools?scope=client%3Ac1", expect.objectContaining({
      body: { members: [{ accountId: "a-ds", stopAt: 90 }, { accountId: "a-lh2", stopAt: 100 }, { accountId: "a-lh1", stopAt: 100 }, { accountId: "a-api" }] },
    }));
  });
});

describe("the Add an account menu offers only what the client may use (AFK-3018)", () => {
  it("leaves out an account the pool route doesn't name as usable here", async () => {
    pools = { "client:c1": pool({}), all: pool({ members: [lh2] }) };
    pools["client:c1"].usable = pools["client:c1"].usable.filter((a) => a.accountId !== "a-sp");
    render(client());
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Add an account" })));
    const items = await screen.findAllByRole("menuitem");
    expect(items.map((i) => i.textContent)).toEqual([expect.stringMatching(/^Dev Squad API · Anthropic API key/)]);
  });

  it("offers no Add an account where nothing more is usable", () => {
    pools = { "client:c1": pool({}), all: pool({ members: [lh2] }) };
    pools["client:c1"].usable = pools["client:c1"].usable.filter((a) => !["a-sp", "a-api"].includes(a.accountId));
    render(client());
    expect(screen.queryByRole("button", { name: "Add an account" })).toBeNull();
  });
});

describe("a product on its client's pool (board 3)", () => {
  it("shows the client's pool read-only, each ceiling in words, with Same as first and checked", async () => {
    pools = { "product:p1": pool({ own: false }), "client:c1": pool({}) };
    render(product());
    const radios = screen.getAllByRole("radio") as HTMLInputElement[];
    expect(radios.map((r) => r.closest("label")!.textContent)).toEqual(["Same as The Dev Squad Ltd · Dev Squad Ltd, LH (2) and LH (1)", "A pool of its own"]);
    expect(radios[0].checked).toBe(true);
    expect(screen.queryByRole("spinbutton")).toBeNull();
    expect(screen.getByText("Stops at 90%")).toBeTruthy();
    expect(screen.getAllByText("No ceiling")).toHaveLength(2);
    expect(document.getElementById("model-accounts")!.dataset.section).toBe("Model accounts");
    expect(screen.getByRole("link", { name: "The Dev Squad Ltd › Settings" }).getAttribute("href")).toBe("/c/dev-squad/settings#model-accounts");
    await expectAccessible(document.body, "PoolCard product");
    // A pool of its own starts as a copy of the client's.
    await act(async () => fireEvent.click(radios[1]));
    expect(mutate).toHaveBeenLastCalledWith("/api/pools?scope=product%3Ap1", expect.objectContaining({
      body: { members: [{ accountId: "a-ds", stopAt: 90 }, { accountId: "a-lh2", stopAt: 100 }, { accountId: "a-lh1", stopAt: 100 }] },
    }));
  });

  it("says where its own pool isn't in effect, and New work names the client's pick", () => {
    pools = {
      "product:p1": pool({ own: true, inEffect: false, whyNot: "the client's cell sends every session through one account", members: [lh1] }),
      "client:c1": pool({}),
    };
    render(product());
    expect(screen.getByText("Not in use yet: in The Dev Squad Ltd's cell, products share the client's pool.")).toBeTruthy();
    expect(screen.getByText("New work goes to LH (1).")).toBeTruthy();
    expect(screen.queryByText("In use")).toBeNull();
  });
});

describe("All clients' Default pool (board 4)", () => {
  it("has no Same as, and a paid member has Budgets… in place of Stop at", async () => {
    pools = { all: pool({ members: [lh2, api], pick: { accountId: "a-api", name: "Dev Squad API", backAt: null } }) };
    render(<PoolCard level={{ kind: "all" }} name="All clients" accountsHref="/settings#model-accounts" />);
    expect(screen.getByText("Default pool · 2")).toBeTruthy();
    expect(screen.queryByRole("radio")).toBeNull();
    expect(screen.getByText("New work goes to Dev Squad API.")).toBeTruthy();
    expect(screen.getAllByRole("spinbutton")).toHaveLength(1);
    expect(screen.getByRole("button", { name: "Budgets…" })).toBeTruthy();
    expect(screen.getByText("$12.40")).toBeTruthy();
    expect(screen.getByText(/of the \$40 daily budget/)).toBeTruthy();
    await expectAccessible(document.body, "PoolCard all");
  });
});

describe("a week figure beside its threshold (AFK-2068)", () => {
  it("reads 89% at 89.6% beside Stop at 90 with no pill, and 99% at 99.6% not out of usage", () => {
    pools = {
      "client:c1": pool({
        members: [
          member({ accountId: "a-ds", name: "Dev Squad Ltd", stopAt: 90, week: { percent: 89.6, resetsAt: at(DAY) } }),
          member({ accountId: "a-lh1", name: "LH (1)", week: { percent: 99.6, resetsAt: at(2 * DAY) } }),
        ],
        pick: { accountId: "a-ds", name: "Dev Squad Ltd", backAt: null },
      }),
      all: pool({ members: [lh2] }),
    };
    render(client());
    const rows = screen.getAllByRole("listitem");
    expect(within(rows[0]).getByText("89%")).toBeTruthy();
    expect(within(rows[0]).queryByText(/At ceiling/)).toBeNull();
    expect(within(rows[1]).getByText("99%")).toBeTruthy();
    expect(within(rows[1]).queryByText(/Out of usage/)).toBeNull();
  });
});

/* AFK-6742: a Kiro seat's member row reads its month of credits as a week is read. */
describe("a Kiro seat in a pool", () => {
  const seat = member({
    accountId: "a-kiro",
    name: "Studio seat",
    provider: "kiro",
    week: { percent: 30, resetsAt: at(20 * DAY), startsAt: at(-10 * DAY) },
  });

  it("names it Kiro, with its share of the month's credits, its pace through the month and its reset", async () => {
    pools = { "client:c1": pool({ members: [seat], pick: { accountId: "a-kiro", name: "Studio seat", backAt: null } }) };
    render(client());
    const row = screen.getByText("Studio seat").closest("li")!;
    expect(within(row).getByText("Kiro")).toBeTruthy();
    expect(within(row).getByText(/of the month's credits · pace 33% · resets /)).toBeTruthy();
    await expectAccessible(document.body, "PoolCard");
  });

  it("reads a seat with no cap as its credits used this month and its reset, never 0% (AFK-7193)", async () => {
    const open = member({ accountId: "a-open", name: "Open seat", provider: "kiro", week: { percent: 0, resetsAt: at(20 * DAY), startsAt: at(-10 * DAY) } });
    pools = { "client:c1": pool({ members: [open], pick: { accountId: "a-open", name: "Open seat", backAt: null } }) };
    render(client());
    const row = screen.getByText("Open seat").closest("li")!;
    expect(within(row).getByText("32.3 credits used")).toBeTruthy();
    expect(within(row).getByText(/^this month · no cap · resets /)).toBeTruthy();
    // Its figures hold no share; the Stop at field beside them is the pool's own, as on any Kiro seat.
    expect(within(row).getByText("32.3 credits used").parentElement!.textContent).not.toMatch(/%/);
    await expectAccessible(document.body, "PoolCard");
  });

  it("says a seat held at 100% is out of credits until the month resets", () => {
    const full = { ...seat, week: { ...seat.week!, percent: 100 }, passed: { kind: "week", why: "Studio seat's credits are used up until Tue 1 Dec 00:00", until: at(20 * DAY), credits: true as const } };
    pools = { "client:c1": pool({ members: [full], pick: { accountId: null, name: null, backAt: at(20 * DAY) } }) };
    render(client());
    expect(screen.getByText(/^Out of credits until /)).toBeTruthy();
  });

  it("says a seat its cloud lock holds is held, in the lock's own words, never out of credits (AFK-10848)", () => {
    const lock = "Studio seat's Kiro organization locks steering in Kiro's cloud config, so afk can't give this session its briefing, and stopped it.";
    const locked = { ...seat, passed: { kind: "usage", why: lock, until: at(1 * DAY) } };
    pools = { "client:c1": pool({ members: [locked, lh1] }) };
    render(client());
    const row = screen.getByText("Studio seat").closest("li")!;
    expect(within(row).getByText("Held")).toBeTruthy();
    expect(within(row).getByText(lock)).toBeTruthy();
    expect(screen.queryByText(/Out of credits|credits are used up/)).toBeNull();
    // The New work line passes it over in the same words.
    expect(screen.getByText("New work goes to LH (1).").parentElement!.textContent).toContain(lock.replace(/\.$/, ""));
  });

  it("says a seat at its ceiling waits until its credits reset, and a subscription until the week resets (AFK-10677)", () => {
    const capped = { ...seat, stopAt: 98, week: { ...seat.week!, percent: 98 }, passed: { kind: "ceiling", why: "Studio seat is at its ceiling", until: at(20 * DAY) } };
    pools = { "client:c1": pool({ members: [capped, devSquad, lh1] }) };
    render(client());
    expect(screen.getByText(/Studio seat is at its ceiling until its credits reset on .* and Dev Squad Ltd is at its ceiling until the week resets /)).toBeTruthy();
  });

  it("names a seat's Stop at by the month's credits, and a subscription's by the week (AFK-6839)", () => {
    pools = { "client:c1": pool({ members: [seat, lh1], pick: { accountId: "a-kiro", name: "Studio seat", backAt: null } }) };
    render(client());
    expect(screen.getByRole("spinbutton", { name: "Stop at, percent of the month's credits, for Studio seat" })).toBeTruthy();
    expect(screen.getByRole("spinbutton", { name: "Stop at, percent of the week, for LH (1)" })).toBeTruthy();
  });

  it("says in the foot that the account whose usage resets soonest leads, at a pool of its own and at All clients (AFK-6839)", () => {
    pools = { "client:c1": pool({ members: [seat, lh1], pick: { accountId: "a-kiro", name: "Studio seat", backAt: null } }) };
    render(client());
    expect(screen.getByText(/start on the account whose usage resets soonest where the sessions already running there leave room for them, and on the next account otherwise; where none has room, afk starts no Do until one does\./)).toBeTruthy();
    cleanup();
    pools = { all: pool({ members: [seat, lh1, api], pick: { accountId: "a-kiro", name: "Studio seat", backAt: null } }) };
    render(<PoolCard level={{ kind: "all" }} name="All clients" accountsHref="/settings#model-accounts" />);
    expect(
      screen.getByText(/Subscriptions and Kiro seats come first, the one whose usage resets soonest leading where the sessions already running on it leave room; a paid account is used only while no subscription or seat here is under its ceiling, and stops once it reaches a budget\./),
    ).toBeTruthy();
  });
});

describe("the holder warnings before the holds read answers (AFK-8506)", () => {
  const globex = member({ accountId: "a-sp", name: "Globex Ltd" });
  const HELD = /Globex Ltd is held by Example Member/;

  it("draws the warning once the read answers", () => {
    pools = { "client:c1": pool({ members: [globex, lh1] }) };
    render(client());
    expect(screen.getByText(HELD)).toBeTruthy();
    expect(screen.queryByText("Loading…")).toBeNull();
  });

  it("reads Loading… once for the card while the read is held, and no warning", async () => {
    holdsRead = "held";
    pools = { "client:c1": pool({ members: [globex, lh1] }), all: pool({ members: [lh2] }) };
    render(client());
    expect(screen.getAllByText("Loading…")).toHaveLength(1);
    expect(screen.queryByText(HELD)).toBeNull();
    // The menu's choices claim no holder either; the card's line beside its trigger says why.
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Add an account" })));
    await screen.findAllByRole("menuitem");
    expect(screen.queryByText(HELD)).toBeNull();
    expect(screen.getAllByText("Loading…")).toHaveLength(1);
  });

  it("says the read failed in the shared line, muted, once for the card", async () => {
    holdsRead = "failed";
    pools = { "client:c1": pool({ members: [globex, lh1] }), all: pool({ members: [lh2] }) };
    render(client());
    const line = screen.getByRole("status");
    expect(line.textContent).toBe("Who holds these accounts couldn't be read. afk couldn't be reached.");
    expect(line.className).toContain("text-muted-foreground");
    expect(screen.queryByText(HELD)).toBeNull();
    expect(screen.queryByText("Loading…")).toBeNull();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Add an account" })));
    const items = await screen.findAllByRole("menuitem");
    expect(items.some((i) => i.textContent?.includes("couldn't be read"))).toBe(false);
    expect(screen.getAllByRole("status")).toHaveLength(1);
    await expectAccessible(document.body, "PoolCard holds failed");
  });
});

// AFK-8508: what the status alone says (a choice's week or budget, whether a seat has a cap) reads
// Loading… until it answers, the shared line where it failed, and is left out for a reader it sends none.
describe("the pool before the status answers", () => {
  const open = member({ accountId: "a-open", name: "Open seat", provider: "kiro", week: { percent: 0, resetsAt: at(20 * DAY), startsAt: at(-10 * DAY) } });
  const clientAdmin = { all: null, clients: { c1: "admin" as const }, products: {} };
  const withFailure = (failure: string | null, node: React.ReactNode, sight?: typeof clientAdmin) => (
    <SightProvider sight={sight ?? { all: "admin", clients: {}, products: {} }}>
      <StatusFailureContext.Provider value={failure}>{node}</StatusFailureContext.Provider>
    </SightProvider>
  );
  const menu = async () => {
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Add an account" })));
    return screen.findAllByRole("menuitem");
  };

  it("reads each Add an account choice's figure as Loading…, never No daily budget or No reading yet, while it is held", async () => {
    status = null;
    pools = { "client:c1": pool({}), all: pool({ members: [lh2] }) };
    render(client());
    const items = await menu();
    expect(items.map((i) => i.textContent)).toEqual([
      expect.stringMatching(/^Globex Ltd · Claude subscriptionLoading…Globex Ltd is held/),
      "Dev Squad API · Anthropic API keyLoading…",
    ]);
    expect(screen.queryByText(/No daily budget|No reading yet/)).toBeNull();
  });

  it("says once, beside the choices, that the status couldn't be read where its first read failed", async () => {
    status = null;
    pools = { "client:c1": pool({}), all: pool({ members: [lh2] }) };
    render(withFailure("afk didn't answer.", client()));
    const items = await menu();
    const line = screen.getByRole("status");
    expect(line.textContent).toBe("afk's status couldn't be read. afk didn't answer.");
    expect(line.className).toContain("text-muted-foreground");
    expect(items.some((i) => i.contains(line))).toBe(false);
    expect(screen.queryByText(/No daily budget|No reading yet|Loading…/)).toBeNull();
  });

  it("reads a Kiro seat at 0 as Loading…, never 0% of the month's credits, until the status says whether it has a cap", async () => {
    status = null;
    pools = { "client:c1": pool({ members: [open], pick: { accountId: "a-open", name: "Open seat", backAt: null } }) };
    render(client());
    const row = screen.getByText("Open seat").closest("li")!;
    expect(within(row).getByText("Loading…")).toBeTruthy();
    expect(row.textContent).not.toMatch(/0%|of the month's credits/);
  });

  it("says the status couldn't be read in a Kiro seat's figure where its first read failed", () => {
    status = null;
    pools = { "client:c1": pool({ members: [open], pick: { accountId: "a-open", name: "Open seat", backAt: null } }) };
    render(withFailure("afk didn't answer.", client()));
    const row = screen.getByText("Open seat").closest("li")!;
    const line = within(row).getByRole("status");
    expect(line.textContent).toBe("afk's status couldn't be read. afk didn't answer.");
    expect(line.className).toContain("text-muted-foreground");
  });

  it("claims no budget, reading or 0% for a client's Admin, whom the status sends none, and says who sees a seat's credits", async () => {
    status = { limits: [], budgets: [] };
    pools = { "client:c1": pool({ members: [open, lh1], pick: { accountId: "a-lh1", name: "LH (1)", backAt: null } }) };
    render(withFailure(null, client(), clientAdmin));
    const row = screen.getByText("Open seat").closest("li")!;
    expect(row.textContent).not.toMatch(/0%/);
    expect(within(row).getByText("The month's credits show only to an Admin at All clients.")).toBeTruthy();
    const items = await menu();
    expect(items.map((i) => i.textContent)).toEqual([
      "Dev Squad Ltd · Claude subscription",
      "LH (2) · Claude subscription",
      expect.stringMatching(/^Globex Ltd · Claude subscriptionGlobex Ltd is held/),
      "Dev Squad API · Anthropic API key",
    ]);
    expect(screen.queryByText(/No daily budget|No reading yet|No budgets set|Loading…/)).toBeNull();
  });
});

// AFK-9161. Same as …'s members are drawn only where the parent's pool
// reads; a first read that failed says so beside the choice, never in it.
describe("Same as … where the parent's pool couldn't be read (AFK-9161)", () => {
  const failure = "afk didn't answer in time (HTTP 504).";

  it("says the default pool couldn't be read beside Same as All clients, outside its label, at a client", async () => {
    poolsFailed = { all: failure };
    pools = { "client:c1": pool({ own: false }) };
    render(client());
    const [same] = screen.getAllByRole("radio") as HTMLInputElement[];
    const label = same.closest("label")!;
    expect(label.textContent).toBe("Same as All clients");
    const line = screen.getByRole("status");
    expect(line.classList).toContain("text-muted-foreground");
    expect(line.textContent).toBe(`The default pool couldn't be read. ${failure}`);
    expect(line.closest("label")).toBeNull();
    expect(screen.getByRole("radiogroup").contains(line)).toBe(true);
    await expectAccessible(document.body, "PoolCard parent failed");
  });

  it("names the client's pool at a product whose parent is a client", () => {
    poolsFailed = { "client:c1": failure };
    pools = { "product:p1": pool({ own: false }) };
    render(product());
    const line = screen.getByRole("status");
    expect(line.textContent).toBe(`The Dev Squad Ltd's pool couldn't be read. ${failure}`);
    expect(line.closest("label")).toBeNull();
    expect((screen.getAllByRole("radio")[0] as HTMLInputElement).closest("label")!.textContent).toBe("Same as The Dev Squad Ltd");
  });

  it("says nothing beside Same as … while the parent's pool is held", () => {
    pools = { "client:c1": pool({ own: false }) };
    render(client());
    expect((screen.getAllByRole("radio")[0] as HTMLInputElement).closest("label")!.textContent).toBe("Same as All clients");
    expect(screen.queryByRole("status")).toBeNull();
  });
});

describe("room kept for the sessions running on each account (AFK-12491)", () => {
  // LH (1) leads by the order, its room kept for 42 running sessions; LH (3) takes a new Do of size M.
  const kept = member({ accountId: "a-lh1", name: "LH (1)", running: 42 });
  const lh3 = member({ accountId: "a-lh3", name: "LH (3)", week: { percent: 20, resetsAt: at(6 * DAY) } });

  it("names the account a new Do of size M goes to, says why the one ahead is passed over, and pills it with its running sessions, never Held", async () => {
    pools = { "client:c1": pool({ members: [kept, lh3], room: { size: "M", accountId: "a-lh3", name: "LH (3)" } }) };
    render(client());
    const line = screen.getByText("A new Do of size M goes to LH (3).");
    expect(line.parentElement!.textContent).toContain("LH (1)'s room left is kept for the 42 sessions running on it, so only smaller work starts there.");
    const rows = screen.getAllByRole("listitem");
    expect(within(rows[0]).getByText("42 running")).toBeTruthy();
    expect(within(rows[0]).queryByText("Held")).toBeNull();
    // No line in peach on its row: nothing waits on it, and nothing is wrong.
    expect(rows[0].querySelector(".text-warning")).toBeNull();
    expect(within(rows[1]).getByText("In use")).toBeTruthy();
    await expectAccessible(document.body, "PoolCard with room kept");
  });

  it("says afk starts no Do of size M where no account fits one, and that smaller work still starts", () => {
    pools = { "client:c1": pool({ members: [kept, { ...lh3, running: 7 }], room: { size: "M", accountId: null, name: null } }) };
    render(client());
    const line = screen.getByText("No account here has room for a new Do of size M, so afk starts none until one has.");
    expect(line.parentElement!.textContent).toContain("Smaller work still starts.");
    expect(line.parentElement!.textContent).toContain("LH (3)'s room left is kept for the 7 sessions running on it");
  });

  it("names where a new Do of size M goes wherever that isn't the pick, so the line and the In use pill agree, a member with nobody running on it passed over too", () => {
    // LH (1) a fraction of a point under its ceiling: it fails the fit with nobody running on it.
    pools = { "client:c1": pool({ members: [member({ accountId: "a-lh1", name: "LH (1)" }), lh3], room: { size: "M", accountId: "a-lh3", name: "LH (3)" } }) };
    render(client());
    expect(screen.getByText("A new Do of size M goes to LH (3).")).toBeTruthy();
    expect(screen.queryByText("New work goes to LH (1).")).toBeNull();
    const rows = screen.getAllByRole("listitem");
    expect(within(rows[1]).getByText("In use")).toBeTruthy();
    expect(within(rows[0]).queryByText("In use")).toBeNull();
  });

  it("reads as today where no member ahead is passed over for its running sessions, or with no reading", () => {
    pools = { "client:c1": pool({ room: { size: "M", accountId: "a-lh1", name: "LH (1)" } }) };
    render(client());
    expect(screen.getByText("New work goes to LH (1).")).toBeTruthy();
    cleanup();
    pools = { "client:c1": pool({ room: null }) };
    render(client());
    expect(screen.getByText("New work goes to LH (1).")).toBeTruthy();
  });
});
