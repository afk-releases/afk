// @vitest-environment jsdom
//
// AFK-2658. An unmanaged product's Overview (board 3 of AFK-2418's design):
// four tiles, what afk asked of the team longest waiting first with a silent
// row in the warning colour, the Working agreement and the connections, each
// figure saying what it counts. Reads as accessible to axe, paused too.

import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Product } from "@/lib/domain/products";
import type { AskedOfTeam } from "@/lib/asked";
import UnmanagedOverview, { RunBy } from "./UnmanagedOverview";
import { expectAccessible } from "./test-a11y";

const ago = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();

const asked: AskedOfTeam = {
  team: { id: "team1", name: "Payments platform", href: "/c/acme/teams/team1" },
  requests: [],
  tracker: { toolName: "Jira", url: "https://example.atlassian.net/browse/API" },
  asked: [
    {
      id: "t1",
      ref: "FAPI-2",
      title: "Webhooks: say how long retries go on",
      key: "API-1455",
      url: "https://example.atlassian.net/browse/API-1455",
      restricted: false,
      raw: "To Do",
      filedAt: ago(16),
      silence: { days: 16, stage: "owner_told" },
      neededBy: [{ ref: "FIX-100", productId: "p0", productName: "Fixture" }],
      filedBy: { words: "Fixture's architect", productId: "p0" },
    },
    {
      id: "t2",
      ref: "FAPI-5",
      title: "A dependency with a known flaw",
      key: "API-1501",
      url: null,
      restricted: true,
      raw: null,
      filedAt: ago(1),
      silence: null,
      neededBy: [],
      filedBy: { words: "Fixture API's Security lead", productId: "p1" },
    },
  ],
  noReply: 1,
  holdingUp: { count: 1, products: [{ id: "p0", name: "Fixture", todos: 1 }] },
  done: { count: 5, medianDays: 6 },
  agreement: {
    docId: "d1",
    acceptedAt: "2026-11-03T10:00:00.000Z",
    acceptedBy: "Alex Morgan",
    filesIn: "Jira API, as a Task, labelled afk",
    writesIn: "Confluence API, under Notes from afk, and only pages afk made",
    open: 2,
    openCap: 5,
    thisWeek: 1,
    weekCap: 3,
    pausedAt: null,
    stopLabel: "afk-pause",
  },
  connections: [
    {
      id: "c1",
      kind: "tracker",
      tool: "jira",
      toolName: "Jira",
      place: "example.atlassian.net/API",
      public: false,
      identity: { kind: "service", name: "afk-api" },
      identityLine: "afk-api, a service account",
      lapsesAt: "2027-02-03T00:00:00.000Z",
      checkedAt: "2026-11-02T08:00:00.000Z",
      connectionId: "k1",
      connectionName: "example.atlassian.net on Jira",
      signIn: "A service account",
      act: "files in project API",
      purpose: "tracker",
    },
  ],
};

const overview = { now: { needsYou: { count: 0, kinds: [], explorations: 0, oldestAt: null } } };
// Answers as useDetail does: data null until the first answer, and failure once that read failed (AFK-8506).
let answer: AskedOfTeam | null = asked;
let askedFailure: string | null = null;
vi.mock("@/lib/client-data", () => ({
  useDelayed: () => true,
  useDetail: (url: string) => ({
    data: url.includes("/asked") ? answer : url.startsWith("/api/overview") ? overview : null,
    failure: url.includes("/asked") ? askedFailure : null,
    missing: false,
    refresh: () => {},
    setData: () => {},
  }),
}));

afterEach(() => {
  cleanup();
  answer = asked;
  askedFailure = null;
});

const product = { id: "p1", name: "Fixture API", managed: false } as Product;
const scope = { kind: "product" as const, id: "p1", slug: "fixture-api", clientId: "c1" };

function page() {
  render(<UnmanagedOverview scope={scope as never} product={product} />);
}

describe("An unmanaged product's Overview", () => {
  it("says what each tile counts", () => {
    page();
    const tile = (name: string) => within(screen.getByRole("region", { name }));
    expect(tile("Needs you").getByText("Nothing waits on you.")).toBeTruthy();
    expect(tile("Asked of them").getByText("2 open")).toBeTruthy();
    expect(tile("Asked of them").getByText("1 with no reply since afk followed up")).toBeTruthy();
    expect(tile("Holding up").getByText("on Fixture, waiting on what afk asked")).toBeTruthy();
    expect(tile("Done by them").getByText("6 days from filing to done, at the median")).toBeTruthy();
  });

  it("lists what afk asked, naming the team that runs it (AFK-14305), with a silent row in the warning colour", () => {
    page();
    const list = within(screen.getByRole("list", { name: "Asked of Payments platform" }));
    const rows = list.getAllByRole("listitem");
    expect(rows[0].textContent).toContain("API-1455 in Jira · needed by FIX-100 on Fixture · filed by Fixture's architect");
    const silence = within(rows[0]).getByText(/no reply in 16 days since afk followed up once, so it's on the team's Inbox item/);
    expect(silence.className).toContain("text-warning");
    // A restricted row says where it went, with no link out.
    expect(rows[1].textContent).toContain("API-1501 in Jira, restricted to those it names");
    expect(screen.getByRole("link", { name: /Open in Jira/ }).getAttribute("href")).toBe("https://example.atlassian.net/browse/API");
  });

  it("counts what the reader can't see in its place, naming none of it", () => {
    answer = {
      ...asked,
      asked: [{ ...asked.asked[0], neededBy: [], hiddenNeeds: 1, filedBy: null }, asked.asked[1]],
      holdingUp: { count: 3, products: [{ id: "p0", name: "Fixture", todos: 1 }], hidden: 2 },
    };
    page();
    expect(within(screen.getByRole("region", { name: "Holding up" })).getByText("on Fixture, and 2 todos on products you can't see, waiting on what afk asked")).toBeTruthy();
    const row = within(screen.getByRole("list", { name: "Asked of Payments platform" })).getAllByRole("listitem")[0];
    expect(row.textContent).toContain("API-1455 in Jira · needed by 1 todo on a product you can't see");
    expect(row.textContent).not.toContain("FIX-100");
    cleanup();
    answer = { ...asked, holdingUp: { count: 1, products: [], hidden: 1 } };
    page();
    expect(within(screen.getByRole("region", { name: "Holding up" })).getByText("1 todo on a product you can't see, waiting on what afk asked")).toBeTruthy();
  });

  it("says the agreement's terms and caps, and its pause", () => {
    page();
    expect(screen.getByText(/accepted 3 Nov by Alex Morgan/)).toBeTruthy();
    expect(screen.getByText("2 of 5 open · 1 of 3 new this week")).toBeTruthy();
    expect(screen.getByText(/Filing as usual/)).toBeTruthy();
    cleanup();
    answer = { ...asked, agreement: { ...asked.agreement!, pausedAt: "2026-11-08T10:00:00.000Z" } };
    page();
    expect(screen.getByText(/Paused by Payments platform on 8 Nov/)).toBeTruthy();
  });

  it("lists the team's requests beside its linked issues, longest waiting first, counting those on products the reader can't open (AFK-14305)", () => {
    answer = {
      ...asked,
      requests: [
        { id: "r1", ref: "FIX-140", title: "Which refund API version stays supported?", productId: "p0", productName: "Fixture", position: "Raised 4 Dec at a meeting", stall: "Raised 12 days ago, no answer", filedAt: ago(40), neededBy: [{ ref: "FIX-100", productId: "p0", productName: "Fixture" }] },
      ],
      hiddenRequests: 2,
    };
    page();
    expect(within(screen.getByRole("region", { name: "Asked of them" })).getByText("5 open")).toBeTruthy();
    const rows = within(screen.getByRole("list", { name: "Asked of Payments platform" })).getAllByRole("listitem");
    expect(rows).toHaveLength(3);
    expect(rows[0].textContent).toContain("Request · Raised 4 Dec at a meeting · needed by FIX-100 on Fixture");
    expect(within(rows[0]).getByText(/Raised 12 days ago, no answer/).className).toContain("text-warning");
    expect(screen.getByText("And 2 requests on products you can’t open.")).toBeTruthy();
  });

  it("links the team's record from the Working agreement, and names the product's team where it names none", () => {
    page();
    expect(screen.getByRole("link", { name: "The team’s record" }).getAttribute("href")).toBe("/c/acme/teams/team1");
    cleanup();
    answer = { ...asked, team: null };
    page();
    expect(screen.getByRole("list", { name: "Asked of Fixture API's team" })).toBeTruthy();
    expect(screen.queryByRole("link", { name: "The team’s record" })).toBeNull();
  });

  it("reads as accessible to axe, and paused (Q8)", async () => {
    page();
    await expectAccessible(document.body, "UnmanagedOverview");
    cleanup();
    answer = { ...asked, agreement: { ...asked.agreement!, pausedAt: "2026-11-08T10:00:00.000Z" }, asked: [], holdingUp: { count: 0, products: [] } };
    page();
    await expectAccessible(document.body, "UnmanagedOverview, paused with nothing open");
  });
});

describe("An unmanaged product's header line (AFK-8506)", () => {
  it("names the team, opening its record, and the tracker afk files in once /asked answers (AFK-14305)", () => {
    const { container } = render(<RunBy productId="p1" />);
    expect(container.textContent).toBe("Run by Payments platform · afk reads it, and files in their Jira");
    expect(screen.getByRole("link", { name: "Payments platform" }).getAttribute("href")).toBe("/c/acme/teams/team1");
  });

  it("says another team runs it while /asked is out", () => {
    answer = null;
    const { container } = render(<RunBy productId="p1" />);
    expect(container.textContent).toContain("Run by another team");
  });

  it("makes no claim about the tracker while /asked is out", () => {
    answer = null;
    render(<RunBy productId="p1" />);
    expect(screen.getByText("Loading…")).toBeTruthy();
    expect(screen.queryByText(/afk reads it/)).toBeNull();
  });

  it("says /asked couldn't be read once it failed, and no claim", () => {
    answer = null;
    askedFailure = "afk couldn't be reached.";
    render(<RunBy productId="p1" />);
    const line = screen.getByRole("status");
    expect(line.textContent).toBe("Their tracker couldn't be read. afk couldn't be reached.");
    expect(line.className).toContain("text-muted-foreground");
    expect(screen.queryByText(/afk reads it/)).toBeNull();
    expect(screen.queryByText("Loading…")).toBeNull();
  });
});
