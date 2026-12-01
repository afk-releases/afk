// @vitest-environment node
import { describe, expect, it } from "vitest";
import type { LeanInboxItem, LeanInboxPayload } from "@/lib/domain/activity";
import { inboxItemFor } from "./InboxProvider";

function item(over: Partial<LeanInboxItem>): LeanInboxItem {
  return {
    key: "ask:1", kind: "ask", ref: "FIX-28", title: "Wipe the M2", product: null, client: null,
    from: { lead: "Ops manager", trail: null }, subject: "Wipe the M2", snippet: "", count: 1,
    at: "2026-10-17T18:00:00Z", due: null, unblocks: [], behind: 0, unread: true, settled: null,
    ...over,
  };
}

describe("the Inbox item a Needs you card links to", () => {
  it("finds the ask its Do waits on by wait_for, with no need between them (AFK-1177)", () => {
    const inbox: LeanInboxPayload = { items: [item({})] };
    expect(inboxItemFor(inbox, "FIX-29", "FIX-28")?.key).toBe("ask:1");
    // Nothing named, nothing found: the ask names no waiter.
    expect(inboxItemFor(inbox, "FIX-29")).toBeNull();
  });

  it("finds an amendment its Do waits on, and never another Do's stuck row by that ref", () => {
    const inbox: LeanInboxPayload = {
      items: [item({ key: "stuck:x", kind: "stuck", ref: "FIX-31" }), item({ key: "amendment:2", kind: "amendment", ref: "FIX-25" })],
    };
    expect(inboxItemFor(inbox, "FIX-29", "FIX-25")?.key).toBe("amendment:2");
    expect(inboxItemFor(inbox, "FIX-32", "FIX-31")).toBeNull();
  });

  it("skips a settled ask", () => {
    const inbox: LeanInboxPayload = { items: [item({ settled: { how: "Closed", at: null, then: "" } })] };
    expect(inboxItemFor(inbox, "FIX-29", "FIX-28")).toBeNull();
  });
});
