import { describe, expect, it } from "vitest";
import type { SessionEvent } from "./domain/chrome-status";
import { knownIds, owedReaders } from "./people-known";

const ev = (seq: number, type: string, payload: unknown): SessionEvent => ({ seq, sessionId: "s", type, payload, createdAt: "" });

describe("who a session's agent has been told of (AFK-1038)", () => {
  const sam = { id: "sam", name: "Sam Okafor" };
  const priya = { id: "priya", name: "Priya Shah" };

  it("knows whoever the briefing, a speaker or a reader named", () => {
    const events = [ev(1, "people_known", { people: [sam], how: "briefing" }), ev(5, "people_known", { people: [priya], how: "reading" })];
    expect([...knownIds(events)]).toEqual(["sam", "priya"]);
  });

  it("owes a reader to the next turn until a turn has told of them", () => {
    const noted = [ev(1, "people_known", { people: [sam], how: "spoke" }), ev(5, "people_known", { people: [priya], how: "reading" })];
    expect(owedReaders(noted)).toEqual({ readers: [priya], upTo: 5 });
    expect(owedReaders([...noted, ev(9, "people_told", { upTo: 5 })])).toEqual({ readers: [], upTo: 5 });
  });
});
