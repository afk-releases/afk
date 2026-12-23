// @vitest-environment jsdom
//
// AFK-14296. A team's Inbox item's pane (the team's Inbox item design,
// ba5c7c0b version 5): the brief for its holder, Mark raised… first while a
// request is not raised and Record an answer… once all are, the requests in
// the order the brief gives with what each unblocks and its stall line,
// Answered folded with Correct it…, the dialogs' sends, and a reader who may
// not press reading it with the foot that says who acts.

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { format } from "date-fns/format";
import { momentNearWords } from "@/lib/moment-words";
import type { LeanInboxItem } from "@/lib/domain/activity";
import type { BriefRequest, TeamBrief, TeamChoices } from "@/lib/domain/teams";
import type { Sight } from "@/lib/sight";
import { expectAccessible } from "./test-a11y";

/** Who may hold the team, as the client's team choices answer an Admin (AFK-14974). */
const CHOICES: TeamChoices = {
  candidates: [
    { id: "jo", name: "Jo Bell", role: "Member at acme-shop" },
    { id: "sam", name: "Sam Okafor", role: "Admin at Acme Ltd" },
    { id: "priya", name: "Priya Shah", role: "Member at Acme Ltd" },
  ],
  guests: [{ id: "maria", name: "Maria Costa", role: "Guest at Acme Ltd" }],
  namesPending: true,
};
const page: { brief: TeamBrief | null; answer: { ok: boolean; status: number; data: unknown; line?: string } } = { brief: null, answer: { ok: true, status: 200, data: {} } };
const sent: { url: string; method?: string; body?: unknown }[] = [];
vi.mock("@/lib/client-data", async (actual) => ({
  // The rest as it is, for the ref pills' previews (AFK-14304).
  ...(await actual<typeof import("@/lib/client-data")>()),
  // The brief, or the client's team choices, which Assign…'s menu reads as it opens (AFK-14974).
  useDetail: (url: string) => ({ data: url.endsWith("/teams/choices") ? CHOICES : page.brief, failure: null, missing: false, refresh: async () => {} }),
  useReadOnce: () => ({ data: { candidates: [{ id: "sam", name: "Sam Okafor", role: "Admin at Acme Ltd" }] }, missing: false, failure: null }),
  mutate: async (url: string, opts: { method?: string; body?: unknown } = {}) => {
    sent.push({ url, ...opts });
    return page.answer;
  },
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: () => {} }), usePathname: () => "/c/acme/inbox", useSearchParams: () => new URLSearchParams() }));
vi.mock("./ScopeProvider", () => ({ useScope: () => ({ scope: { kind: "client", id: "c1", slug: "acme", name: "Acme Ltd" } }) }));

const { TeamPane } = await import("./TeamPane");
const { SightProvider } = await import("./SightProvider");
const { InboxReadOnly, readOnlyLine } = await import("./inbox-read-only");
const { RefPrefixProvider } = await import("./RefPrefixProvider");
const { YouProvider } = await import("./you-context");

afterEach(() => {
  cleanup();
  sent.length = 0;
  page.answer = { ok: true, status: 200, data: {} };
});

const request = (over: Partial<BriefRequest>): BriefRequest => ({
  id: "r1",
  ref: "ACME-161",
  opens: true,
  title: "Can one refund be split across two cards?",
  kind: "know",
  need: "Whether a refund can go back to two cards.",
  known: [{ line: "Their refund call takes one card per refund today.", source: "payments-api reference" }],
  events: { raises: [], answers: [] },
  stall: null,
  neededBy: { date: "2026-12-19T09:00:00.000Z", set: "plan", work: "ACME-131" },
  unblocks: [{ ref: "ACME-131", title: "Take refunds after 30 days as store credit", product: "acme-shop" }],
  hidden: 0,
  tracker: null,
  state: "open",
  closed: null,
  ...over,
});

const BRIEF: TeamBrief = {
  client: { id: "c1", slug: "acme", name: "Acme Ltd" },
  team: {
    id: "t1",
    clientId: "c1",
    name: "Payments platform",
    people: [
      { name: "Dev Patel", role: "Tech lead" },
      { name: "Hannah Webb", role: "Product owner" },
    ],
    holder: { id: "jo", name: "Jo Bell" },
    products: [{ id: null, name: "payments-api", slug: null, opens: false }],
    nextConversationAt: "2026-12-18T10:00:00.000Z",
    createdAt: "2026-11-27T10:00:00.000Z",
  },
  lastMet: { at: "2026-12-04T10:00:00.000Z", how: "meeting", title: "weekly sync" },
  stalls: [],
  requests: [
    request({ id: "r0", ref: "ACME-160", title: "Which refund API version stays supported after March?", events: { raises: [{ id: "e1", at: "2026-12-04T10:00:00.000Z", how: "meeting", by: { id: "jo", name: "Jo Bell" }, conversationId: "c" }], answers: [] }, stall: "Raised 12 days ago, no answer" }),
    request({ stall: "Not raised for 6 days", unblocks: [{ ref: null, title: "Show the refund window on the site", product: "acme-site" }], hidden: 1 }),
  ],
  issues: [],
  answered: [
    request({
      id: "r9",
      ref: "ACME-158",
      title: "Confirm the refund webhook's retry window",
      state: "closed",
      closed: { how: "answered", reason: null, at: "2026-12-04T11:00:00.000Z" },
      events: { raises: [], answers: [{ id: "a1", at: "2026-12-04T10:30:00.000Z", how: "meeting", by: null, conversationId: "c", words: "Retries for 24 hours, backing off to hourly.", saidBy: "Dev Patel", fullness: "full", corrects: null, recordedAt: "2026-12-04T11:00:00.000Z" }] },
    }),
  ],
  unread: [],
  asks: [],
  hiddenRequests: 0,
  presses: true,
  holds: true,
  admin: false,
  steers: false,
  steersUnder: true,
};

const ITEM = {
  key: "team:t1",
  kind: "team",
  ref: null,
  title: "Payments platform",
  product: null,
  client: { id: "c1", name: "Acme Ltd" },
  from: { lead: "Payments platform", trail: null },
  subject: "2 open requests",
  snippet: "2 todos waiting · oldest 12 days · last met 4 Dec",
  count: 1,
  at: "2026-12-16T09:12:00.000Z",
  due: null,
  unblocks: [],
  behind: 0,
  unread: false,
  settled: null,
  why: "Waiting on you · you hold this relationship",
  team: { id: "t1", holder: { id: "jo", name: "Jo Bell" }, places: ["p1"], under: ["p1", "p2"], requests: 2, waiting: 2, oldestAt: new Date(Date.now() - 12 * 86_400_000).toISOString(), lastMet: null, news: "a new request" },
} as unknown as LeanInboxItem;

/** Whether a press is drawn as the pane's primary one: the system's filled variant. */
const primary = (name: string) => /(^|\s)bg-primary(\s|$)/.test(screen.getByRole("button", { name }).className);

/** A Guest at Acme Ltd alone: the team's holder where the brief says she holds it. */
const GUEST: Sight = { all: null, clients: {}, products: {}, guest: ["c1"] };

/** Two filed conversations afk hasn't read: one its reader stopped on, one afk reads now (AFK-14460). */
const UNREAD: TeamBrief["unread"] = [
  { id: "k1", at: "2026-12-16T10:00:00.000Z", how: "meeting", title: "Brand review", read: "not_read" },
  { id: "k2", at: "2026-12-17T15:00:00.000Z", how: "call", title: null, read: "reading" },
];

/** Jo, a Member at acme-shop alone, who holds the team. */
const JO: Sight = { all: null, clients: {}, products: { p1: "member" } };

/** Sam, an Admin of Acme Ltd. */
const SAM = { id: "sam", name: "Sam Okafor", signIn: "sam@acme.example", signOut: null };
const ADMIN: Sight = { all: null, clients: { c1: "admin" }, products: {} };

function Pane({ sight, readOnly = null, item = ITEM, left = null }: { sight: Sight; readOnly?: string | null; item?: LeanInboxItem; left?: string | null }) {
  return (
    <YouProvider you={SAM}>
      <SightProvider sight={sight}>
        <InboxReadOnly value={readOnly}>
          <TeamPane item={item} readOnly={readOnly !== null} left={left} onActed={async () => {}} />
        </InboxReadOnly>
      </SightProvider>
    </YouProvider>
  );
}

describe("an Ask naming the team on its item (AFK-14303)", () => {
  it("lists the Ask after the requests, counted apart, with what it unblocks, when it is needed and its steps done", async () => {
    const ask = { id: "k1", ref: "ACME-150", opens: true, title: "Submit the payment provider's change form for the refund webhook", ticked: { done: 1, of: 3 }, neededBy: { date: "2027-01-06T10:05:00.000Z", set: "plan" as const, work: "ACME-153" }, unblocks: [{ ref: "ACME-153", title: "Prove card refunds on staging", product: "acme-shop" }], hidden: 0 };
    page.brief = { ...BRIEF, asks: [ask] };
    render(<Pane sight={JO} />);
    const section = screen.getByRole("region", { name: "Open requests" });
    expect(section.textContent).toContain("Open requests · 2 · 1 Ask");
    const text = section.textContent ?? "";
    expect(text.indexOf("Can one refund be split")).toBeLessThan(text.indexOf("Submit the payment provider's change form"));
    expect(text).toContain("ACME-150 · Ask");
    expect(text).toContain("Unblocks ACME-153");
    expect(text).toContain("· Needed by 6 Jan");
    expect(text).toContain("1 of 3 steps done");
    expect(screen.getByRole("link", { name: "Submit the payment provider's change form for the refund webhook" }).getAttribute("href")).toBe("/todos/ACME-150");
    await expectAccessible(document.body, "TeamPane");
  });

  it("names an Ask on a product the reader can't open by its words alone, and reads no Asks where none names the team", () => {
    page.brief = { ...BRIEF, asks: [{ id: "k1", ref: "ACME-150", opens: false, title: "Submit the change form", ticked: { done: 0, of: 2 }, neededBy: null, unblocks: [], hidden: 1 }] };
    render(<Pane sight={JO} />);
    expect(screen.queryByRole("link", { name: "Submit the change form" })).toBeNull();
    expect(screen.getByRole("region", { name: "Open requests" }).textContent).toContain("Unblocks 1 more you can't open");
    cleanup();
    page.brief = BRIEF;
    render(<Pane sight={JO} />);
    expect(screen.getByRole("region", { name: "Open requests" }).textContent).not.toContain("Ask");
  });
});

// AFK-14739: a title alone on its line is a target of its own, held to the floor by a minimum size, since a title wraps.
describe("a title link on the team's item (AFK-14739)", () => {
  it("holds a request's, an issue's and an Ask's title link at 44pt below lg and 24px from it", async () => {
    const issue = { id: "l1", ref: "ACME-170", title: "A dependency with a known flaw", opens: true, key: "PAY-1482", url: "https://tracker.example/PAY-1482", tool: "Jira", restricted: false, filedAt: "2026-12-09T10:00:00.000Z", raw: "In Review", lastReplyAt: null, gone: null, silence: null, unblocks: [], hidden: 0 };
    page.brief = { ...BRIEF, requests: [request({ title: "Webhooks: say how long retries go on" })], issues: [issue], asks: [{ id: "k1", ref: "ACME-150", opens: true, title: "Fix", ticked: { done: 0, of: 1 }, neededBy: null, unblocks: [], hidden: 0 }] };
    render(<Pane sight={JO} />);
    for (const name of ["Webhooks: say how long retries go on", "A dependency with a known flaw", "Fix"]) {
      expect(screen.getByRole("link", { name }).className.split(/\s+/)).toEqual(expect.arrayContaining(["inline-flex", "min-h-11", "min-w-11", "items-center", "lg:min-h-6", "lg:min-w-6"]));
    }
    await expectAccessible(document.body, "TeamPane: its title links");
  });
});

describe("a long unbroken title in the pane (AFK-14303)", () => {
  it("wraps anywhere, a request's title and position and an Ask's title alike, so a narrow pane never scrolls sideways", () => {
    const path = "src/lib/requests/an/unbroken/path/that/runs/past/the/pane/at/320.ts";
    const tracker = { key: "PAY-1482-" + "x".repeat(40), tool: "Jira" };
    page.brief = { ...BRIEF, requests: [request({ title: path, tracker })], asks: [{ id: "k1", ref: "ACME-150", opens: true, title: path, ticked: { done: 0, of: 1 }, neededBy: null, unblocks: [], hidden: 0 }] };
    render(<Pane sight={JO} />);
    const titles = screen.getAllByText(path).map((e) => e.closest("p")!);
    expect(titles.map((p) => p.className.includes("wrap-anywhere"))).toEqual([true, true]);
    expect(screen.getByText(/Raised in their Jira as PAY-1482-x+/).className).toContain("wrap-anywhere");
  });
});

describe("a team's Inbox item (AFK-14296)", () => {
  it("draws the brief for its holder: its people, the next conversation, Mark raised… first, each request with what it unblocks and its stall line", async () => {
    page.brief = BRIEF;
    render(<Pane sight={JO} />);
    expect(document.body.textContent).toContain("Dev Patel, tech lead · Hannah Webb, product owner · Runs payments-api");
    expect(document.body.textContent).toContain("Last conversation 4 Dec, weekly sync");
    const presses = screen.getAllByRole("button").map((b) => b.textContent);
    expect(presses.slice(0, 3)).toEqual(["Change…", "Mark raised…", "Record an answer…"]);
    // Mark raised… is the primary press while a request is not raised.
    expect([primary("Mark raised…"), primary("Record an answer…")]).toEqual([true, false]);
    expect(document.body.textContent).toContain("Open requests · 2");
    // In the brief's order, the raised one with its raises, the other with its stall line.
    const titles = screen.getAllByText(/Which refund API|Can one refund/).map((n) => n.textContent);
    expect(titles).toEqual(["Which refund API version stays supported after March?", "Can one refund be split across two cards?"]);
    expect(document.body.textContent).toContain("Raised 4 Dec at a meeting, by you");
    expect(document.body.textContent).toContain("Raised 12 days ago, no answer");
    expect(document.body.textContent).toContain("Not raised for 6 days");
    // Work Jo can't open: its title and product as plain words, and a count past it.
    expect(document.body.textContent).toContain("Show the refund window on the site (acme-site), 1 more you can't open");
    expect(document.body.textContent).toContain("Waiting on you · you hold this relationship; waiting 12 days.");
    await expectAccessible(document.body, "TeamPane");
  });

  // AFK-14304: a Guest reads this on a phone, so each ref a request unblocks is a 44pt target below lg that its line doesn't grow by.
  it("gives each ref a request unblocks a phone's 44pt box, given back by its margins", () => {
    page.brief = BRIEF;
    render(
      <RefPrefixProvider seed={["ACME"]}>
        <Pane sight={JO} />
      </RefPrefixProvider>,
    );
    const ref = screen.getAllByRole("link").find((a) => a.textContent === "ACME-131")!;
    expect(ref.className.split(" ")).toEqual(expect.arrayContaining(["ref-pill", "ref-pill-alone", "ref-pill-reach"]));
    expect(ref.closest("span")?.textContent).toMatch(/^Unblocks /);
  });

  it("puts Record an answer… first once every request is raised, and folds Answered with Correct it…", () => {
    page.brief = { ...BRIEF, requests: [BRIEF.requests[0]] };
    render(<Pane sight={JO} />);
    expect(screen.getAllByRole("button").map((b) => b.textContent).slice(1, 3)).toEqual(["Mark raised…", "Record an answer…"]);
    expect([primary("Mark raised…"), primary("Record an answer…")]).toEqual([false, true]);
    fireEvent.click(screen.getByRole("button", { name: /Answered · 1/ }));
    expect(screen.getByText("Retries for 24 hours, backing off to hourly.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Correct it…" })).toBeTruthy();
  });

  it("marks two requests raised on Teams today, and records an answer in part, through the team's routes", async () => {
    page.brief = BRIEF;
    render(<Pane sight={JO} />);
    fireEvent.click(screen.getByRole("button", { name: "Mark raised…" }));
    for (const box of screen.getAllByRole("checkbox")) fireEvent.click(box);
    fireEvent.click(screen.getByRole("button", { name: "Mark 2 raised" }));
    await waitFor(() => expect(sent.map((s) => [s.method, s.url])).toEqual([["POST", "/api/teams/t1/raises"]]));
    expect(sent[0].body).toMatchObject({ requests: ["r0", "r1"], how: "teams" });
    fireEvent.click(screen.getByRole("button", { name: "Record an answer…" }));
    fireEvent.change(screen.getByLabelText("Their answer, in their words"), { target: { value: "Yes, up to two cards per refund." } });
    fireEvent.change(screen.getByLabelText("Who said it"), { target: { value: "Hannah Webb, product owner" } });
    fireEvent.click(screen.getByRole("radio", { name: /In part/ }));
    fireEvent.click(screen.getByRole("button", { name: "Record it" }));
    await waitFor(() => expect(sent).toHaveLength(2));
    expect(sent[1]).toMatchObject({ method: "POST", url: "/api/teams/t1/answers", body: { request: "r0", words: "Yes, up to two cards per refund.", saidBy: "Hannah Webb, product owner", how: "teams", fullness: "part" } });
  });

  // AFK-14297: the item files a conversation as the record does, for its holder.
  it("files a conversation from the item, with the transcript pasted, through the team's route", async () => {
    page.brief = BRIEF;
    render(<Pane sight={JO} />);
    fireEvent.click(screen.getByRole("button", { name: "File a conversation…" }));
    fireEvent.change(screen.getByLabelText("The transcript or notes"), { target: { value: "Dev Patel: v2 stays until 30 June." } });
    fireEvent.click(screen.getByRole("button", { name: "File it" }));
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toMatchObject({ method: "POST", url: "/api/teams/t1/conversations", body: { how: "meeting", teams: ["t1"], text: "Dev Patel: v2 stays until 30 June." } });
  });

  // AFK-14304: one of the team's people who holds Guest records answers typed in afk, and presses nothing else.
  it("gives one of its people who holds Guest Record an answer… alone, typed in afk", async () => {
    page.brief = { ...BRIEF, presses: false, holds: false, steersUnder: false, answersTyped: true };
    const lucy = { ...ITEM, why: "One of Payments platform's people · it waits on Jo Bell" } as LeanInboxItem;
    render(<Pane sight={{ all: null, clients: {}, products: {}, guest: ["c1"] }} item={lucy} />);
    expect(screen.queryByRole("button", { name: "Mark raised…" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Change…" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Record an answer…" }));
    expect(screen.queryByRole("radio", { name: "Meeting" })).toBeNull();
    expect(screen.getByText("Typed in afk")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Their answer, in their words"), { target: { value: "v2 stays until June." } });
    fireEvent.change(screen.getByLabelText("Who said it"), { target: { value: "Hannah Webb" } });
    fireEvent.click(screen.getByRole("button", { name: "Record it" }));
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toMatchObject({ method: "POST", url: "/api/teams/t1/answers", body: { how: "typed", words: "v2 stays until June." } });
  });

  // AFK-14460: a Guest who holds the team files a conversation and has one read again, as the Guest design draws it on Maria's item.
  it("draws a Guest holder File a conversation…, and Read it again on a conversation not read yet", async () => {
    page.brief = { ...BRIEF, unread: UNREAD };
    render(<Pane sight={GUEST} />);
    expect(screen.getByRole("button", { name: "Mark raised…" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "File a conversation…" })).toBeTruthy();
    const rows = within(screen.getByRole("region", { name: "Conversations afk hasn't read" })).getAllByRole("listitem");
    // Each row's day is the reader's own, as the pane formats it.
    const day = (at: string) => format(new Date(at), "d MMM");
    expect(rows.map((r) => r.textContent)).toEqual([`${day(UNREAD[0].at)}Meeting · Brand reviewNot read yetRead it again`, `${day(UNREAD[1].at)}Callafk is reading it…`]);
    fireEvent.click(screen.getByRole("button", { name: "Read it again" }));
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toMatchObject({ method: "POST", url: "/api/teams/t1/conversations/k1/read" });
  });

  it("draws its holder no Read it again where the item reads in Others' or is settled", () => {
    page.brief = { ...BRIEF, unread: UNREAD };
    render(<Pane sight={JO} readOnly={readOnlyLine("Waiting on Jo Bell")} />);
    expect(screen.getByText("Not read yet")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Read it again" })).toBeNull();
  });

  it("draws one of its people who holds Guest no File a conversation… and no conversation row, as the brief sends them none", () => {
    page.brief = { ...BRIEF, presses: false, holds: false, steersUnder: false, answersTyped: true, unread: [] };
    render(<Pane sight={GUEST} />);
    expect(screen.queryByRole("button", { name: "File a conversation…" })).toBeNull();
    expect(screen.queryByRole("region", { name: "Conversations afk hasn't read" })).toBeNull();
  });

  it("draws Not read yet without Read it again for a reader who may not file", () => {
    page.brief = { ...BRIEF, presses: false, holds: false, steers: false, unread: UNREAD };
    render(<Pane sight={{ all: null, clients: {}, products: { p2: "member" } }} />);
    expect(within(screen.getByRole("region", { name: "Conversations afk hasn't read" })).getByText("Not read yet")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Read it again" })).toBeNull();
  });

  it("reads in Others' with no press and readOnlyLine's foot, and a Viewer's foot for a Viewer", () => {
    const why = "Waiting on Jo Bell · holds this relationship";
    page.brief = { ...BRIEF, presses: false, holds: false };
    const others = { ...ITEM, why, onlyReads: true } as LeanInboxItem;
    render(<Pane sight={{ all: null, clients: {}, products: { p2: "member" } }} readOnly={readOnlyLine(why)} item={others} />);
    expect(screen.queryByRole("button", { name: "Mark raised…" })).toBeNull();
    expect(screen.queryByRole("button", { name: "File a conversation…" })).toBeNull();
    expect(document.body.textContent).toContain("Waiting on Jo Bell · holds this relationship. You can read it here; only they can act on it.");
    cleanup();
    page.brief = { ...BRIEF, presses: false, holds: false, steersUnder: false };
    render(<Pane sight={{ all: null, clients: { c1: "viewer" }, products: {} }} readOnly={readOnlyLine(why)} item={others} />);
    expect(document.body.textContent).toContain("You can read this, not change it.");
    expect(screen.queryByRole("button", { name: "Record an answer…" })).toBeNull();
  });

  it("offers a first conversation with one Set a date… on its stall line for a team never met, and opens the team page's Next conversation (AFK-14974)", async () => {
    page.brief = { ...BRIEF, lastMet: null, stalls: [{ key: "kickoff", words: "You haven't met Payments platform yet. Book a first conversation?" }], team: { ...BRIEF.team, nextConversationAt: null } };
    render(<Pane sight={{ all: null, clients: { c1: "member" }, products: {} }} />);
    expect(document.body.textContent).toContain("You haven't met Payments platform yet. Book a first conversation?");
    expect(document.body.textContent).not.toMatch(/Never met|No next conversation|kick-off/);
    expect(screen.getAllByRole("button", { name: "Set a date…" })).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "Set a date…" }));
    const dialog = screen.getByRole("dialog", { name: "Next conversation" });
    fireEvent.change(within(dialog).getByLabelText("When"), { target: { value: "2026-12-25T10:00" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Set the date" }));
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toMatchObject({ method: "PATCH", url: "/api/teams/t1", body: { nextConversationAt: new Date("2026-12-25T10:00").toISOString() } });
  });

  it("reads the next and last conversation in the UX manager's words, a date or none yet (AFK-14974)", () => {
    page.brief = { ...BRIEF, lastMet: null, team: { ...BRIEF.team, nextConversationAt: null } };
    render(<Pane sight={JO} />);
    expect(document.body.textContent).toContain("No next conversation yetSet a date…·No conversation yet");
    cleanup();
    page.brief = { ...BRIEF, lastMet: { at: "2026-12-04T10:00:00.000Z", how: "call", title: null } };
    render(<Pane sight={JO} />);
    expect(document.body.textContent).toContain(`Next conversation ${momentNearWords("2026-12-18T10:00:00.000Z")}Change…·Last conversation ${format(new Date("2026-12-04T10:00:00.000Z"), "d MMM")}, on a call`);
  });

  it("draws a request's chips and kind as the request page's Badge, and Answered as a head that folds", () => {
    page.brief = BRIEF;
    render(<Pane sight={JO} />);
    const badges = [...document.querySelectorAll('[data-slot="badge"]')].map((b) => [b.textContent, b.className.includes("bg-person-sky/15") ? "sky" : b.className.match(/bg-(secondary|info-soft|success-soft|destructive-soft)/)?.[1]]);
    expect(badges).toEqual([
      ["To know", "sky"],
      ["Raised", "info-soft"],
      ["To know", "sky"],
      ["Not raised", "secondary"],
    ]);
    const fold = screen.getByRole("button", { name: /Answered · 1/ });
    expect([fold.getAttribute("aria-expanded"), fold.className.includes("uppercase")]).toEqual(["false", true]);
    fireEvent.click(fold);
    expect(fold.getAttribute("aria-expanded")).toBe("true");
    expect(document.querySelectorAll('[data-slot="badge"]')[4]?.textContent).toBe("Answered");
  });

  it("lists a linked issue among the open requests, counted, with its No reply line and no press of its own (AFK-14305)", async () => {
    const issue = {
      id: "l1",
      ref: "ACME-170",
      opens: true,
      title: "Allow acme-shop's staging callback URL on the refund webhook",
      key: "PAY-1482",
      tool: "Jira",
      url: "https://example.atlassian.net/browse/PAY-1482",
      restricted: false,
      raw: "In Review",
      filedAt: "2026-12-09T10:00:00.000Z",
      lastReplyAt: null,
      gone: null,
      silence: "No reply in 16 days since afk followed up once, so afk says nothing more there",
      unblocks: [{ ref: "ACME-153", title: "Prove card refunds on staging", product: "acme-shop" }],
      hidden: 0,
    };
    page.brief = { ...BRIEF, issues: [issue, { ...issue, id: "l2", ref: "ACME-171", key: "PAY-1490", restricted: true, url: null, silence: null, raw: null, lastReplyAt: "2026-12-12T10:00:00.000Z" }], stalls: [{ key: "paused:p9", words: "Paused afk on payments-api on 4 Dec: afk files, comments and writes nothing in their tools until they take the stop label off" }] };
    render(<Pane sight={JO} />);
    expect(document.body.textContent).toContain("Open requests · 4");
    expect(document.body.textContent).toContain("Filed 9 Dec in their Jira as PAY-1482 · in review · no reply yet");
    // A title with an unbroken path wraps anywhere rather than scrolling a phone's pane sideways.
    expect(screen.getAllByRole("link", { name: issue.title })[0].parentElement!.className.split(/\s+/)).toContain("wrap-anywhere");
    expect(document.body.textContent).toContain("No reply in 16 days since afk followed up once");
    expect(document.body.textContent).toContain("Paused afk on payments-api on 4 Dec: afk files, comments and writes nothing in their tools until they take the stop label off");
    // A restricted issue keeps its page in the tracker, so it has no link there.
    expect(document.body.textContent).toContain("Filed 9 Dec in their Jira as PAY-1490 · last reply 12 Dec");
    expect(screen.getAllByRole("link", { name: /in their Jira/ }).map((a) => a.getAttribute("href"))).toEqual(["https://example.atlassian.net/browse/PAY-1482"]);
    // Mark raised… lists the requests alone: the tracker answers a linked issue.
    fireEvent.click(screen.getByRole("button", { name: "Mark raised…" }));
    expect(screen.getAllByRole("checkbox")).toHaveLength(2);
    await expectAccessible(document.body, "TeamPane");
  });
});

describe("a team's Inbox item after a tidy (AFK-14298)", () => {
  const ELSEWHERE = request({
    id: "r8",
    ref: "ACME-157",
    title: "How long after a sale can a refund be made?",
    state: "closed",
    closed: { how: "answered", reason: "Answered in the document Refund policy: Refunds are made up to 90 days after a sale.", at: "2026-12-17T10:00:00.000Z" },
    events: {
      raises: [],
      answers: [{ id: "a8", at: "2026-12-17T10:00:00.000Z", how: "elsewhere", source: { kind: "doc", docId: "d1", title: "Refund policy", productId: null, clientId: "c1", tidiedFor: "2026-12-18T10:00:00.000Z" }, by: null, conversationId: null, words: "Refunds are made up to 90 days after a sale.", saidBy: "the document Refund policy", fullness: "full", corrects: null, recordedAt: "2026-12-17T10:00:00.000Z" }],
    },
  });
  const TIDIED: TeamBrief = {
    ...BRIEF,
    order: { for: "2026-12-18T10:00:00.000Z", later: false },
    requests: [BRIEF.requests[0], request({ merged: { named: [{ ref: "ACME-162", productName: "acme-billing" }, { ref: null, productName: "acme-site" }], hidden: 1 } })],
    answered: [ELSEWHERE],
  };

  it("captions the list with the tidy's order, adding the rest's order only where a later request follows", () => {
    page.brief = TIDIED;
    render(<Pane sight={JO} />);
    expect(document.body.textContent).toContain("Open requests · 2 afk's order for the 18 Dec conversation");
    expect(document.body.textContent).not.toContain("then needed soonest first");
    cleanup();
    page.brief = { ...TIDIED, order: { for: "2026-12-18T10:00:00.000Z", later: true } };
    render(<Pane sight={JO} />);
    expect(document.body.textContent).toContain("afk's order for the 18 Dec conversation, then needed soonest first");
    cleanup();
    page.brief = { ...TIDIED, order: null };
    render(<Pane sight={JO} />);
    expect(document.body.textContent).toContain("Open requests · 2 needed soonest first");
  });

  it("names on the kept row what was merged into it, by ref, by product alone, and counted", () => {
    page.brief = TIDIED;
    render(<Pane sight={JO} />);
    expect(document.body.textContent).toContain("Merged from ACME-162 (acme-billing), a request on acme-site, 1 request on a product you can't see");
  });

  it("lists an answer found elsewhere under Answered, naming the document as a link, afk and the conversation it tidied for, with Correct it…", async () => {
    page.brief = TIDIED;
    render(<Pane sight={JO} />);
    fireEvent.click(screen.getByRole("button", { name: /Answered · 1/ }));
    expect(document.body.textContent).toContain("Answered in the document Refund policy · recorded by afk, tidying for the 18 Dec conversation");
    expect(screen.getByRole("link", { name: "Refund policy" }).getAttribute("href")).toBe("/docs/d1");
    expect(screen.getByText("Refunds are made up to 90 days after a sale.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Correct it…" })).toBeTruthy();
    cleanup();
    const unread = { ...ELSEWHERE.events.answers[0], source: { kind: "doc" as const, docId: null, title: null, productId: null, clientId: "c1", tidiedFor: "2026-12-18T10:00:00.000Z" } };
    page.brief = { ...TIDIED, answered: [{ ...ELSEWHERE, events: { raises: [], answers: [unread] } }] };
    render(<Pane sight={JO} />);
    fireEvent.click(screen.getByRole("button", { name: /Answered · 1/ }));
    expect(document.body.textContent).toContain("Answered in a document you can't open · recorded by afk, tidying for the 18 Dec conversation");
    await expectAccessible(document.body, "TeamPane");
  });
});

describe("a Team's foot and Assign… (AFK-14974)", () => {
  it("draws the Inbox's shared foot: the holder's face, the line and the wait from its oldest open request", () => {
    page.brief = BRIEF;
    render(<Pane sight={JO} />);
    const foot = screen.getByText("Waiting on you · you hold this relationship; waiting 12 days.").parentElement!;
    expect(foot.textContent).toBe("JBWaiting on you · you hold this relationship; waiting 12 days.");
  });

  it("names a holder not signed in yet on the foot, with the faces of the Admins it waits on", () => {
    page.brief = { ...BRIEF, team: { ...BRIEF.team, holder: null }, named: { id: "pending:e1", name: "Maria Costa" } };
    const item = { ...ITEM, why: "No holder in afk yet · waiting on Admins of Acme Ltd: you", to: { kind: "admins", who: [{ id: "sam", name: "Sam Okafor" }] } } as unknown as LeanInboxItem;
    render(<Pane sight={ADMIN} item={item} />);
    expect(document.body.textContent).toContain("SONo holder in afk yet · waiting on Admins of Acme Ltd: you; waiting 12 days. Maria Costa · Guest · hasn't signed in yet.");
  });

  it("lists who may hold it with avatar and role, Holds it on Jo, Nobody and Someone not in afk yet…, and writes the pick with what it saw", async () => {
    page.brief = BRIEF;
    page.answer = { ok: true, status: 200, data: { holder: { id: "priya", name: "Priya Shah" } } };
    render(<Pane sight={ADMIN} />);
    fireEvent.click(screen.getByRole("button", { name: "Assign…" }));
    const rows = (await screen.findAllByRole("menuitem")).map((i) => i.textContent);
    expect(rows).toEqual(["SOAssign to meAdmin at Acme Ltd", "JBJo BellMember at acme-shopHolds it", "SOSam OkaforAdmin at Acme Ltd", "PSPriya ShahMember at Acme Ltd", "MCMaria CostaGuest at Acme Ltd", "Nobody: back to Acme Ltd's Admins", "Someone not in afk yet…"]);
    fireEvent.click(screen.getByRole("menuitem", { name: /Priya Shah/ }));
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toMatchObject({ method: "PUT", url: "/api/teams/t1/holder", body: { holderId: "priya", from: "jo" } });
    // afk's answer is drawn at once: Priya's face on the foot.
    await waitFor(() => expect(screen.getByText(/waiting 12 days\./).parentElement!.textContent).toMatch(/^PS/));
  });

  it("gives the team back to the Admins from the Nobody row", async () => {
    page.brief = BRIEF;
    page.answer = { ok: true, status: 200, data: { holder: null } };
    render(<Pane sight={ADMIN} />);
    fireEvent.click(screen.getByRole("button", { name: "Assign…" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Nobody: back to Acme Ltd's Admins" }));
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0].body).toEqual({ holderId: null, from: "jo" });
  });

  it("draws who holds it now beside the refusal where someone changed it first", async () => {
    page.brief = BRIEF;
    page.answer = { ok: false, status: 409, data: { error: "Priya Shah holds Payments platform now.", holder: { id: "priya", name: "Priya Shah" } }, line: "Priya Shah holds Payments platform now." };
    render(<Pane sight={ADMIN} />);
    fireEvent.click(screen.getByRole("button", { name: "Assign…" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: /Sam Okafor/ }));
    expect((await screen.findByRole("alert")).textContent).toBe("Couldn't assign: Priya Shah holds Payments platform now.");
    expect(screen.getByText(/waiting 12 days\./).parentElement!.textContent).toMatch(/^PS/);
  });

  it("names someone not in afk yet by name and email address, its press locked until both are given", async () => {
    page.brief = BRIEF;
    page.answer = { ok: true, status: 200, data: { holder: { id: "pending:e1", name: "Nia Ade" } } };
    render(<Pane sight={ADMIN} />);
    fireEvent.click(screen.getByRole("button", { name: "Assign…" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Someone not in afk yet…" }));
    const dialog = screen.getByRole("dialog", { name: "Someone not in afk yet" });
    const opened = { words: dialog.textContent?.includes("Who holds Payments platform, by name and email address."), presses: within(dialog).getAllByRole("button").map((b) => b.textContent), locked: within(dialog).getByRole("button", { name: "Name them" }).getAttribute("aria-disabled") };
    expect(opened).toEqual({ words: true, presses: ["Cancel", "Name them"], locked: "true" });
    fireEvent.change(within(dialog).getByLabelText("Their name"), { target: { value: "Nia Ade" } });
    fireEvent.change(within(dialog).getByLabelText("Their email address"), { target: { value: "nia@acme.example" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Name them" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    // What the press sent, and the foot naming them as the team's page does.
    expect({ sent, named: document.body.textContent?.includes("Nia Ade · Guest · hasn't signed in yet.") }).toMatchObject({ sent: [{ method: "PUT", url: "/api/teams/t1/holder", body: { pending: { name: "Nia Ade", email: "nia@acme.example" }, from: "jo" } }], named: true });
    await expectAccessible(document.body, "TeamPane: Assign…");
  });

  it("draws no Assign… for a reader who doesn't steer at the client, and the no-longer-waiting line in place of the presses and foot once left", () => {
    page.brief = BRIEF;
    render(<Pane sight={JO} />);
    expect(screen.queryByRole("button", { name: "Assign…" })).toBeNull();
    cleanup();
    render(<Pane sight={ADMIN} left="This is no longer waiting on you. It moves to History when you open something else." />);
    const text = document.body.textContent ?? "";
    const drawn = { left: text.includes("This is no longer waiting on you. It moves to History when you open something else."), assign: screen.queryByRole("button", { name: "Assign…" }), raise: screen.queryByRole("button", { name: "Mark raised…" }), foot: text.includes("waiting 12 days") };
    expect(drawn).toEqual({ left: true, assign: null, raise: null, foot: false });
  });
});
