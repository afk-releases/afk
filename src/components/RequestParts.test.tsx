// @vitest-environment jsdom
//
// AFK-14295. A request's own pieces of its page, as the request page design
// draws them before the team's Inbox item exists (request-before-c.html):
// the pills, the byline, Needed by, the need, why and what we know, Details'
// rows and History, in each position part B builds, and read as accessible
// to axe.

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { format } from "date-fns/format";
import { momentNearWords } from "@/lib/moment-words";
import type { RequestView } from "@/lib/domain/requests";
import { expectAccessible } from "./test-a11y";
vi.mock("./ScopeProvider", () => ({ useScope: () => ({ scope: { kind: "client", id: "c1", slug: "acme", name: "Acme Ltd" } }) }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: () => {} }), usePathname: () => "/todos/ACME-161", useSearchParams: () => new URLSearchParams() }));

const { RequestBody, RequestByline, RequestDetails, RequestHistory, RequestNeededBy, RequestPills, requestPosition } = await import("./RequestParts");
const { SightProvider } = await import("./SightProvider");

afterEach(cleanup);

const VIEW: RequestView = {
  kind: "know",
  need: "Whether the payments API can pay one refund back to two cards, when the order was paid with two.",
  why: "Refunds within 30 days go back to the cards that paid.",
  known: [
    { line: "A refund names one payment, and each card in a split order is its own payment.", source: "Refunds in the payments API's docs" },
    { line: "Shoppers have been able to pay with two cards since July.", source: "src/checkout/split-payment.ts in acme-shop" },
  ],
  team: { id: "t1", name: "Payments platform", href: "/c/acme/teams/t1", holder: "Jo Bell" },
  neededBy: { now: true, work: "ACME-131" },
  tracker: null,
  closed: null,
};

const OPEN = { id: "r1", title: "Can one refund be split across two cards?", state: "open" as const, createdAt: "2026-12-09T10:00:00.000Z" };

function Page({ todo, view }: { todo: typeof OPEN | (Omit<typeof OPEN, "state"> & { state: "closed" }); view: RequestView }) {
  return (
    <main>
      <h1>A request</h1>
      <RequestPills todo={todo} view={view} />
      <RequestByline view={view} />
      <RequestNeededBy view={view} />
      <RequestBody todo={todo} view={view} />
      <dl>
        <RequestDetails view={view} />
      </dl>
      <RequestHistory todo={todo} view={view} filedBy="ACME-131" />
    </main>
  );
}

describe("a request's page before the team's Inbox item (AFK-14295)", () => {
  it("reads Not raised, its team and holder, Needed now, the need, why and what we know, and its Filed row", async () => {
    render(<Page todo={OPEN} view={VIEW} />);
    expect(screen.getByText("Request · To know")).toBeTruthy();
    expect(screen.getByText("Not raised")).toBeTruthy();
    expect(screen.getAllByRole("link", { name: "Payments platform" }).map((a) => a.getAttribute("href"))).toEqual(["/c/acme/teams/t1", "/c/acme/teams/t1"]);
    expect(document.body.textContent).toContain("For Payments platform · held by Jo Bell");
    // Details names who holds it in the team screens' words (AFK-14975).
    expect(screen.getByText("Who holds it").nextElementSibling!.textContent).toBe("Jo Bell");
    expect(document.body.textContent).toContain("Needed now · the Do on ACME-131 is parked on it");
    expect(screen.getByText(VIEW.need)).toBeTruthy();
    expect(screen.getByText("What we already know")).toBeTruthy();
    expect(document.body.textContent).toContain("From Refunds in the payments API's docs");
    expect(document.body.textContent).toContain("Filed, not raised");
    expect(document.body.textContent).toContain("by ACME-131");
    // Before part C, the page offers no press of its own.
    expect(screen.queryByRole("button")).toBeNull();
    await expectAccessible(document.body, "RequestParts");
  });

  it("reads a hard date the team set, and Plan's start for the waiting work, where no Do is parked on it", () => {
    render(<RequestNeededBy view={{ ...VIEW, neededBy: { date: "2027-03-01", set: "team", source: "their deprecation notice" } }} />);
    expect(document.body.textContent).toBe("Needed by 1 Mar 2027 · a date the team set (their deprecation notice)");
    cleanup();
    render(<RequestNeededBy view={{ ...VIEW, neededBy: { date: "2026-12-19T09:00:00.000Z", set: "plan", work: "ACME-152" } }} />);
    // The start is a moment, said as the reader's own day.
    expect(document.body.textContent).toBe(`Needed by ${format(new Date("2026-12-19T09:00:00.000Z"), "d MMM")} · from when ACME-152 is due to start`);
  });

  it("reads each closing, What we knew before once closed, and no Needed by", () => {
    const closed = { ...OPEN, state: "closed" as const };
    expect(requestPosition(closed, { ...VIEW, closed: { how: "no", reason: "One URL per merchant", at: "2026-12-09T12:00:00.000Z" } }).word).toBe("Closed: they said no");
    expect(requestPosition(closed, { ...VIEW, closed: { how: "unneeded", reason: null, at: "2026-12-09T12:00:00.000Z" } }).word).toBe("Closed because no work needs it");
    render(<Page todo={closed} view={{ ...VIEW, neededBy: null, closed: { how: "no", reason: "One URL per merchant", at: "2026-12-09T12:00:00.000Z" } }} />);
    expect(screen.getByText("What we knew before")).toBeTruthy();
    expect(document.body.textContent).toContain("Closed: they said no");
    expect(document.body.textContent).toContain("One URL per merchant");
    expect(document.body.textContent).not.toContain("Needed");
  });

  it("reads a request raised in their tracker, with its issue's lines and its Tracker row", async () => {
    const tracker: RequestView["tracker"] = {
      need: {
        ref: "ACME-170",
        id: "l1",
        title: "Allow the shop's staging callback URL",
        state: "open",
        outcome: null,
        productId: "p2",
        productName: "payments-api",
        issue: { key: "PAY-1482", url: "https://tracker.example/PAY-1482", tool: "Jira", raw: "To Do", movedAt: null, restricted: false, gone: null, replies: [] },
      },
      filedAt: "2026-12-09T10:00:00.000Z",
    };
    render(<Page todo={OPEN} view={{ ...VIEW, kind: "have_done", tracker }} />);
    expect(screen.getByText("Request · To have done")).toBeTruthy();
    expect(document.body.textContent).toContain("in their Jira as PAY-1482");
    expect(screen.getByText("In their tracker")).toBeTruthy();
    expect(document.body.textContent).toContain("PAY-1482 in payments-api's Jira");
    expect(document.body.textContent).toContain("payments-api’s Jira");
    expect(document.body.textContent).toContain("Raised in their Jira as PAY-1482");
    await expectAccessible(document.body, "RequestParts");
  });
});

// AFK-14296. The pieces the team's Inbox item gives a request's page (the
// request page design's part C): the Raised and Answered positions, the
// amber stall line, Mark raised… and Record an answer… for whoever may press,
// the answer and no blocks with Correct it…, and History's raise, answer and
// correction rows.
describe("a request's page with the team's Inbox item (AFK-14296)", () => {
  const HOLDER: RequestView["team"] = { id: "t1", name: "Payments platform", href: "/c/acme/teams/t1", holder: "Jo Bell", holderId: "jo", clientId: "c1", holds: true, inboxHref: "/c/acme/inbox?item=team%3At1" };
  const raise = (at: string, how: "meeting" | "teams") => ({ id: `r-${at}`, at, how, by: { id: "jo", name: "Jo Bell" }, conversationId: null });
  const answer = { id: "a1", at: "2026-12-04T10:00:00.000Z", how: "meeting" as const, by: { id: "jo", name: "Jo Bell" }, conversationId: "c1", words: "Retries for 24 hours, backing off to hourly.", saidBy: "Dev Patel", fullness: "full" as const, corrects: null, recordedAt: "2026-12-04T11:00:00.000Z" };
  /** Jo, a Member at a product of the client alone, who holds the team. */
  const JO = { all: null, clients: {}, products: { p1: "member" as const } };
  const VIEWER = { all: null, clients: { c1: "viewer" as const }, products: {} };

  it("reads Not raised with Mark raised… first for its holder, and Open the team's Inbox item", () => {
    render(
      <SightProvider sight={JO}>
        <Page todo={OPEN} view={{ ...VIEW, team: HOLDER, events: { raises: [], answers: [] } }} />
      </SightProvider>,
    );
    expect(screen.getAllByRole("button").map((b) => b.textContent)).toEqual(["Mark raised…", "Record an answer…"]);
    expect(screen.getByRole("link", { name: "Open the team’s Inbox item" }).getAttribute("href")).toBe("/c/acme/inbox?item=team%3At1");
  });

  it("reads Raised with its latest raise, the amber line counted from the first, and Record an answer… first", async () => {
    const view = { ...VIEW, team: HOLDER, events: { raises: [raise("2026-12-04T10:00:00.000Z", "meeting"), raise("2026-12-08T10:00:00.000Z", "teams")], answers: [] }, stall: "Raised 11 days ago, last on 8 Dec, no answer", nextConversationAt: "2026-12-18T10:00:00.000Z" };
    render(
      <SightProvider sight={JO}>
        <Page todo={OPEN} view={view} />
      </SightProvider>,
    );
    expect(screen.getByText("Raised 8 Dec on Teams")).toBeTruthy();
    expect(document.body.textContent).toContain("Raised 11 days ago, last on 8 Dec, no answer.");
    // The stall line is the one a Team draws (AFK-14975), its next conversation through momentNearWords, never a bare time.
    expect(screen.getByText("Raised 11 days ago, last on 8 Dec, no answer.").parentElement!.className).toContain("py-1.5");
    expect(document.body.textContent).toContain(`Next conversation with Payments platform: ${momentNearWords("2026-12-18T10:00:00.000Z")}.`);
    expect(momentNearWords("2026-12-18T10:00:00.000Z")).toMatch(/^18 Dec(?: 2026)?, \d\d:\d\d$/);
    expect(screen.getAllByRole("button").map((b) => b.textContent)).toEqual(["Record an answer…", "Mark raised…"]);
    // History lists both raises beside the filing.
    expect(document.body.textContent).toContain("Raised at a meeting");
    expect(document.body.textContent).toContain("Raised on Teams");
    await expectAccessible(document.body, "RequestParts");
  });

  it("leads a closed request with the answer, its source and Correct it… for its holder, and History's answer and correction rows", async () => {
    const corrected = { ...answer, id: "a2", words: "Retries for 48 hours.", corrects: "a1", recordedAt: "2026-12-05T11:00:00.000Z" };
    const view = { ...VIEW, team: HOLDER, neededBy: null, closed: { how: "answered" as const, reason: null, at: "2026-12-05T11:00:00.000Z" }, events: { raises: [raise("2026-12-04T09:00:00.000Z", "meeting")], answers: [answer, corrected] } };
    render(
      <SightProvider sight={JO}>
        <Page todo={{ ...OPEN, state: "closed" }} view={view} />
      </SightProvider>,
    );
    expect(screen.getByText("Answered 4 Dec at a meeting")).toBeTruthy();
    expect(screen.getByText("The answer")).toBeTruthy();
    expect(screen.getByText("Retries for 48 hours.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Correct it…" })).toBeTruthy();
    expect(document.body.textContent).toContain("Answered at a meeting (since corrected)");
    expect(document.body.textContent).toContain("Corrected: Answered at a meeting");
    await expectAccessible(document.body, "RequestParts");
  });

  it("leads a request closed on a no with their answer, and says what afk did", () => {
    const no = { ...answer, words: "One URL per merchant; fan it out on your side.", saidBy: "Hannah Webb", fullness: "no" as const };
    render(
      <SightProvider sight={JO}>
        <Page todo={{ ...OPEN, state: "closed" }} view={{ ...VIEW, team: HOLDER, neededBy: null, closed: { how: "no", reason: "One URL per merchant", at: answer.at }, events: { raises: [], answers: [no] } }} />
      </SightProvider>,
    );
    expect(screen.getByText("Their answer")).toBeTruthy();
    expect(document.body.textContent).toContain("afk told the Do on each piece of work that waited on it");
    expect(document.body.textContent).toContain("They said no at a meeting");
  });

  it("gives a Viewer who holds no team no press, and the Viewer's line", () => {
    render(
      <SightProvider sight={VIEWER}>
        <Page todo={OPEN} view={{ ...VIEW, team: { ...HOLDER, holds: false }, events: { raises: [], answers: [] } }} />
      </SightProvider>,
    );
    expect(screen.queryAllByRole("button")).toEqual([]);
    expect(document.body.textContent).toContain("You can read this, not change it.");
  });

  it("gives an Admin the presses only while nobody holds the team", () => {
    const ADMIN = { all: null, clients: { c1: "admin" as const }, products: {} };
    render(
      <SightProvider sight={ADMIN}>
        <Page todo={OPEN} view={{ ...VIEW, team: { ...HOLDER, holds: false, holderId: null, holder: null }, events: { raises: [], answers: [] } }} />
      </SightProvider>,
    );
    expect(screen.getAllByRole("button").map((b) => b.textContent)).toEqual(["Mark raised…", "Record an answer…"]);
    cleanup();
    render(
      <SightProvider sight={ADMIN}>
        <Page todo={OPEN} view={{ ...VIEW, team: { ...HOLDER, holds: false }, events: { raises: [], answers: [] } }} />
      </SightProvider>,
    );
    expect(screen.queryAllByRole("button")).toEqual([]);
  });
});

describe("a request's page after a tidy (AFK-14298)", () => {
  const CLOSED = { ...OPEN, state: "closed" as const };

  it("reads a merged request as closed into the one kept, and History names the tidy that merged it", () => {
    const view: RequestView = { ...VIEW, closed: { how: "merged", reason: "Merged into ACME-160", at: "2026-12-17T10:00:00.000Z", into: { id: "r0", ref: "ACME-160", productId: "p1" }, tidiedFor: "2026-12-18T10:00:00.000Z" }, mergedInto: { ref: "ACME-160", productName: "acme-shop" } };
    render(<Page todo={CLOSED} view={view} />);
    // The pill, and History's closing row.
    expect(screen.getAllByText("Closed: merged into ACME-160")).toHaveLength(2);
    expect(document.body.textContent).toContain("by afk, tidying for the 18 Dec conversation");
    expect([null, { ref: null, productName: "acme-shop" }].map((mergedInto) => requestPosition(CLOSED, { ...view, mergedInto }).word)).toEqual([
      "Closed: merged into a request on a product you can't see",
      "Closed: merged into a request on acme-shop",
    ]);
  });

  it("names on the kept request what was merged into it", () => {
    render(<Page todo={OPEN} view={{ ...VIEW, mergedFrom: { named: [{ ref: "ACME-162", productName: "acme-billing" }], hidden: 0 } }} />);
    expect(document.body.textContent).toContain("Merged from ACME-162 (acme-billing)");
  });

  it("reads an answer found elsewhere with where, and afk and the conversation it tidied for as who recorded it", () => {
    const answer = { id: "a8", at: "2026-12-17T10:00:00.000Z", how: "elsewhere" as const, source: { kind: "todo" as const, todoId: "r5", ref: "ACME-155", productId: "p1", productName: "acme-shop", tidiedFor: "2026-12-18T10:00:00.000Z" }, by: null, conversationId: null, words: "Done on Monday", saidBy: "ACME-155", fullness: "full" as const, corrects: null, recordedAt: "2026-12-17T10:00:00.000Z" };
    const view: RequestView = { ...VIEW, closed: { how: "answered", reason: "Answered in ACME-155: Done on Monday", at: "2026-12-17T10:00:00.000Z" }, events: { raises: [], answers: [answer] } };
    render(<Page todo={CLOSED} view={view} />);
    expect(screen.getByText("Answered 17 Dec elsewhere")).toBeTruthy();
    // The answer's block, then History's row.
    expect(document.body.textContent).toMatch(/Answered in ACME-155, 17 DecRecorded by afk, tidying for the 18 Dec conversation[\s\S]*Answered in ACME-155by afk, tidying for the 18 Dec conversation/);
  });
});
