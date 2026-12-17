// @vitest-environment jsdom
//
// AFK-14295. A request's own pieces of its page, as the request page design
// draws them before the team's Inbox item exists (request-before-c.html):
// the pills, the byline, Needed by, the need, why and what we know, Details'
// rows and History, in each position part B builds, and read as accessible
// to axe.

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { format } from "date-fns/format";
import type { RequestView } from "@/lib/domain/requests";
import { expectAccessible } from "./test-a11y";
import { RequestBody, RequestByline, RequestDetails, RequestHistory, RequestNeededBy, RequestPills, requestPosition } from "./RequestParts";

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

const OPEN = { state: "open" as const, createdAt: "2026-12-09T10:00:00.000Z" };

function Page({ todo, view }: { todo: { state: "open" | "closed"; createdAt: string }; view: RequestView }) {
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
    const closed = { state: "closed" as const, createdAt: OPEN.createdAt };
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
