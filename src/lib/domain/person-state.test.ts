import { describe, expect, it } from "vitest";
import { blockedOnYouLine, ownStatePart, rowStateLine, sinceDay, stateWords, teamBox, toldWords, waitOnAskWords, type PersonState } from "./person-state";

/**
 * Where a person stands on an Ask, in words (AFK-14300): the control's,
 * an Inbox row's for whoever set it and for anyone else, the row of the
 * person it is blocked on, a waits-on line's, and the box a block on a
 * team draws.
 */
const NOW = new Date("2026-12-16T15:00:00");
const JO = { id: "jo", name: "Jo Bell" };
const state = (over: Partial<PersonState> = {}): PersonState => ({ state: "on_it", at: "2026-12-14T09:00:00", by: JO, block: null, told: null, writing: null, ...over });
const onAna = state({ state: "blocked", at: "2026-12-16T10:00:00", block: { on: "person", person: { id: "ana", name: "Ana Ruiz" }, why: "Only Ana holds it." } });
const team = { id: "t1", name: "Payments platform" };

describe("a person's state in words (AFK-14300)", () => {
  it("says the day it was set: today, a weekday within the week, a date past it", () => {
    expect([sinceDay("2026-12-16T08:00:00", NOW), sinceDay("2026-12-14T09:00:00", NOW), sinceDay("2026-12-01T09:00:00", NOW)]).toEqual(["today", "Mon", "1 Dec"]);
  });

  it("words the control's state, Not started where nothing is set", () => {
    expect([stateWords(null), stateWords(state({ state: "not_started" })), stateWords(state()), stateWords(onAna)]).toEqual(["Not started", "Not started", "On it", "Blocked on Ana Ruiz"]);
  });

  it("words an Inbox row for whoever set it, with whose word it is for anyone else, and why afk put it back", () => {
    expect(rowStateLine(state(), "jo", NOW)).toBe("On it · since Mon");
    expect(rowStateLine(onAna, "jo", NOW)).toBe("Blocked on Ana Ruiz · since today");
    expect(rowStateLine(state(), "sam", NOW)).toBe("Jo Bell · On it · since Mon");
    expect(rowStateLine(state({ told: { at: "2026-12-16T11:00:00", why: { by: "part", person: { id: "ana", name: "Ana Ruiz" } } } }), "jo", NOW)).toBe("On it · Ana Ruiz did their part");
    expect(toldWords({ by: "answer", team: "Payments platform", request: "ACME-161", productId: "p1" })).toBe("Payments platform answered ACME-161");
    // Unnamed for a reader who can't see the request's product (`personFor`).
    expect(toldWords({ by: "answer", team: "Payments platform", request: "", productId: "" })).toBe("Payments platform answered a request");
    expect(blockedOnYouLine(onAna)).toBe("Blocked on you · Jo Bell's Ask");
  });

  it("words a waits-on line's state, and nothing for Not started", () => {
    expect([waitOnAskWords(state(), NOW), waitOnAskWords(onAna, NOW), waitOnAskWords(null, NOW), waitOnAskWords(state({ state: "not_started" }), NOW)]).toEqual([
      "Jo Bell · on it since Mon",
      "Jo Bell · blocked on Ana Ruiz since today",
      null,
      null,
    ]);
  });

  it("gives a block on a team's box the request, afk writing, or why it couldn't, and nothing off a team", () => {
    const blocked = (block: Partial<Extract<PersonState["block"], { on: "team" }>>, writing: PersonState["writing"] = null) =>
      state({ state: "blocked", block: { on: "team", team, words: "Who signs it?", request: null, failed: null, ...block }, writing });
    expect(teamBox(blocked({ request: { id: "r1", ref: "ACME-161", productId: "p1" } }))).toEqual({ kind: "request", request: { id: "r1", ref: "ACME-161", productId: "p1" } });
    expect(teamBox(blocked({}, { sessionId: "s1", at: "2026-12-16T10:00:00", team, words: "Who signs it?" }))).toEqual({ kind: "writing", words: "Who signs it?" });
    expect(teamBox(blocked({ failed: { at: "2026-12-16T10:00:00", refused: "Means: x" } }))).toEqual({ kind: "failed", words: "Who signs it?", refused: "Means: x" });
    // A writing for another team, after the person changed the block, isn't this box's.
    expect(teamBox(blocked({}, { sessionId: "s1", at: "2026-12-16T10:00:00", team: { id: "t2", name: "Identity" }, words: "x" }))).toEqual({ kind: "failed", words: "Who signs it?", refused: null });
    expect(teamBox(onAna)).toBeNull();
    expect(teamBox(null)).toBeNull();
  });

  it("sends a Guest where they stand only where it is their own On it, with nothing that names anyone else", () => {
    const own = state({ by: { id: "maria", name: "Maria Costa" }, told: { at: "2026-12-16T11:00:00", why: { by: "part", person: { id: "ana", name: "Ana Ruiz" } } } });
    expect([ownStatePart(own, "maria"), ownStatePart(own, "jo"), ownStatePart(onAna, "jo"), ownStatePart(null, "maria")]).toEqual([{ person: { ...own, told: null } }, {}, {}, {}]);
  });
});
