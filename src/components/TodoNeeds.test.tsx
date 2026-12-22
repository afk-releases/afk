// @vitest-environment jsdom
//
// A failed release Verify's open fix holds a delivery target (AFK-2246), and
// its pane says so under *Needed by*: the target, opening Releases, then the
// open todos waiting on it, as the rows a need draws.

import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { ListedTodo, TodoNeed, TodoNeeds } from "@/lib/domain/todos";
import type { RequestSignal } from "@/lib/domain/requests";
import TodoNeedsSections from "./TodoNeeds";
import { expectAccessible } from "./test-a11y";

afterEach(cleanup);

const fix = { id: "t-fix", ref: "AFK-9", title: "Fix the flaw", productId: "p1", state: "open" } as ListedTodo;
const need = (ref: string, title: string): TodoNeed => ({ ref, id: `id-${ref}`, title, state: "open", outcome: null, productId: "p1", productName: "Acme" });

describe("a fix todo's pane", () => {
  it("lists the target it holds and what waits on it under Needed by", () => {
    const needs: TodoNeeds = {
      needs: [],
      neededBy: [need("AFK-3", "Needs the fix directly")],
      holds: [{ target: "hub-infra", productId: "p1", productSlug: "acme", reviewId: "r1", waiting: [need("AFK-4", "The cutover"), need("AFK-5", "A parked Do")] }],
    };
    render(<TodoNeedsSections todo={fix} needs={needs} />);
    const links = screen.getAllByRole("link");
    expect(links.map((a) => a.getAttribute("href"))).toEqual(["/todos/AFK-3", "/p/acme/releases", "/todos/AFK-4", "/todos/AFK-5"]);
    const target = links[1];
    expect(within(target).getByText("hub-infra")).toBeTruthy();
    expect(within(target).getByText("2 waiting")).toBeTruthy();
    expect(target.textContent).toContain("blocked until a version with this fix passes a release Verify");
  });

  it("reads as accessible to axe with needs, what needs it, a hold and what waits behind it (Q8)", async () => {
    const needs: TodoNeeds = {
      needs: [
        need("AFK-1", "An open need"),
        { ...need("AFK-2", "A met need"), state: "closed", outcome: "done" },
        { ...need("FIX-7", "A need on another product"), productId: "p2", productName: "Fixture" },
        { ...need("AFK-6", "A need nobody here can see"), hidden: true },
      ],
      neededBy: [need("AFK-3", "Needs the fix directly")],
      holds: [{ target: "hub-infra", productId: "p1", productSlug: "acme", reviewId: "r1", waiting: [need("AFK-4", "The cutover")] }],
    };
    render(<TodoNeedsSections todo={fix} needs={needs} onCut={async () => {}} behind={[need("AFK-8", "Further down")]} />);
    expect(screen.getByRole("button", { name: "Cut the need on AFK-1" })).toBeTruthy();
    // A row on one line keeps its meta whole; only a stacked row's wraps (AFK-14739).
    expect(screen.getByText("Fixture").className.split(/\s+/)).toEqual(expect.arrayContaining(["shrink-0", "whitespace-nowrap"]));
    await expectAccessible(document.body, "TodoNeeds");
  });

  // AFK-8506: an ask's Behind it claims nothing before its read answers.
  it("reads Loading… where an ask's Behind it rows would go while its read is held", async () => {
    const ask = { ...fix, hold: "ask" } as ListedTodo;
    render(<TodoNeedsSections todo={ask} needs={{ needs: [], neededBy: [need("AFK-3", "Waits on the ask")] }} neededByLabel="Unblocks" behind={null} />);
    expect(screen.getByText("Unblocks")).toBeTruthy();
    expect(await screen.findByText("Loading…")).toBeTruthy();
    expect(screen.queryByText("Behind it")).toBeNull();
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("reads the shared line where an ask's Behind it rows would go once its read failed", () => {
    const ask = { ...fix, hold: "ask" } as ListedTodo;
    render(<TodoNeedsSections todo={ask} needs={{ needs: [], neededBy: [] }} neededByLabel="Unblocks" behind={null} behindFailure="afk couldn't be reached." />);
    const line = screen.getByRole("status");
    expect(line.textContent).toBe("What it unblocks couldn't be read. afk couldn't be reached.");
    expect(line.className).toContain("text-muted-foreground");
    expect(screen.queryByText("Behind it")).toBeNull();
    expect(screen.queryByText("Loading…")).toBeNull();
  });

  it("draws no Needed by for a todo that neither is needed nor holds", () => {
    render(<TodoNeedsSections todo={fix} needs={{ needs: [], neededBy: [] }} />);
    expect(screen.queryByRole("link")).toBeNull();
  });
});

describe("a need on another team's issue (AFK-2656, board 5)", () => {
  const linked: TodoNeed = {
    ...need("HF-212", "POST /payments: add an idempotency key"),
    productId: "p2",
    productName: "Payments API",
    issue: {
      key: "PAY-1482",
      url: "https://example.atlassian.net/browse/PAY-1482",
      tool: "Jira",
      raw: "In Review [indeterminate]",
      movedAt: new Date(Date.now() - 2 * 3600_000).toISOString(),
      restricted: false,
      gone: null,
      replies: [
        { author: "Dana Whitfield", body: "Could it be a header?", at: new Date(Date.now() - 3 * 3600_000).toISOString(), byAfk: false, forRef: null },
        { author: "afk-payments", body: "Yes, a header suits checkout too.", at: new Date(Date.now() - 2 * 3600_000).toISOString(), byAfk: true, forRef: "CHK-412" },
      ],
    },
  };

  it("says where the issue is, its state and when it moved, links out, and draws the replies with afk's as a muted row", async () => {
    render(<TodoNeedsSections todo={fix} needs={{ needs: [linked], neededBy: [] }} />);
    expect(screen.getByText("PAY-1482 in Payments API's Jira · in review · updated 2 hours ago")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Open in Jira" }).getAttribute("href")).toBe("https://example.atlassian.net/browse/PAY-1482");
    expect(screen.getByText("On PAY-1482")).toBeTruthy();
    expect(screen.getByText("2 replies")).toBeTruthy();
    expect(screen.getByText("Dana Whitfield")).toBeTruthy();
    expect(screen.getByText("Could it be a header?").className).toContain("border");
    const afk = screen.getByText("Yes, a header suits checkout too.");
    expect(afk.className).not.toContain("border");
    expect(afk.closest("li")!.textContent).toContain("afk · for CHK-412");
    await expectAccessible(document.body, "TodoNeeds");
  });

  it("draws no link and no replies for a restricted issue", () => {
    render(<TodoNeedsSections todo={fix} needs={{ needs: [{ ...linked, issue: { ...linked.issue!, restricted: true, url: null, replies: [] } }], neededBy: [] }} />);
    expect(screen.queryByRole("link", { name: "Open in Jira" })).toBeNull();
    expect(screen.queryByText("On PAY-1482")).toBeNull();
  });

  it("says when afk can no longer follow it", () => {
    render(<TodoNeedsSections todo={fix} needs={{ needs: [{ ...linked, issue: { ...linked.issue!, gone: "PAY-1482 was deleted", replies: [] } }], neededBy: [] }} />);
    expect(screen.getByText("afk can no longer follow it: PAY-1482 was deleted.")).toBeTruthy();
    expect(screen.queryByText("On PAY-1482")).toBeNull();
  });
});

// AFK-14299: a request under Needs says where it stands with its team, and one raised in a team's tracker draws its issue's lines.
describe("a request under Needs", () => {
  const signal = (over: Partial<RequestSignal> = {}): RequestSignal => ({
    id: "id-ACME-160",
    ref: "ACME-160",
    team: "Payments platform",
    holder: { id: "jo", name: "Jo Bell" },
    place: "raised",
    filedAt: new Date(Date.now() - 20 * 86_400_000).toISOString(),
    firstRaisedAt: new Date(Date.now() - 12 * 86_400_000).toISOString(),
    latestRaisedAt: new Date(Date.now() - 12 * 86_400_000).toISOString(),
    answeredAt: null,
    closedAt: null,
    stalled: true,
    ...over,
  });

  it("puts its position on its row, and the tracker's lines and replies beneath", async () => {
    const tracked: TodoNeed = {
      ...need("ACME-159", "Allow the staging callback URL"),
      request: signal({ id: "id-ACME-159", ref: "ACME-159", firstRaisedAt: new Date(Date.now() - 6 * 86_400_000).toISOString() }),
      issueProductName: "payments-api",
      issue: { key: "PAY-1482", url: "https://tracker.example/PAY-1482", tool: "Jira", raw: "To Do", movedAt: null, restricted: false, gone: null, replies: [{ author: "hannah", body: "Looking at it.", at: new Date().toISOString(), byAfk: false, forRef: null }] },
    };
    const needs: TodoNeeds = { needs: [{ ...need("ACME-160", "Which refund API version stays?"), request: signal() }, tracked], neededBy: [] };
    const { container } = render(<TodoNeedsSections todo={fix} needs={needs} />);
    expect(container.textContent).toContain("Raised 12 days ago, no answer");
    // Its position runs long, so its row keeps two lines at every width, the title under it, never squeezed beside it.
    const row = screen.getByRole("link", { name: /ACME-160/ });
    expect(row.querySelector("span.mt-0\\.5")?.textContent).toBe("Which refund API version stays?");
    expect(row.querySelector("span.mt-0\\.5")?.className).not.toContain("lg:hidden");
    // Its position wraps at its spaces beside the whole ref, never running under the row's Cut the need press (AFK-14739).
    const meta = screen.getByText("Raised 12 days ago, no answer").className.split(/\s+/);
    expect(meta).toEqual(expect.arrayContaining(["min-w-0", "text-right"]));
    expect(meta).not.toContain("whitespace-nowrap");
    expect(meta).not.toContain("shrink-0");
    const token = screen.getByText("ACME-160").className.split(/\s+/);
    expect(token).toEqual(expect.arrayContaining(["shrink-0", "whitespace-nowrap"]));
    expect(container.textContent).toContain("Raised 6 days ago, no answer");
    // Its issue says it is in the tracker of the product the team runs, not the waiting work's.
    expect(container.textContent).toContain("PAY-1482 in payments-api's Jira");
    expect(container.textContent).toContain("Looking at it.");
    await expectAccessible(document.body, "TodoNeeds: a request's stacked row");
  });

  it("says an answered one's day in place of the struck closed word", () => {
    const answered = new Date(Date.now() - 2 * 86_400_000).toISOString();
    const needs: TodoNeeds = { needs: [{ ...need("ACME-158", "Confirm the retry window"), state: "closed", outcome: "done", request: signal({ place: "answered", answeredAt: answered, closedAt: answered, stalled: false }) }], neededBy: [] };
    const { container } = render(<TodoNeedsSections todo={fix} needs={needs} />);
    expect(container.textContent).toMatch(/Answered \d{1,2} [A-Z][a-z]{2}/);
  });
});

// AFK-14300: an Ask under Needs says where its person stands on it, once one is set.
describe("an Ask under Needs", () => {
  it("puts whose word it is and the state on its row, and nothing for Not started", () => {
    const at = new Date().toISOString();
    const by = { id: "jo", name: "Jo Bell" };
    const needs: TodoNeeds = {
      needs: [
        { ...need("ACME-150", "Submit the change form"), person: { state: "blocked", at, by, block: { on: "person", person: { id: "ana", name: "Ana Ruiz" }, why: "x" }, told: null, writing: null } },
        need("ACME-151", "Sign the order form"),
      ],
      neededBy: [],
    };
    render(<TodoNeedsSections todo={fix} needs={needs} />);
    expect(screen.getByRole("link", { name: /ACME-150/ }).textContent).toContain("Jo Bell · blocked on Ana Ruiz since today");
    expect(screen.getByRole("link", { name: /ACME-151/ }).textContent).not.toContain("since");
  });
});
