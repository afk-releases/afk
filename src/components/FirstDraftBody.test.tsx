// @vitest-environment jsdom
//
// AFK-3547: a signed document's first draft in its Inbox pane. Text reads
// whole with Accept, Change it… and Decline…; an Architecture shows its views
// small, each opening the Architect page at that view, with Review it in
// Accept's place, and on a phone a Decline named "Decline" (boards 1 and 4).

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StatusFailureContext } from "./useStatusFailure";
import type { AmendmentDetail, LeanInboxItem } from "@/lib/domain/activity";
import { expectAccessible } from "./test-a11y";

const NAV = { nav: { clients: [{ products: [{ id: "p1", slug: "fixture-shop" }] }] } };
let status: typeof NAV | null = NAV;
vi.mock("./StatusProvider", () => ({ useAppStatus: () => status }));
vi.mock("./useWrite", () => ({ useWrite: () => async () => ({ ok: true, status: 200, data: {} }) }));

const { FirstDraftBody } = await import("./FirstDraftBody");

afterEach(() => {
  cleanup();
  status = NAV;
});

const VIEWS = [
  "## Context",
  "```mermaid",
  "C4Context",
  '  Person(cook, "Cook")',
  '  System(shop, "Fixture shop", "the till")',
  '  Rel(cook, shop, "rings up")',
  "```",
  "## Containers",
  "```mermaid",
  "C4Container",
  '  Container(server, "Server", "Next.js", "the back office")',
  "```",
].join("\n");

const item = { key: "amendment:a1", kind: "amendment", ref: "FIX-9", title: "The shop as it stands", product: { id: "p1", name: "Fixture shop" } } as unknown as LeanInboxItem;

const detail = (over: Partial<AmendmentDetail>): AmendmentDetail => ({
  id: "a1",
  document: "security_lead",
  creates: true,
  oldString: "",
  newString: "## Secrets\n\nNone in logs.",
  replaceAll: false,
  why: "Read the vault's setup.",
  held: [],
  ...over,
});

describe("a first draft's pane", () => {
  it("reads a text first draft whole, with Accept, Change it… and Decline…, as accessible", async () => {
    render(<FirstDraftBody item={item} a={detail({})} onActed={() => {}} />);
    const whole = screen.getByRole("group", { name: "Fixture shop's Security standard, as Accept would write it" });
    expect(whole.textContent).toContain("None in logs.");
    expect(screen.getByText("Read the vault's setup.")).toBeTruthy();
    expect(screen.getByText(/Accept makes this Fixture shop's Security standard, signed by you/)).toBeTruthy();
    expect(screen.getAllByRole("button", { name: /Accept/ }).length).toBeGreaterThan(0);
    expect(screen.getByRole("button", { name: /Change it…/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Decline…" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Decline" })).toBeTruthy();
    await expectAccessible(document.body, "FirstDraftBody");
  });

  it("shows an Architecture's views small, each opening the Architect page at its view, and Review it in Accept's place", async () => {
    render(<FirstDraftBody item={item} a={detail({ document: "architect", newString: VIEWS, why: "**What it found**\n\n- Nothing uses the old queue." })} onActed={() => {}} />);
    // Named by the words it shows, then where it opens (AFK-6858); jsdom draws no width, so both of the count's places read.
    const context = screen.getByRole("link", { name: "Context 2 parts Who uses Fixture shop and what it talks to 2 parts: open it on the Architect page" });
    expect(context.getAttribute("aria-label")).toBeNull();
    expect(context.getAttribute("href")).toBe("/p/fixture-shop/architect?view=context");
    expect(screen.getByRole("link", { name: /^Containers 1 part What Fixture shop runs and stores .*: open it on the Architect page$/ }).getAttribute("href")).toBe("/p/fixture-shop/architect?view=containers");
    expect(screen.queryByRole("link", { name: /Deployment/ })).toBeNull();
    expect(screen.getByText("Who uses Fixture shop and what it talks to")).toBeTruthy();
    expect(screen.getByText("Nothing uses the old queue.")).toBeTruthy();
    expect(screen.getAllByRole("link", { name: "Review it" })[0].getAttribute("href")).toBe("/p/fixture-shop/architect");
    expect(screen.queryByRole("button", { name: /^Accept/ })).toBeNull();
    expect(screen.getByRole("button", { name: "Decline" })).toBeTruthy();
    await expectAccessible(document.body, "FirstDraftBody");
  });

  it("offers neither Accept nor Review it until the status names the Architect page, then Review it (AFK-8508)", async () => {
    status = null;
    const a = detail({ document: "architect", newString: VIEWS });
    const { rerender } = render(<FirstDraftBody item={item} a={a} onActed={() => {}} />);
    expect(screen.queryByRole("button", { name: /Accept/ })).toBeNull();
    expect(screen.queryByRole("link", { name: "Review it" })).toBeNull();
    expect((await screen.findAllByText("Loading…")).length).toBeGreaterThan(0);
    expect(screen.getByRole("button", { name: /Change it…/ })).toBeTruthy();
    status = NAV;
    rerender(<FirstDraftBody item={item} a={a} onActed={() => {}} />);
    expect(screen.getAllByRole("link", { name: "Review it" })[0].getAttribute("href")).toBe("/p/fixture-shop/architect");
    expect(screen.queryByRole("button", { name: /^Accept/ })).toBeNull();
  });

  it("says the status couldn't be read in Review it's place where its first read failed, and offers no Accept (AFK-8508)", () => {
    status = null;
    render(
      <StatusFailureContext.Provider value="afk didn't answer.">
        <FirstDraftBody item={item} a={detail({ document: "architect", newString: VIEWS })} onActed={() => {}} />
      </StatusFailureContext.Provider>,
    );
    const line = screen.getAllByRole("status").find((el) => el.textContent === "afk's status couldn't be read. afk didn't answer.");
    expect(line?.className).toContain("text-muted-foreground");
    expect(screen.queryByRole("button", { name: /Accept/ })).toBeNull();
  });

  it("draws a Working agreement's terms in words, its sections beneath and its text folded, as accessible (AFK-2654, board 2)", async () => {
    const a = detail({
      document: "ops_manager",
      agreement: true,
      newString: "## Terms\n\n```working-agreement\nroles:\n  architect: on\n```",
      why: "Drafted from their CONTRIBUTING.md and the fields PAY asks for.\n\nThey triage on Tuesdays.",
      agreementCard: {
        read: "Drafted from their CONTRIBUTING.md and the fields PAY asks for.",
        terms: [
          { label: "Files in", words: "Jira PAY, as a Task, labelled afk" },
          { label: "Roles", words: "architect on. Tech lead off." },
        ],
        sections: [
          { heading: "What is worth filing", body: "- A change the checkout needs" },
          { heading: "What not to file", body: "- Refactoring suggestions" },
        ],
        accept: "Accepting lets afk file in Jira, as these terms say, and switches on the architect. Until then it files nothing.",
      },
    });
    render(<FirstDraftBody item={item} a={a} onActed={() => {}} />);
    expect(screen.getByText("Drafted from their CONTRIBUTING.md and the fields PAY asks for.")).toBeTruthy();
    const terms = document.querySelector("dl")!;
    expect(terms.textContent).toContain("Files in");
    expect(terms.textContent).toContain("Jira PAY, as a Task, labelled afk");
    expect(screen.getByText("Worth filing")).toBeTruthy();
    expect(screen.getByText("Not to file")).toBeTruthy();
    expect(screen.getByText("They triage on Tuesdays.")).toBeTruthy();
    expect(screen.getByText("The text, line by line")).toBeTruthy();
    expect(screen.getByText(/switches on the architect\. Until then it files nothing\./)).toBeTruthy();
    expect(screen.getByRole("button", { name: /Change it…/ })).toBeTruthy();
    await expectAccessible(document.body, "FirstDraftBody");
  });
});

/*
 * AFK-6983: a rewrite's pane, waiting and settled. Waiting, the version line
 * sits above the new text whole, the why can be left out (the trust todo's
 * page draws it as its body), and the answers follow; settled, an accepted
 * one names both versions and any other folds the text it would have
 * written. Never the old text in red.
 */
describe("a rewrite's pane", () => {
  const rewrite = (over: Partial<AmendmentDetail>): AmendmentDetail =>
    detail({ document: "ops_manager", creates: undefined, rewrite: true, rewrites: { docId: "d1", version: 72, wrote: null }, newString: "## Production\n\nOnly by delivery.", why: "Part 2 maps every section.", ...over });

  it("reads the version line, the new text, the why, the accept line and the answers, in that order, as accessible", async () => {
    const { RewriteBody } = await import("./FirstDraftBody");
    render(<RewriteBody item={item} a={rewrite({})} onActed={() => {}} />);
    expect(screen.getByRole("link", { name: "Read version 72 →" }).getAttribute("href")).toBe("/docs/d1?history=72");
    const text = document.body.textContent!;
    const order = ["What it would write", "In place of version 72, the whole of it.", "Only by delivery.", "Part 2 maps every section.", "Accept makes this text Fixture shop's Ops policy in place of version 72, signed by you: what sessions on it may touch", "Change it…"];
    for (let i = 1; i < order.length; i++) expect(text.indexOf(order[i]), order[i]).toBeGreaterThan(text.indexOf(order[i - 1]));
    expect(screen.getByRole("group", { name: "Fixture shop's Ops policy, as Accept would write it" }).textContent).toContain("Only by delivery.");
    expect(screen.getAllByRole("button", { name: /Accept/ }).length).toBeGreaterThan(0);
    expect(screen.getByRole("button", { name: "Decline…" })).toBeTruthy();
    await expectAccessible(document.body, "RewriteBody");
  });

  it("leaves the why out on the trust todo's page, which draws it once as its body", async () => {
    const { RewriteBody } = await import("./FirstDraftBody");
    render(<RewriteBody item={item} a={rewrite({})} onActed={() => {}} why={false} />);
    expect(screen.queryByText("Part 2 maps every section.")).toBeNull();
    expect(screen.getByText(/In place of version 72/)).toBeTruthy();
  });

  it("names both versions once accepted, and folds the text it would have written otherwise, never a diff", async () => {
    const { RewriteSettled } = await import("./FirstDraftBody");
    const { unmount } = render(<RewriteSettled a={rewrite({ rewrites: { docId: "d1", version: 72, wrote: 73 } })} settled="Accepted by Laurence" />);
    expect(screen.getByText(/Rewrote the Ops policy as version 73, in place of version 72\./)).toBeTruthy();
    expect(screen.getByRole("link", { name: "Read version 72 →" }).getAttribute("href")).toBe("/docs/d1?history=72");
    expect(screen.getByRole("link", { name: "Read version 73 →" }).getAttribute("href")).toBe("/docs/d1?history=73");
    expect(screen.queryByLabelText("removed")).toBeNull();
    await expectAccessible(document.body, "RewriteSettled");
    unmount();
    render(<RewriteSettled a={rewrite({})} settled="Not written: the policy had moved since it was drafted" />);
    expect(screen.getByText(/Not written: the policy had moved since it was drafted\. It no longer waits for an answer\./)).toBeTruthy();
    const fold = screen.getByText("What it would have written").closest("details")!;
    expect(fold.open).toBe(false);
    expect(fold.textContent).toContain("Only by delivery.");
    expect(screen.queryByRole("button", { name: /Accept/ })).toBeNull();
  });
});
