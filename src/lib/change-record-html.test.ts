import { describe, expect, it } from "vitest";
import type { RecordChange, RecordDelivery } from "./change-record";
import { changeHtml } from "./change-record-html";

/**
 * The Record of changes names the person who approved a delivery in *Asked
 * by* and *Confirmed* where the record carries their name, and `a person`
 * where it doesn't (AFK-9737). *Confirmed* names the Delivery by where it was
 * approved, the Inbox.
 */

const AT = "2026-11-23T10:00:00.000Z";

const delivered = (id: string, o: Partial<RecordDelivery>): RecordDelivery => ({
  target: "prd", by: "repo", id, version: "c".repeat(40), deliveredAt: AT, job: "afk_promotion", sessionId: null, what: null, judgement: null,
  confirmedAt: AT, acceptedAt: AT, acceptedBy: null, accepted: true, madeOnItem: null, evidence: [], releaseVerify: null, ...o,
});

const changeOf = (deliveries: RecordDelivery[]) =>
  ({
    ref: "AFK-1",
    repo: "deploy",
    landedInMonth: true,
    deliveredInMonth: true,
    todo: null,
    landing: { id: "l1", branch: "b", headSha: "d".repeat(40), landedSha: "d".repeat(40), askedAt: AT, landedAt: AT, sessionId: null },
    licensedBy: null,
    decisions: [],
    checks: [],
    verify: { passed: null, rounds: [] },
    deliveries,
  }) as unknown as RecordChange;

describe("the Record of changes' accepter", () => {
  it("names the accepter in Asked by and Confirmed where the record carries one", () => {
    const html = changeHtml(changeOf([delivered("d-promoted", { acceptedBy: "Lee Hart" }), delivered("d-pressed", { job: null, acceptedBy: "Lee Hart" })]));
    expect(html).toContain("<tr><th>Asked by</th><td>afk, approved by Lee Hart · session —</td></tr>");
    expect(html).toContain("<tr><th>Asked by</th><td>Lee Hart · session —</td></tr>");
    expect(html).toContain("<tr><th>Confirmed</th><td>2026-11-23 10:00 UTC · Lee Hart approved it in the Inbox 2026-11-23 10:00 UTC</td></tr>");
  });

  it("reads a person where it carries none, and never calls the Delivery a card", () => {
    const html = changeHtml(changeOf([delivered("d-promoted", {})]));
    expect(html).toContain("<tr><th>Asked by</th><td>afk, approved by a person · session —</td></tr>");
    expect(html).toContain("<tr><th>Confirmed</th><td>2026-11-23 10:00 UTC · a person approved it in the Inbox 2026-11-23 10:00 UTC</td></tr>");
    expect(html).not.toContain("card");
  });

  it("keeps who asked first, with the person beside them, for a role's Delivery and a press with none due (AFK-11011)", () => {
    const html = changeHtml(
      changeOf([
        delivered("d-role", { job: "ops_manager", acceptedBy: "Lee Hart" }),
        delivered("d-pressed", { acceptedAt: null, acceptedBy: null }),
        delivered("d-unasked", { job: "ops_manager", acceptedAt: null, accepted: false }),
      ]),
    );
    expect(html).toContain("<tr><th>Asked by</th><td>the ops manager, approved by Lee Hart · session —</td></tr>");
    expect(html).toContain("<tr><th>Asked by</th><td>afk, approved by a person · session —</td></tr>");
    expect(html).toContain("<tr><th>Asked by</th><td>the ops manager · session —</td></tr>");
  });

  it("escapes the name", () => {
    const html = changeHtml(changeOf([delivered("d-promoted", { acceptedBy: "<b>Lee</b>" })]));
    expect(html).toContain("afk, approved by &lt;b&gt;Lee&lt;/b&gt;");
    expect(html).not.toContain("<b>Lee</b>");
  });
});
