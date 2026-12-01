import { describe, expect, it } from "vitest";
import type { InboxItem } from "./domain/activity";
import { inboxItemHref } from "./inbox-format";

function item(over: Partial<InboxItem>): InboxItem {
  return {
    key: "k",
    kind: "ask",
    ref: "AFK-1",
    title: "t",
    product: { id: "p1", name: "afk" },
    client: null,
    from: { lead: "afk", trail: null },
    subject: "s",
    snippet: "",
    count: 1,
    at: "2026-10-12T08:00:00.000Z",
    due: null,
    unblocks: [],
    behind: 0,
    unread: false,
    settled: null,
    ...over,
  };
}

const slugs = (id: string) => (id === "p1" ? "afk" : undefined);

describe("inboxItemHref (AFK-835)", () => {
  it("opens an ask's todo on its own page", () => {
    expect(inboxItemHref(item({ kind: "ask" }), slugs)).toBe("/todos/AFK-1");
  });

  it("opens a question's asker, settled ones by their pane's session", () => {
    const q = item({
      kind: "question",
      question: { sessionId: "s1" } as InboxItem["question"],
    });
    expect(inboxItemHref(q, slugs)).toBe("/sessions/s1");
    expect(inboxItemHref(item({ kind: "question", session: { id: "s2", title: "", href: null } }), slugs)).toBe(
      "/sessions/s2",
    );
  });

  it("opens a stuck session, or its todo where a parked Do has none", () => {
    const stuck = (sessionId: string | null) =>
      item({
        kind: "stuck",
        stuck: { why: "parked", sessionId, todoId: "t", live: false, href: null, lastSaid: null, line: null },
      });
    expect(inboxItemHref(stuck("s3"), slugs)).toBe("/sessions/s3");
    expect(inboxItemHref(stuck(null), slugs)).toBe("/todos/AFK-1");
  });

  it("opens an amendment's trust todo, or the ops manager without one", () => {
    expect(inboxItemHref(item({ kind: "amendment" }), slugs)).toBe("/todos/AFK-1");
    expect(inboxItemHref(item({ kind: "amendment", ref: null }), slugs)).toBe("/p/afk/ops-manager");
  });

  it("opens a demo's product manager, by the old link where the slug is unknown", () => {
    expect(inboxItemHref(item({ kind: "demo", ref: null }), slugs)).toBe("/p/afk/product-manager");
    expect(
      inboxItemHref(item({ kind: "demo", ref: null, product: { id: "p2", name: "x" } }), slugs),
    ).toMatch(/^\/products\/p2\?tab=/);
  });
});
