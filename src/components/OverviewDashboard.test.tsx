// @vitest-environment jsdom
//
// Overview's dashboard (AFK-981): the three bands draw AFK-979's read, every
// tile links its page at the scope, Needs you holds two links whose parts
// add up to the figure, Worth a look says "All quiet" with nothing off normal,
// and a condition's row says where it is dealt with — down the page on a
// product's own Overview.

import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { format } from "date-fns/format";
import type { LookItem, OverviewRead } from "@/lib/domain/delivery-chains";
import { ALL, type Scope } from "@/lib/scope";
import { OverviewBands, holdLine, lookRow as drawRow, weekUsd, workingLine, yardsticks } from "./OverviewDashboard";
import { expectAccessible } from "./test-a11y";

afterEach(cleanup);

const lookRow = (item: LookItem, scope: Scope) => drawRow(item, scope)!;

const client: Scope = { kind: "client", id: "c1", slug: "acme", name: "Acme Limited" };
const product: Scope = {
  kind: "product",
  id: "p1",
  slug: "shop",
  name: "shop",
  clientId: "c1",
  clientName: "Acme Limited",
};

function read(over: Partial<OverviewRead> = {}): OverviewRead {
  return {
    scope: { kind: "all" },
    now: {
      needsYou: {
        count: 4,
        kinds: [
          { kind: "question", count: 3 },
          { kind: "stuck", count: 1 },
        ],
        oldestAt: new Date(Date.now() - 3 * 3600_000).toISOString(),
        explorations: 2,
      },
      working: { sessions: 5, live: 3, cap: 6, since: new Date(Date.now() - 41 * 60_000).toISOString() },
      ready: { count: 19, held: [{ kind: "account", count: 19, accountId: "a", accountName: "Acme Limited", resetsAt: null }], next: null, runOut: null },
      landedToday: {
        since: new Date().toISOString(),
        landings: 7,
        deliveries: 2,
        last: { kind: "landing", ref: "SHOP-12", productId: "p1", repo: "app", at: new Date(Date.now() - 12 * 60_000).toISOString() },
      },
    },
    week: {
      computedAt: new Date().toISOString(),
      mondays: ["a", "b", "c", "d", "e", "f"],
      handsOff: [0, 0, 0, 0, 10, 10].map((ended, i) => ({ ended, handsOff: i === 5 ? 9 : 8 })),
      leadTime: [null, null, null, null, 3600_000 * 10, 3600_000 * 33].map((ms) => ({ ms, count: 4 })),
      startToClose: [null, null, null, null, 60_000 * 44, 60_000 * 54].map((ms) => ({ ms, count: 4 })),
      costPerDone: [null, null, null, null, 7.5, 7.1].map((usd) => ({ usd, count: 4 })),
      spend: null,
    },
    worthALook: [],
    below: { kind: "clients", clients: [] },
    ...over,
  };
}

describe("OverviewBands", () => {
  /* AFK-1983's Verify, F1 (rule 2.5): a kind a later release counts reads as items. */
  it("counts a kind it doesn't know as items rather than throwing", () => {
    const later = read();
    later.now.needsYou.kinds = [...later.now.needsYou.kinds, { kind: "later-kind" as never, count: 2 }];
    render(<OverviewBands scope={client} read={later} />);
    expect(document.body.textContent).toContain("2 items");
  });

  it("reads as accessible to axe: names, roles and labels (Q8)", async () => {
    render(<OverviewBands scope={client} read={read()} />);
    await expectAccessible(document.body, "OverviewDashboard");
  });

  /* AFK-2089: alone on its line the link is a control, 44pt below lg; after an Inbox kind it is a link in words. */
  it("grows Needs you's link to Explorations only where it is its line by itself", () => {
    const alone = read();
    alone.now.needsYou.kinds = [];
    const { unmount } = render(<OverviewBands scope={client} read={alone} />);
    const link = () => within(screen.getByRole("region", { name: "Needs you" })).getAllByRole("link")[1];
    expect(link().className).toContain("min-h-11");
    unmount();
    render(<OverviewBands scope={client} read={read()} />);
    expect(link().className).not.toContain("min-h-11");
  });

  // AFK-10638: a subscription's reset to use counts by its own kind's words.
  it("counts resets to use by their own words", () => {
    const resets = read();
    resets.now.needsYou.kinds = [
      { kind: "reset", count: 1 },
      { kind: "limit", count: 2 },
    ];
    render(<OverviewBands scope={client} read={resets} />);
    expect(screen.getByRole("region", { name: "Needs you" }).textContent).toContain("1 reset to use · 2 accounts out of usage");
    cleanup();
    resets.now.needsYou.kinds = [{ kind: "reset", count: 2 }];
    render(<OverviewBands scope={client} read={resets} />);
    expect(screen.getByRole("region", { name: "Needs you" }).textContent).toContain("2 resets to use");
  });

  it("links each Now tile to its page at the scope, and Needs you's line to Explorations", () => {
    render(<OverviewBands scope={client} read={read()} />);
    const needs = screen.getByRole("region", { name: "Needs you" });
    const links = within(needs).getAllByRole("link");
    expect(links.map((a) => a.getAttribute("href"))).toEqual(["/c/acme/inbox", "/c/acme/explorations"]);
    expect(needs.textContent).toContain("3 questions · 1 stuck, and 2 explorations wait on your turn.");
    expect(within(screen.getByRole("region", { name: "Working" })).getByRole("link").getAttribute("href")).toBe(
      "/c/acme/activity",
    );
    // Up next opens Activity at the scope, where its column is (AFK-3593).
    expect(within(screen.getByRole("region", { name: "Up next" })).getByRole("link").getAttribute("href")).toBe(
      "/c/acme/activity",
    );
    expect(screen.getByRole("region", { name: "Up next" }).textContent).toContain(
      "19 held until Acme Limited's week resets.",
    );
    expect(screen.getByRole("region", { name: "Landed today" }).textContent).toContain(
      "And 2 deliveries. The last, SHOP-12, landed 12 minutes ago.",
    );
  });

  it("counts a kick-off as one, never as a demo (AFK-3733)", () => {
    const one = read();
    one.now.needsYou.kinds = [{ kind: "demo", count: 1 }];
    const { unmount } = render(<OverviewBands scope={ALL} read={one} />);
    const tile = () => screen.getByRole("region", { name: "Needs you" }).textContent;
    expect(tile()).toContain("1 kick-off,");
    expect(tile()).not.toContain("demo");
    unmount();
    const two = read();
    two.now.needsYou.kinds = [{ kind: "demo", count: 2 }];
    render(<OverviewBands scope={ALL} read={two} />);
    expect(tile()).toContain("2 kick-offs");
  });

  it("counts journeys as journeys to accept, never as changed (AFK-3732)", () => {
    const one = read();
    one.now.needsYou.kinds = [{ kind: "journey", count: 1 }];
    const { unmount } = render(<OverviewBands scope={ALL} read={one} />);
    const tile = () => screen.getByRole("region", { name: "Needs you" }).textContent;
    expect(tile()).toContain("1 journey to accept");
    expect(tile()).not.toContain("changed");
    unmount();
    const two = read();
    two.now.needsYou.kinds = [{ kind: "journey", count: 2 }];
    render(<OverviewBands scope={ALL} read={two} />);
    expect(tile()).toContain("2 journeys to accept");
  });

  it("counts every working session, with the Do slots beneath (AFK-1274)", () => {
    render(<OverviewBands scope={ALL} read={read()} />);
    const tile = screen.getByRole("region", { name: "Working" });
    expect(tile.textContent).toContain("5");
    expect(tile.textContent).toContain("3 of 6 Do slots");
  });

  it("gives the Do sessions alone beneath Working at a client, with no cap", () => {
    const r = read();
    render(<OverviewBands scope={client} read={{ ...r, now: { ...r.now, working: { ...r.now.working, cap: null } } }} />);
    expect(screen.getByRole("region", { name: "Working" }).textContent).toContain("3 Do sessions");
  });

  it('says "All quiet" with nothing off normal', () => {
    render(<OverviewBands scope={ALL} read={read()} />);
    expect(screen.getByRole("region", { name: "Worth a look" }).textContent).toContain("All quiet.");
  });

  it("puts a product's spend since its window started beside its ceiling, each its own reading, linking Spend (AFK-3212)", () => {
    const r = read();
    // Begun on today's weekday a week back, an hour short of its reset: a weekday alone would read as today.
    const starts = new Date(Date.now() - 7 * 86400_000 + 3600_000);
    r.week.spend = {
      windows: [{ startsAt: starts.toISOString(), resetsAt: new Date(starts.getTime() + 7 * 86400_000).toISOString(), usd: 412 }],
      ceiling: { capUsd: 500, readingUsd: 398.5 },
    };
    render(<OverviewBands scope={product} read={r} />);
    const week = screen.getByRole("region", { name: "This week" });
    const since = format(starts, "EEE d MMM, HH:mm");
    expect(since).toMatch(/^\w{3} \d{1,2} \w{3}, \d{2}:\d{2}$/);
    expect(week.textContent).toContain(`$412.00 spent since ${since} · $398.50 of a $500 ceiling, last 7 days`);
    expect(within(week).getByRole("link", { name: "Spend" }).getAttribute("href")).toBe("/p/shop/spend");
  });

  it("says when a paid account's or a seat's month began, at the product and in a row, as a week's start (AFK-5269)", () => {
    const r = read();
    // A month that began at local midnight, as a London month does on a board in London.
    const starts = new Date(2026, 10, 1);
    r.week.spend = { windows: [{ startsAt: starts.toISOString(), resetsAt: new Date(2026, 11, 1).toISOString(), usd: 12.5 }], ceiling: null };
    render(<OverviewBands scope={product} read={r} />);
    expect(screen.getByRole("region", { name: "This week" }).textContent).toContain("$12.50 spent since Sun 1 Nov, 00:00 · no ceiling set");
    cleanup();
    render(<p>{weekUsd(12.5, starts.toISOString())}</p>);
    expect(screen.getByText("since 1 Nov").parentElement?.textContent).toBe("$12.50since 1 Nov");
  });

  it("reads nothing spent at a product and a dash in a row where the account has neither a window nor a month (AFK-5269)", () => {
    const r = read();
    r.week.spend = { windows: [], ceiling: null };
    render(<OverviewBands scope={product} read={r} />);
    expect(screen.getByRole("region", { name: "This week" }).textContent).toContain("Nothing spent yet · no ceiling set");
    cleanup();
    render(<p>{weekUsd(null, null)}</p>);
    expect(screen.getByText("—")).toBeTruthy();
  });

  it("draws This week's four tiles on a desk and four rows on a phone, Start to close third and linking to Speed (AFK-2374)", async () => {
    render(<OverviewBands scope={product} read={read()} />);
    const week = screen.getByRole("region", { name: "This week" });
    const tiles = within(week).getAllByRole("heading", { level: 3 }).map((h) => h.textContent);
    expect(tiles).toEqual(["Hands-off", "Lead time", "Start to close", "Cost per done todo"]);
    const [desk, phone] = within(week).getAllByRole("link", { name: /Start to close/ });
    for (const link of [desk, phone]) {
      expect(link.getAttribute("href")).toBe("/p/shop/metrics#speed");
      expect(link.textContent).toContain("54 min");
    }
    expect(desk.textContent).toContain("Up from 44 min last week");
    expect(desk.textContent).toContain("Median from the first Do to done, over 4 todos.");
    expect(phone.textContent).toContain("Up from 44 min");
    // The phone's rows are the same four, in the same order.
    const rows = within(within(week).getByRole("list")).getAllByRole("listitem").map((li) => li.querySelector(".text-base")?.textContent);
    expect(rows).toEqual(["Hands-off", "Lead time", "Start to close", "Cost per done todo"]);
    // The other three still open Metrics at its top.
    expect(within(week).getAllByRole("link", { name: /Lead time/ })[0].getAttribute("href")).toBe("/p/shop/metrics");
    await expectAccessible(week, "OverviewDashboard This week");
  });

  it("words Start to close as Speed's tile does: under a minute, and level where both weeks read alike", () => {
    const r = read();
    const weeks = (a: number, b: number) => r.week.startToClose.map((w, i) => ({ ...w, ms: i === 4 ? a : i === 5 ? b : null }));
    r.week.startToClose = weeks(40_000, 20_000);
    expect(yardsticks(r.week)[2]).toMatchObject({ value: "<\u00a01\u00a0min", move: { long: "Level with last week", short: "Level", better: null } });
    r.week.startToClose = weeks(54 * 60_000 + 10_000, 54 * 60_000 - 10_000);
    expect(yardsticks(r.week)[2].move).toMatchObject({ long: "Level with last week", better: null });
    r.week.startToClose = weeks(30_000, 90 * 60_000);
    expect(yardsticks(r.week)[2]).toMatchObject({ value: "1.5 h", move: { long: "Up from <\u00a01\u00a0min last week", better: false } });
  });

  it("says when no todo with a Do was done this week", () => {
    const r = read();
    r.week.startToClose = r.week.startToClose.map(() => ({ ms: null, count: 0 }));
    const span = yardsticks(r.week)[2];
    expect(span).toMatchObject({ value: "—", move: null, detail: "No todo with a Do was done this week." });
  });

  it("draws a condition with its link", () => {
    const item: LookItem = {
      kind: "delivery",
      key: "delivery:d1",
      since: new Date(Date.now() - 2 * 3600_000).toISOString(),
      href: "/p/shop",
      productId: "p1",
      productName: "shop",
      target: "stg",
      version: "3f2a91c",
    };
    render(<OverviewBands scope={client} read={read({ worthALook: [item] })} />);
    const look = screen.getByRole("region", { name: "Worth a look" });
    const link = within(look).getByRole("link");
    expect(link.getAttribute("href")).toBe("/p/shop");
    expect(link.textContent).toContain("shop's last delivery to stg failed.");
    expect(link.textContent).toContain("2 hours ago");
  });
});

describe("a Kiro seat worth a look (AFK-6742)", () => {
  it("says how much of the month's credits the seat has used", () => {
    const item: LookItem = { kind: "account", key: "account:k1", since: null, href: "/settings#model-accounts", accountId: "k1", accountName: "Studio seat", percent: 96.2, resetsAt: new Date(Date.now() + 5 * 86_400_000).toISOString(), held: 0, credits: true };
    render(<OverviewBands scope={client} read={read({ worthALook: [item] })} />);
    const look = screen.getByRole("region", { name: "Worth a look" });
    expect(look.textContent).toContain("Studio seat's Kiro seat has used 96% of the month's credits.");
  });

  it("names a subscription's week as the Claude subscription's, labelled Model accounts (AFK-8560)", () => {
    const item: LookItem = { kind: "account", key: "account:s1", since: null, href: "/settings#model-accounts", accountId: "s1", accountName: "LH", percent: 91.4, resetsAt: new Date(Date.now() + 2 * 86_400_000).toISOString(), held: 0 };
    render(<OverviewBands scope={client} read={read({ worthALook: [item] })} />);
    const look = screen.getByRole("region", { name: "Worth a look" });
    expect(look.textContent).toContain("LH's Claude subscription has used 91% of the week.");
    expect(look.textContent).not.toContain("Claude account");
  });
});

describe("lookRow", () => {
  const delivery: LookItem = {
    kind: "delivery",
    key: "delivery:d1",
    since: null,
    href: "/p/shop",
    productId: "p1",
    productName: "shop",
    target: "hub",
    version: "abc",
  };

  it("goes to Releases from the product's own Overview", () => {
    expect(lookRow(delivery, product)).toMatchObject({
      text: "The last delivery to hub failed.",
      href: "/p/shop/releases",
      label: "Releases",
    });
  });

  it("names the product and goes to it from above", () => {
    expect(lookRow(delivery, client)).toMatchObject({
      text: "shop's last delivery to hub failed.",
      href: "/p/shop",
      label: "shop",
    });
  });
});

// Every reading's finding is one shape, drawn by the row the server words
// (AFK-2562, AFK-2685): its words are tested beside them, in finding-words.test.ts.
describe("lookRow for a told-once finding", () => {
  const finding: Extract<LookItem, { kind: "finding" }> = {
    kind: "finding",
    reading: "board",
    key: "board:mentions>400",
    since: null,
    href: "/p/afk/tech-lead",
    productId: "p1",
    productName: "afk",
    owner: "tech_lead",
    row: { text: "The board is bigger than the size afk's route budgets measure: 412 mentions of one todo against 400.", label: "Tech lead" },
  };

  it("draws its row, linking where it is dealt with, at any scope", () => {
    for (const scope of [product, client, ALL]) {
      expect(lookRow(finding, scope)).toEqual({ text: finding.row.text, when: null, href: "/p/afk/tech-lead", label: "Tech lead" });
    }
  });

  it("draws a kind a later release added by its row, and nothing where it carries none", () => {
    const later = { kind: "later", key: "later:1", since: null, href: "/p/afk", row: { text: "Something new.", label: "afk" } } as unknown as LookItem;
    expect(drawRow(later, client)).toEqual({ text: "Something new.", when: null, href: "/p/afk", label: "afk" });
    expect(drawRow({ kind: "later", key: "later:2", since: null, href: "/p/afk" } as unknown as LookItem, client)).toBeNull();
  });
});

describe("yardsticks", () => {
  it("words each move on last week, toned by which way is better", () => {
    const [hands, lead, span, cost] = yardsticks(read().week);
    expect(span).toMatchObject({ label: "Start to close", value: "54 min", move: { long: "Up from 44 min last week", short: "Up from 44 min", better: false } });
    expect(span.detail).toBe("Median from the first Do to done, over 4 todos.");
    expect(hands).toMatchObject({ value: "90%", move: { long: "Up 10 points on last week", better: true } });
    expect(lead).toMatchObject({ value: "33 h", move: { long: "Up from 10 h last week", short: "Up from 10 h", better: false } });
    expect(cost.value).toBe("$7.10");
    expect(cost.move).toMatchObject({ better: true });
    expect(cost.move?.long).toMatch(/^Down \$0\.40 on last week$/);
  });

  it("words Lead time as Start to close beside it, days and hours past 48 hours (AFK-3734)", () => {
    const r = read();
    const weeks = (a: number, b: number) => r.week.leadTime.map((w, i) => ({ ...w, ms: i === 4 ? a : i === 5 ? b : null }));
    r.week.leadTime = weeks(20_000, 40_000);
    expect(yardsticks(r.week)[1]).toMatchObject({ value: "<\u00a01\u00a0min", move: { short: "Level", better: null } });
    r.week.leadTime = weeks(40 * 60_000, (6 * 24 + 12) * 3600_000);
    expect(yardsticks(r.week)[1]).toMatchObject({
      value: "6\u00a0d 12\u00a0h",
      move: { long: "Up from 40 min last week", short: "Up from 40 min", better: false },
    });
  });
});

describe("holdLine", () => {
  it("names the cell at its ceiling, or paused (AFK-1188)", () => {
    expect(holdLine({ kind: "cap", count: 3, live: 2, cap: 2, cell: "M5" })).toBe("3 held while all 2 of M5's Do slots are in use.");
    expect(holdLine({ kind: "paused", count: 3, cell: "M5" })).toBe("3 held while M5 is paused.");
  });

  it("says a cell placed by Kubernetes holds new Dos for room as a queued card says it (AFK-4037)", () => {
    expect(holdLine({ kind: "room", count: 2, cell: "Local cell", ahead: 3 })).toBe("2 held: waiting for room in Local cell, 3 ahead.");
  });

  it("says room kept on a pool's accounts in R's words, and that smaller work still starts (AFK-12491)", () => {
    const line = "the room left on Acme's accounts is kept for the sessions running there";
    expect(holdLine({ kind: "room-kept", count: 2, line })).toBe(`2 held: ${line}. Smaller work still starts.`);
  });

  it("says a ceiling of 0 as the Held pill does (AFK-1111)", () => {
    expect(holdLine({ kind: "no-room", count: 3, cell: "Laurences-MBP" })).toBe("Nothing can start on Laurences-MBP: its ceiling is 0.");
  });

  it("says why a product's pace holds its next start (AFK-1266)", () => {
    const afk = { productId: "p1", name: "afk", line: "the last 7 days spent $840, a week at $120 a day" };
    expect(holdLine({ kind: "pace", count: 4, products: [afk] })).toBe("4 held by afk's pace: the last 7 days spent $840, a week at $120 a day.");
    expect(holdLine({ kind: "pace", count: 6, products: [afk, { productId: "p2", name: "Shop", line: "its work already spends at $40 a day" }] })).toBe(
      "6 held by the paces of afk and Shop.",
    );
  });

  it("says the meter guard holds a client's new starts (AFK-1946)", () => {
    expect(holdLine({ kind: "meter", count: 3, line: "Acme's subscription is 12 points ahead of its week; new starts wait" })).toBe(
      "3 held: Acme's subscription is 12 points ahead of its week; new starts wait.",
    );
  });

  it("names the tier-1 upkeep that started past the meter guard, with or without others held (AFK-3084)", () => {
    const line = "Acme's subscription is 12 points ahead of its week; new starts wait";
    expect(holdLine({ kind: "meter", count: 3, line, started: ["AFK-3008"] })).toBe(
      "3 held: Acme's subscription is 12 points ahead of its week; new starts wait. AFK-3008 started anyway, as tier-1 upkeep.",
    );
    expect(holdLine({ kind: "meter", count: 0, line, started: ["AFK-3008"] })).toBe(
      "Acme's subscription is 12 points ahead of its week; new starts wait. AFK-3008 started anyway, as tier-1 upkeep.",
    );
  });

  it("names what stalled todos wait on where the read says, and their needs where it doesn't", () => {
    expect(holdLine({ kind: "stalled", count: 2, on: ["FIX-3", "FIX-4", "FIX-5"] })).toBe("2 stalled on FIX-3, FIX-4 and 1 more.");
    expect(holdLine({ kind: "stalled", count: 1, on: [] })).toBe("1 stalled on the todos it needs.");
    expect(holdLine({ kind: "stalled", count: 3, on: [] })).toBe("3 stalled on the todos they need.");
  });
});

describe("workingLine", () => {
  it("says a Kubernetes-placed cell's sessions running and waiting in it, in place of the Do count (AFK-2627)", () => {
    expect(workingLine({ sessions: 4, live: 3, cap: null, since: null, queue: { cell: "Local cell", running: 3, waiting: 2 } })).toBe("3 running, 2 waiting in Local cell");
    expect(workingLine({ sessions: 4, live: 3, cap: null, since: null })).toBe("3 Do sessions");
    expect(workingLine({ sessions: 4, live: 3, cap: 6, since: null })).toBe("3 of 6 Do slots");
  });
});
