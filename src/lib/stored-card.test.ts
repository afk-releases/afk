import { describe, expect, it } from "vitest";
import { afkCallsOnAccept, cardKind, formatAfkCallAnswer, formatCardStored, formatCardWaiting, proposalLine, withAfkCall } from "./stored-card";

/** A stored card's line says what its Accept declares (AFK-1327). */
describe("a stored delivery card's line", () => {
  const DELIVERY = "mcp__harness__delivery";
  it("names a chain a chain, and a target a target", () => {
    expect(proposalLine(DELIVERY, { kind: "chain", action: "add", name: "hub", product: "acme" })).toBe("Make hub a delivery chain on acme");
    expect(proposalLine(DELIVERY, { kind: "chain", action: "change", name: "hub", product: "acme" })).toBe("Change the delivery chain hub on acme");
    expect(proposalLine(DELIVERY, { kind: "chain", action: "remove", name: "hub", product: "acme" })).toBe("Remove the delivery chain hub from acme");
    expect(proposalLine(DELIVERY, { kind: "chains", product: "acme", chains: [{ name: "hub" }, { name: "cells" }] })).toBe("Change the delivery chains hub, cells on acme");
    expect(proposalLine(DELIVERY, { kind: "target", action: "add", name: "stg", product: "acme" })).toBe("Make stg a delivery target on acme");
    expect(proposalLine(DELIVERY, { kind: "places", product: "acme", places: [{ name: "stg" }, { name: "prd" }] })).toBe("Set the places of stg, prd on acme");
    expect(proposalLine(DELIVERY, { kind: "targets", product: "acme", targets: [{ name: "stg" }, { name: "prd" }, { name: "old" }] })).toBe("Change the delivery targets stg, prd, old on acme");
  });
});

/** A repo's loosened guards say which, on a slot of their own (AFK-2003). */
describe("a stored repo-guards card's line", () => {
  it("names each guard and which way it goes", () => {
    const changes = [
      { guard: "public", current: true, proposed: false },
      { guard: "auto_push", current: false, proposed: true },
      { guard: "toolchain", current: false, proposed: true, from: "api" },
    ];
    expect(proposalLine("mcp__harness__repo_guards", { kind: "repo-guards", product: "acme", repo: "ui", changes })).toBe(
      "Loosen acme's ui: public off, auto_push on, the toolchain, moved here",
    );
  });
});

/** Each stored card's kind is the one word its head and its badge draw (AFK-3533). */
describe("a push branch's Inbox row (AFK-10294)", () => {
  const DELIVERY = "mcp__harness__delivery";
  it("says where the repo would push, or that it pushes main again", () => {
    const card = { kind: "push-branch", product: "acme", repo: "api", current: null, proposed: "afk/line" };
    expect(proposalLine(DELIVERY, { ...card, action: "set" })).toBe("Push acme's api to afk/line instead of main");
    expect(proposalLine(DELIVERY, { ...card, action: "change", current: "afk/old" })).toBe("Push acme's api to afk/line instead of main");
    expect(proposalLine(DELIVERY, { ...card, action: "remove", current: "afk/line", proposed: null })).toBe("Push acme's api to main again");
  });
});

describe("a pull-request mode's Inbox row (AFK-10411)", () => {
  const DELIVERY = "mcp__harness__delivery";
  it("says the repo lands through pull requests, how afk merges them, or straight onto main again", () => {
    const card = { kind: "pull-requests", product: "acme", repo: "api", current: null, proposed: "by rebase" };
    expect(proposalLine(DELIVERY, { ...card, action: "set" })).toBe("Land acme's api through pull requests");
    expect(proposalLine(DELIVERY, { ...card, action: "change", current: "x" })).toBe("Change how afk merges the pull requests of acme's api");
    expect(proposalLine(DELIVERY, { ...card, action: "remove", current: "by rebase", proposed: null })).toBe("Land acme's api straight onto main again");
    expect(cardKind(DELIVERY, { kind: "pull-requests" })).toBe("Pull requests");
  });
});

describe("a stored card's kind", () => {
  const DELIVERY = "mcp__harness__delivery";
  const TOOL = "mcp__harness__declared_tool";
  it("names each kind as its badge does", () => {
    expect(cardKind(DELIVERY, { kind: "delivery" })).toBe("Delivery");
    expect(cardKind(DELIVERY, { kind: "target" })).toBe("Delivery target");
    expect(cardKind(DELIVERY, { kind: "chain" })).toBe("Delivery chain");
    expect(cardKind(DELIVERY, { kind: "chains" })).toBe("Delivery chains");
    expect(cardKind(DELIVERY, { kind: "places" })).toBe("Places");
    expect(cardKind(DELIVERY, { kind: "targets" })).toBe("Delivery targets");
    expect(cardKind(DELIVERY, { kind: "remote" })).toBe("Repo remote");
    expect(cardKind(DELIVERY, { kind: "release-branch" })).toBe("Release branch");
    expect(cardKind(DELIVERY, { kind: "push-branch" })).toBe("Push branch");
    expect(cardKind(TOOL, { kind: "call" })).toBe("Tool call");
    expect(cardKind(TOOL, { kind: "tool" })).toBe("Tool");
    expect(cardKind("mcp__harness__drafted_todo", {})).toBe("Loose end");
    expect(cardKind("mcp__harness__repo_guards", { kind: "repo-guards" })).toBe("Repo guards");
    expect(cardKind("mcp__harness__set_auto_mode", { section: "allow" })).toBe("Change");
    expect(cardKind("mcp__harness__some_later_card", {})).toBe("Change");
  });
});

describe("a role's Delivery item afk's tick calls on (AFK-12333)", () => {
  it("is a delivery's card alone", () => {
    expect(afkCallsOnAccept("mcp__harness__delivery", { kind: "delivery" })).toBe(true);
    expect(afkCallsOnAccept("mcp__harness__delivery", { kind: "chain" })).toBe(false);
    expect(afkCallsOnAccept("mcp__harness__declared_tool", { kind: "delivery" })).toBe(false);
  });

  it("keeps the stored note and adds afk's, and has the role read the delivery where it ended otherwise", () => {
    const role = JSON.parse(withAfkCall(formatCardStored("q1", "Deliver abc1234 to prd on p", false)));
    expect(role).toMatchObject({ stored: true, id: "q1" });
    expect(role.note).toContain("then end your turn; their Decline reaches this role as a message. Once they accept, afk's promotion tick makes this same call itself");
    expect(role.note).not.toContain("After an Accept, make this same call again");
    const waiting = JSON.parse(withAfkCall(formatCardWaiting("q1", "Deliver abc1234 to prd on p")));
    expect(waiting.note).toContain("nothing ran. Their Decline reaches this role as a message.");
    expect(waiting.note).not.toContain("that session makes this same call again");
    // A Do's note is left as it is: it parks, and only a role's call goes through withAfkCall.
    expect(JSON.parse(formatCardStored("q1", "Deliver abc1234 to prd on p", true)).note).toContain("After an Accept, make this same call again");
    expect(JSON.parse(formatAfkCallAnswer("afk made the confirming call on this Accept as delivery d1, which ended failed: boom"))).toEqual({
      approved: true,
      note: "The user accepted it on its card, and afk made the confirming call on this Accept as delivery d1, which ended failed: boom. Read the delivery with list_deliveries before you call again: a fresh proposal goes on a card of its own.",
    });
  });
});
