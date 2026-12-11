import { describe, expect, it } from "vitest";
import type { SessionPresence } from "./domain/sessions";
import { TurnPresence } from "./turn-presence";

function presence() {
  const rows: SessionPresence[] = [];
  const p = new TurnPresence(async (row) => void rows.push(row));
  return { p, rows };
}

describe("turn presence (AFK-588, AFK-1107)", () => {
  it.each([
    // [what happened, turn-ends after it, user's turn while running, after each end]
    { name: "an act covers the turn it starts", typedRunning: false, ends: [true, false] },
    { name: "a message typed into a running turn covers two", typedRunning: true, ends: [true, true, false] },
  ])("$name", ({ typedRunning, ends }) => {
    const { p } = presence();
    p.typedInto(typedRunning);
    p.acted();
    expect(p.userTurn("running")).toBe(true);
    for (const was of ends) {
      p.turnEnded();
      expect(p.lastTurnUsers).toBe(was);
      expect(p.userTurn("idle")).toBe(was);
    }
    expect(p.present).toBe(false);
  });

  it("nothing the platform sends makes a turn the user's", () => {
    const { p } = presence();
    p.typedInto(false);
    p.turnEnded();
    expect(p.lastTurnUsers).toBe(false);
    expect(p.userTurn("running")).toBe(false);
  });

  it("an answer given on the session's own page is an act", () => {
    const { p } = presence();
    p.answeredHere(true, "ana");
    p.turnEnded();
    expect(p.present).toBe(true);
    expect(p.hasAddressee("ana")).toBe(true);
    p.turnEnded();
    expect(p.present).toBe(false);
  });

  it.each([
    { owner: null, people: [], here: true },
    { owner: "ana", people: [], here: true },
    { owner: "ana", people: ["ana"], here: true },
    { owner: "ana", people: ["bo"], here: false },
  ])("the addressee is in the turn: owner $owner, people $people → $here", ({ owner, people, here }) => {
    const { p } = presence();
    if (people.length === 0) p.acted();
    for (const id of people) p.acted(id);
    expect(p.hasAddressee(owner)).toBe(here);
  });

  it("forgets who was in the turn once their act is spent", () => {
    const { p } = presence();
    p.acted("ana");
    p.turnEnded();
    p.acted();
    expect(p.hasAddressee("bo")).toBe(true);
  });

  it("stepping away is undone unsaved, and saved on save", async () => {
    const { p, rows } = presence();
    p.acted("ana");
    await p.settled();
    const before = rows.length;
    const undo = p.stepAway();
    expect(p.present).toBe(false);
    undo();
    await p.settled();
    expect(p.hasAddressee("ana")).toBe(true);
    expect(rows.length).toBe(before);
    p.stepAway();
    p.save();
    await p.settled();
    expect(rows.at(-1)).toEqual({ presentFor: 0, typedIntoTurn: false, lastTurnUsers: false, people: [] });
  });

  it("a carried rest keeps the standing turn's user, and a rejudged one takes its own", () => {
    const { p } = presence();
    p.carry(true);
    expect(p.lastTurnUsers).toBe(true);
    p.carry(false);
    expect(p.lastTurnUsers).toBe(true);
    p.rejudge(false);
    expect(p.lastTurnUsers).toBe(false);
  });

  it("saves every change in order, in the row's frozen shape", async () => {
    const { p, rows } = presence();
    p.typedInto(true);
    p.acted("ana");
    p.turnEnded();
    await p.settled();
    expect(rows).toEqual([
      { presentFor: 0, typedIntoTurn: true, lastTurnUsers: false, people: [] },
      { presentFor: 2, typedIntoTurn: false, lastTurnUsers: false, people: ["ana"] },
      { presentFor: 1, typedIntoTurn: false, lastTurnUsers: true, people: ["ana"] },
    ]);
  });

  // AFK-13834: whoever answers a question live is in the turn, and a message typed into it still covers the next.
  it("puts a live answerer in the turn, leaving a typed message's second turn-end", async () => {
    const { p, rows } = presence();
    p.answeredLive("bo");
    expect(p.present).toBe(true);
    expect(p.hasAddressee("bo")).toBe(true);
    expect(p.hasAddressee("ana")).toBe(false);
    p.typedInto(true);
    p.answeredLive("ana");
    p.acted("ana");
    await p.settled();
    expect(rows.at(-1)).toEqual({ presentFor: 2, typedIntoTurn: false, lastTurnUsers: false, people: ["bo", "ana"] });
  });

  // AFK-13842: a named question waits on its person; one naming nobody on anyone in the turn.
  it("finds a named question's person only where they are in the turn, and anyone for one naming nobody", () => {
    const { p } = presence();
    expect(p.hasAskee(null)).toBe(false);
    expect(p.hasAskee("bo")).toBe(false);
    p.acted("ana");
    expect(p.hasAskee(null)).toBe(true);
    expect(p.hasAskee("ana")).toBe(true);
    expect(p.hasAskee("bo")).toBe(false);
    expect(p.inTurn("ana")).toBe(true);
    expect(p.inTurn("bo")).toBe(false);
    p.answeredLive("bo");
    expect(p.turnPeople).toEqual(["ana", "bo"]);
    p.turnEnded();
    expect(p.inTurn("ana")).toBe(false);
    expect(p.turnPeople).toEqual([]);
    expect(p.hasAskee(null)).toBe(false);
  });

  it("reads a turn from before people were recorded as anyone's, but puts nobody in it", () => {
    const { p } = presence();
    p.load({ presentFor: 1, typedIntoTurn: false, lastTurnUsers: true });
    expect(p.hasAskee("bo")).toBe(true);
    expect(p.inTurn("bo")).toBe(false);
    expect(p.turnPeople).toEqual([]);
  });

  it("loads what a last server wrote without writing it back", async () => {
    const { p, rows } = presence();
    p.load({ presentFor: 1, typedIntoTurn: false, lastTurnUsers: true });
    await p.settled();
    expect(rows).toEqual([]);
    expect(p.userTurn("idle")).toBe(true);
    expect(p.hasAddressee("anyone")).toBe(true);
  });

  it("keeps saving after a write fails", async () => {
    const errors: unknown[] = [];
    let fail = true;
    const rows: SessionPresence[] = [];
    const p = new TurnPresence(
      async (row) => {
        if (fail) {
          fail = false;
          throw new Error("down");
        }
        rows.push(row);
      },
      (e) => void errors.push(e),
    );
    p.acted();
    p.turnEnded();
    await p.settled();
    expect(errors).toHaveLength(1);
    expect(rows).toHaveLength(1);
  });
});
