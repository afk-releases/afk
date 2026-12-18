import { describe, expect, it } from "vitest";
import type { RequestAnswer, RequestEvents, RequestRaise } from "../domain/requests";
import { planWaitsWords, positionWords, signalOf, waitingWords, type SignalledRequest } from "./signal";
import { teamClause, teamsLines } from "../team-wait-words";

/**
 * Where a request stands, and the words each wait on it says (AFK-14299,
 * the plan's *Written, not drawn* rows for part F). The clock is fixed on
 * 15 Dec 2026, the boards' day, and every time sits between 10:00 and 10:15
 * UTC, the same calendar day in UTC, at +13:45 and at -10, so the days
 * these count read alike in every zone.
 */
const NOW = new Date("2026-12-15T10:10:00Z");
const at = (day: number) => `2026-12-${String(day).padStart(2, "0")}T10:05:00.000Z`;

const request = (over: Partial<SignalledRequest> = {}): SignalledRequest => ({
  id: "r1",
  ref: "ACME-160",
  state: "open",
  createdAt: at(9),
  request: { closed: null, linkedTodoId: null },
  ...over,
});
const raise = (day: number): RequestRaise => ({ id: `raise-${day}`, at: at(day), how: "teams", by: { id: "jo", name: "Jo Bell" }, conversationId: null });
const answer = (day: number, fullness: RequestAnswer["fullness"]): RequestAnswer => ({ ...raise(day), id: `answer-${day}`, words: "Yes.", saidBy: "Dev Patel", fullness, corrects: null, recordedAt: at(day) });
const events = (raises: RequestRaise[] = [], answers: RequestAnswer[] = []): RequestEvents => ({ raises, answers });
const team = { name: "Payments platform", holder: { id: "jo", name: "Jo Bell" } };

describe("where a request stands (AFK-14299)", () => {
  it("waits on its holder until raised, amber 3 days after filing", () => {
    const s = signalOf(request(), events(), team, NOW);
    expect([s.place, s.stalled]).toEqual(["not_raised", true]);
    expect(waitingWords(s, NOW)).toBe("Waiting on Jo Bell to raise it with Payments platform · 6 days");
    expect(planWaitsWords(s, NOW)).toBe("waits on Jo Bell to raise it · 6 days");
    expect(positionWords(s, NOW)).toBe("Not raised · 6 days");
    // The holder reads it as theirs; a team with no holder waits on an Admin.
    expect(waitingWords(s, NOW, "jo")).toBe("Waiting on you to raise it with Payments platform · 6 days");
    expect(waitingWords(signalOf(request(), events(), { name: "Identity", holder: null }, NOW), NOW)).toBe("Waiting on an Admin to raise it with Identity · 6 days");
    // Two days in, it isn't stalled yet.
    expect(signalOf(request({ createdAt: at(13) }), events(), team, NOW).stalled).toBe(false);
  });

  it("waits on the team once raised, counting from the first raise and amber 7 days after the latest", () => {
    const s = signalOf(request({ createdAt: at(1) }), events([raise(3), raise(8)]), team, NOW);
    expect([s.place, s.stalled]).toEqual(["raised", true]);
    expect(waitingWords(s, NOW)).toBe("Waiting on Payments platform · raised 12 days ago, no answer");
    expect(planWaitsWords(s, NOW)).toBe("waits on Payments platform · raised 12 days ago");
    expect(positionWords(s, NOW)).toBe("Raised 12 days ago, no answer");
    // Raised again since, it isn't stalled.
    expect(signalOf(request({ createdAt: at(1) }), events([raise(3), raise(10)]), team, NOW).stalled).toBe(false);
  });

  it("reads a tracker request raised by its filing, and an answer in part as theirs to finish", () => {
    const tracked = signalOf(request({ request: { closed: null, linkedTodoId: "linked" } }), events(), team, NOW);
    expect([tracked.place, tracked.firstRaisedAt, tracked.stalled]).toEqual(["raised", at(9), false]);
    const part = signalOf(request(), events([raise(9)], [answer(11, "part")]), team, NOW);
    expect([part.place, part.stalled]).toEqual(["part", false]);
    expect(waitingWords(part, NOW)).toBe("Waiting on Payments platform · raised 6 days ago, answered in part");
    expect(positionWords(part, NOW)).toBe("Raised 6 days ago, answered in part");
    // Raised again after the part answer, it waits on an answer again.
    expect(signalOf(request(), events([raise(9), raise(12)], [answer(11, "part")]), team, NOW).place).toBe("raised");
  });

  it("closed, says how and when, and waits on nobody", () => {
    const answered = signalOf(request({ state: "closed", request: { closed: { how: "answered", reason: null, at: at(16) }, linkedTodoId: null } }), events([raise(9)], [answer(16, "full")]), team, new Date("2026-12-17T10:10:00Z"));
    expect([answered.place, positionWords(answered, NOW), waitingWords(answered, NOW), planWaitsWords(answered, NOW)]).toEqual(["answered", "Answered 16 Dec", null, null]);
    const no = signalOf(request({ state: "closed", request: { closed: { how: "no", reason: "One URL.", at: at(9) }, linkedTodoId: null } }), events(), team, NOW);
    expect([no.place, positionWords(no, NOW), no.stalled]).toEqual(["no", "They said no 9 Dec", false]);
    const gone = signalOf(request({ state: "closed", request: { closed: { how: "unneeded", reason: null, at: at(12) }, linkedTodoId: null } }), events(), team, NOW);
    expect(positionWords(gone, NOW)).toBe("Closed 12 Dec");
  });

  it("names a removed team as such, and today and one day in words", () => {
    const s = signalOf(request({ createdAt: at(15) }), events(), null, NOW);
    expect(waitingWords(s, NOW)).toBe("Waiting on an Admin to raise it with a team that has been removed · today");
    expect(positionWords(signalOf(request({ createdAt: at(14) }), events(), team, NOW), NOW)).toBe("Not raised · 1 day");
    expect(planWaitsWords(signalOf(request(), events([raise(14)]), team, NOW), NOW)).toBe("waits on Payments platform · raised yesterday");
  });
});

describe("the briefing's teams line (AFK-14299)", () => {
  const notRaised = signalOf(request({ createdAt: at(9) }), events(), team, NOW);
  const raised = signalOf(request({ id: "r2", createdAt: at(1) }), events([raise(3)]), team, NOW);
  const later = signalOf(request({ id: "r3", createdAt: at(10) }), events([raise(10)]), team, NOW);

  it("counts a team's open requests by side, each side's oldest, and when it was last heard from", () => {
    expect(teamClause({ name: "Payments platform", open: 3, requests: [notRaised, raised, later], issuesFiledAt: [], lastHeardAt: at(11) }, NOW)).toBe(
      "Payments platform, 3 open requests (1 not raised, oldest 6 days; 2 raised, oldest 12 days with no answer), last heard from 11 Dec",
    );
    expect(teamClause({ name: "Identity", open: 1, requests: [later], issuesFiledAt: [], lastHeardAt: null }, NOW)).toBe("Identity, 1 open request (1 raised, oldest 5 days with no answer), never heard from");
  });

  it("counts a team's open linked issues beside its requests, in the total its figures give (AFK-14442)", () => {
    expect(teamClause({ name: "Payments platform", open: 5, requests: [notRaised, raised, later], issuesFiledAt: [at(13), at(15)], lastHeardAt: at(11) }, NOW)).toBe(
      "Payments platform, 5 open requests (1 not raised, oldest 6 days; 2 raised, oldest 12 days with no answer; 2 issues in their tracker, oldest 2 days), last heard from 11 Dec",
    );
    // A team with only a linked issue open gets a line.
    expect(teamsLines("product", [{ name: "Billing", open: 1, requests: [], issuesFiledAt: [at(12)], lastHeardAt: null }], NOW)).toEqual([
      "Teams this product's work waits on: Billing, 1 open request (1 issue in their tracker, oldest 3 days), never heard from.",
    ]);
  });

  it("reads one team as one line, several each on a line of its own, and none where nothing is open", () => {
    const pay = { name: "Payments platform", open: 3, requests: [notRaised, raised, later], issuesFiledAt: [], lastHeardAt: at(11) };
    expect(teamsLines("product", [pay], NOW)).toEqual([
      "Teams this product's work waits on: Payments platform, 3 open requests (1 not raised, oldest 6 days; 2 raised, oldest 12 days with no answer), last heard from 11 Dec.",
    ]);
    expect(teamsLines("client", [pay, { name: "Identity", open: 1, requests: [later], issuesFiledAt: [], lastHeardAt: null }], NOW)).toEqual([
      "Teams of this client with an open request, one line each:",
      "- Payments platform, 3 open requests (1 not raised, oldest 6 days; 2 raised, oldest 12 days with no answer), last heard from 11 Dec.",
      "- Identity, 1 open request (1 raised, oldest 5 days with no answer), never heard from.",
    ]);
    const closed = signalOf(request({ state: "closed", request: { closed: { how: "answered", reason: null, at: at(12) }, linkedTodoId: null } }), events(), team, NOW);
    expect(teamsLines("product", [{ name: "Payments platform", open: 0, requests: [closed], issuesFiledAt: [], lastHeardAt: null }], NOW)).toEqual([]);
  });
});
