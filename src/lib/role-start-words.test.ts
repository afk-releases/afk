import { describe, expect, it } from "vitest";
import { answerLine, cantStartLine, roleStartAlertWords } from "./role-start-words";

/** AFK-12149: the alert's words in each state it can be in before it lifts, read at each read. */

const T0 = Date.parse("2026-11-29T17:52:00Z");
const r = { job: "ops_manager" as const, told: 3, failures: 3, failedAt: T0, why: "Nested mappings are not allowed in compact mappings at line 1, column 13", sessionRef: "AFK-9" };
const none = { dos: [], verdicts: [] };

describe("the alert for a role that can't start", () => {
  it("names the role, the product and the count alone where a push carries them", () => {
    const w = roleStartAlertWords(r, "Acme", none, T0 + 60_000);
    expect([w.title, w.subject, w.snippet]).toEqual(["The ops manager on Acme can't start", "The ops manager on Acme can't start", "Three starts in a row failed."]);
  });

  it("says the next try while the backoff runs, and the last failure's line, its session and what lifts it", () => {
    expect(roleStartAlertWords(r, "Acme", none, T0 + 60_000).body).toEqual([
      "Three sessions of the ops manager on Acme in a row ended before their first turn. afk starts it again only after a backoff, a minute doubling to an hour: the next try is in 3 minutes.",
      "The last failure's first line:",
      "Nested mappings are not allowed in compact mappings at line 1, column 13",
      "The whole error is on AFK-9.",
      "Once you fix what the start needs, such as a credential on the Credentials card of Acme or of the client, the next start tries at once.",
      "This leaves the Inbox once a session of the ops manager reaches a first turn, or the ops manager is switched off.",
    ]);
  });

  it("says the next wake tries it once the backoff has run", () => {
    expect(roleStartAlertWords(r, "Acme", none, T0 + 4 * 60_000).body[0]).toBe("Three sessions of the ops manager on Acme in a row ended before their first turn. The backoff has run, so the next wake that needs the role starts it.");
  });

  it("says a fix let the next start try at once, and that none has come up yet", () => {
    expect(roleStartAlertWords({ ...r, told: 4, failures: 0, failedAt: null }, "Acme", none, T0).body[0]).toBe(
      "Four sessions of the ops manager on Acme in a row ended before their first turn. Since the last one, a fix let the next start try at once, and no session has reached a first turn yet.",
    );
  });

  it("lists the Dos waiting on its answers and the verdicts it owes", () => {
    const body = roleStartAlertWords(r, "Acme", { dos: ["AFK-1", "AFK-2"], verdicts: ["hub-bundle at 4b516b2"] }, T0).body;
    expect(body).toContain("Dos waiting on an answer: AFK-1, AFK-2.");
    expect(body).toContain("Waiting on a verdict: hub-bundle at 4b516b2.");
  });
});

describe("a parked Do's line", () => {
  it("says the role can't start while its alert stands, and its answer once it is back", () => {
    const rows = [{ header: "Bring it", question: "Will you bring it?" }, { header: null, question: "And the other?" }];
    expect(cantStartLine("ux_manager", "Acme", rows)).toBe("the UX manager can't start, and Acme's Admins are told; its answer to: Bring it; And the other?");
    expect(answerLine("ux_manager", rows)).toBe("the UX manager's answer to: Bring it; And the other?");
  });
});
