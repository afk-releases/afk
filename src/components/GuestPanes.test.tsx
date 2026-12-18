// @vitest-environment jsdom
//
// AFK-14304. A Guest's panes (the Guest design, a023f000 version 3): an Ask
// assigned to them, read from its Guest route, with Done and Can't do this…
// alone and what it unblocks as plain words; and a question that names
// them, its words and options and Send.

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { LeanInboxItem } from "@/lib/domain/activity";
import type { GuestAsk } from "@/lib/guest-ask";
import type { Todo } from "@/lib/domain/todos";
import { expectAccessible } from "./test-a11y";

const page: { ask: GuestAsk | null } = { ask: null };
const sent: { url: string; method?: string; body?: unknown }[] = [];
vi.mock("@/lib/client-data", async (actual) => ({
  ...(await actual<typeof import("@/lib/client-data")>()),
  useDetail: () => ({ data: page.ask, failure: null, missing: false, refresh: async () => {} }),
  mutate: async (url: string, opts: { method?: string; body?: unknown } = {}) => {
    sent.push({ url, ...opts });
    return { ok: true, status: 200, data: {} };
  },
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: () => {} }), usePathname: () => "/c/acme/inbox", useSearchParams: () => new URLSearchParams() }));
vi.mock("./ScopeProvider", () => ({ useScope: () => ({ scope: { kind: "client", id: "c1", slug: "acme", name: "Acme Ltd" } }) }));

const { GuestAskPane, GuestQuestionPane } = await import("./GuestPanes");
const { SightProvider } = await import("./SightProvider");
const { guestTodo } = await import("@/lib/guest-ask");

afterEach(() => {
  cleanup();
  sent.length = 0;
});

const MARIA = { all: null, clients: {}, products: {}, guest: ["c1"] };

const ASK: Todo = guestTodo({
  id: "a1",
  ref: "ACME-151",
  productId: "p1",
  title: "Submit the brand team's content request form",
  body: "Brand and content take wording changes only through their form.",
  state: "open",
  outcome: null,
  createdAt: "2026-12-15T10:00:00.000Z",
  updatedAt: "2026-12-15T10:00:00.000Z",
  closedAt: null,
  hold: "ask",
  holdAction: null,
  askSteps: [{ text: "Open the form." }, { text: "Submit it, and type the request number.", fields: [{ kind: "text", name: "number", label: "Request number", example: "BC-2041" }] }],
  askDue: null,
  sentBackAt: null,
  sentBackReason: null,
  sentBackStep: null,
  sentBackBy: null,
  askRaisedAt: null,
  askTicks: null,
  askTicksRewrite: null,
} as unknown as Todo);

const item = (over: Partial<LeanInboxItem>): LeanInboxItem =>
  ({
    key: "ask:a1",
    kind: "ask",
    ref: "ACME-151",
    title: ASK.title,
    product: { id: "p1", name: "acme-shop" },
    client: null,
    from: { lead: "acme-shop ops manager", trail: null },
    subject: ASK.title,
    snippet: "",
    count: 1,
    at: "2026-12-15T10:00:00.000Z",
    due: null,
    unblocks: [],
    behind: 0,
    unread: false,
    settled: null,
    why: "Assigned to you by Sam Okafor",
    ...over,
  }) as LeanInboxItem;

describe("a Guest's Ask (AFK-14304)", () => {
  it("draws the Ask whole, Done and Can't do this… alone, and what it unblocks as plain words", async () => {
    page.ask = { todo: ASK, product: "acme-shop", unblocks: [{ title: "Show VAT on the basket page", product: "acme-shop" }], hidden: 1 };
    render(
      <SightProvider sight={MARIA}>
        <GuestAskPane item={item({})} onActed={async () => {}} />
      </SightProvider>,
    );
    expect(screen.getByText("ACME-151").closest("a")).toBeNull();
    expect(screen.getByRole("group", { name: "What you can do with this ask" }).textContent).toBe("DoneCan't do this…");
    expect(screen.getByText("Show VAT on the basket page").closest("a")).toBeNull();
    expect(document.body.textContent).toContain("And a piece of work you can't open");
    fireEvent.change(screen.getByLabelText("Request number"), { target: { value: "BC-2041" } });
    fireEvent.click(screen.getByRole("button", { name: /Done/ }));
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toMatchObject({ method: "PATCH", url: "/api/todos/a1", body: { state: "closed", outcome: "done", answers: { 2: { number: "BC-2041" } } } });
    await expectAccessible(document.body, "GuestPanes ask");
  });
});

describe("a question that names a Guest (AFK-14304)", () => {
  const question = item({
    key: "questions:s1",
    kind: "question",
    ref: null,
    product: null,
    why: "Waiting on you · it asks you",
    question: { id: "q1", question: "Does Brand and content want the VAT line in bold?", header: "VAT line style", multiSelect: false, options: [{ label: "Bold" }, { label: "Plain" }], forwardedBy: null, why: null, canvasUrl: null, design: null, hasImage: false, hand: null, toPerson: { id: "maria", name: "Maria Costa" }, sessionId: "", sessionHref: null, todoId: null },
  });

  it("draws its words and options, and sends the one picked", async () => {
    render(
      <SightProvider sight={MARIA}>
        <GuestQuestionPane item={question} onActed={async () => {}} />
      </SightProvider>,
    );
    expect(screen.getByRole("heading", { name: "Does Brand and content want the VAT line in bold?" })).toBeTruthy();
    // Nothing picked, nothing sent.
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(sent).toHaveLength(0);
    fireEvent.click(screen.getByRole("radio", { name: "Bold" }));
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toMatchObject({ method: "POST", url: "/api/questions/q1/answer", body: { labels: ["Bold"], otherText: null } });
    await expectAccessible(document.body, "GuestPanes question");
  });
});
