// AFK-13842: what a question's footer says to each reader, as the plan's
// part H table gives it, and whether its options press.
import { describe, expect, it } from "vitest";
import { questionFooter, type FooterFacts } from "./question-footer";

const sam = { id: "p-sam", name: "Sam Okafor" };
const bo = { id: "p-bo", name: "Bo Lind" };
const ana = { id: "p-ana", name: "Ana Ruiz" };
const base: FooterFacts = { you: sam.id, steers: true, owner: sam, ref: "ACME-118", to: null, live: true, inTurn: [] };

describe("a question's footer (AFK-13842)", () => {
  it("says nothing new to its owner, whoever it names and whoever is in the turn", () => {
    for (const to of [null, bo]) expect(questionFooter({ ...base, to, inTurn: [ana.id] })).toEqual({ line: null, locked: false, person: null });
  });

  it("tells the person it names it is for them, from the owner's work, and their options press", () => {
    expect(questionFooter({ ...base, you: bo.id, to: bo })).toEqual({ line: "For you, from Sam Okafor's ACME-118.", locked: false, person: sam });
    expect(questionFooter({ ...base, you: bo.id, to: bo, live: false })).toMatchObject({ line: "For you, from Sam Okafor's ACME-118.", locked: false });
    expect(questionFooter({ ...base, you: bo.id, to: bo, owner: null })).toEqual({ line: "For you, on ACME-118.", locked: false, person: null });
  });

  it("tells a steerer in the turn of a live question naming nobody who owns it, and that the answer is theirs", () => {
    expect(questionFooter({ ...base, you: ana.id, inTurn: [ana.id] })).toEqual({
      line: "Sam Okafor owns ACME-118. You can answer, and the answer is recorded as yours.",
      locked: false,
      person: sam,
    });
  });

  it("tells a steerer outside the turn, or reading a stored one, who it waits on, and locks it", () => {
    const waiting = { line: "Waiting on Sam Okafor, who owns ACME-118.", locked: true, person: sam };
    expect(questionFooter({ ...base, you: ana.id, inTurn: [bo.id] })).toEqual(waiting);
    expect(questionFooter({ ...base, you: ana.id, live: false, inTurn: [ana.id] })).toEqual(waiting);
  });

  it("tells a steerer reading a question naming someone else who may answer it, in the turn or not, and locks it", () => {
    const asked = { line: "Asked of Bo Lind. Sam Okafor owns ACME-118, and either can answer.", locked: true, person: bo };
    for (const inTurn of [[], [ana.id]]) expect(questionFooter({ ...base, you: ana.id, to: bo, inTurn })).toEqual(asked);
  });

  it("tells a Viewer they can read it, not answer it", () => {
    for (const to of [null, bo]) {
      expect(questionFooter({ ...base, you: bo.id, steers: false, to })).toEqual({ line: "You can read this session, not answer it.", locked: true, person: null });
    }
  });

  it("says nothing new to anyone who steers while the work is unowned", () => {
    expect(questionFooter({ ...base, you: ana.id, owner: null, to: bo })).toEqual({ line: null, locked: false, person: null });
    expect(questionFooter({ ...base, you: ana.id, owner: null })).toEqual({ line: null, locked: false, person: null });
  });
});
