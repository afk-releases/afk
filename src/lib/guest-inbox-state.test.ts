import { describe, expect, it } from "vitest";
import { guestCut } from "./guest-inbox";
import { makeRules } from "./redaction";
import type { InboxItem } from "./domain/activity";
import type { PersonState } from "./domain/person-state";

/**
 * Where a Guest stands on their own Ask, as their Inbox row is sent it
 * (AFK-14300): their own On it, and nothing of a state someone else set,
 * which names that person and whoever it is blocked on.
 */
const AT = "2026-12-18T09:00:00.000Z";
const row = (person: PersonState) => ({ key: "ask:a1", kind: "ask", title: "Submit the form", subject: "Submit the form", snippet: "", product: { id: "p1", name: "Fixture" }, settled: null, ask: { raisedAt: null, person } }) as unknown as InboxItem;
const rules = makeRules([]);

describe("a Guest's own Ask's state (AFK-14300)", () => {
  it("sends their own On it, and nothing of a block someone else set", () => {
    const own: PersonState = { state: "on_it", at: AT, by: { id: "maria", name: "Maria Costa" }, block: null, told: null, writing: null };
    const theirs: PersonState = { state: "blocked", at: AT, by: { id: "jo", name: "Jo Bell" }, block: { on: "person", person: { id: "ana", name: "Ana Ruiz" }, why: "x" }, told: null, writing: null };
    expect([guestCut(row(own), rules, "maria").ask, guestCut(row(theirs), rules, "maria").ask]).toEqual([{ raisedAt: null, person: own }, { raisedAt: null }]);
  });
});
