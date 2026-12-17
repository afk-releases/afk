import { describe, expect, it } from "vitest";
import { TEAM_PEOPLE_MAX } from "./domain/teams";
import { BodyRefused, notesBefore, readHolder, readNextConversation, readTeamName, readTeamPatch, readTeamPeople } from "./team-input";

/** AFK-14294: what a write to a client's teams says in its body, read whole or refused with words for the person who pressed. */

const words = (read: () => unknown) => {
  try {
    read();
    return null;
  } catch (e) {
    return e instanceof BodyRefused ? e.message : `not refused in words: ${String(e)}`;
  }
};

describe("a team's body (AFK-14294)", () => {
  it("reads a name trimmed, and refuses none, a blank or one past a product's name's length", () => {
    expect([readTeamName("  Payments platform "), words(() => readTeamName(undefined)), words(() => readTeamName("  ")), words(() => readTeamName("x".repeat(81)))]).toEqual([
      "Payments platform",
      "A team's name is needed.",
      "A team's name is needed.",
      "A team's name is at most 80 characters.",
    ]);
  });

  it("reads people as names and roles, drops blank rows, and refuses a row with no name or a team past its most", () => {
    expect(readTeamPeople([{ name: " Dev Patel ", role: "Tech lead", email: "dev@example.com" }, { name: "", role: "" }])).toEqual([{ name: "Dev Patel", role: "Tech lead" }]);
    expect([words(() => readTeamPeople([{ role: "Tech lead" }])), words(() => readTeamPeople("Dev")), words(() => readTeamPeople(Array.from({ length: TEAM_PEOPLE_MAX + 1 }, (_, i) => ({ name: `P${i}` }))))]).toEqual([
      "Each of a team's people needs a name.",
      "A team's people are a list of names and roles.",
      `A team keeps at most ${TEAM_PEOPLE_MAX} people.`,
    ]);
  });

  it("reads a holder, a next conversation and a change, each only where the body names it", () => {
    expect([readHolder(null), readHolder(""), readHolder("p1"), words(() => readHolder(7))]).toEqual([null, null, "p1", "A holder is a person's id, or null for nobody."]);
    expect([readNextConversation(""), readNextConversation("2026-12-18T10:00:00Z"), words(() => readNextConversation("soon"))]).toEqual([null, "2026-12-18T10:00:00.000Z", "The next conversation's date isn't a date."]);
    expect(readTeamPatch({ people: [] })).toEqual({ people: [] });
  });

  it("asks a record for the page of notes before the one it names, or the newest", () => {
    const asked = (q: string) => notesBefore(new Request(`http://afk/api/teams/t1${q}`));
    expect([asked(""), asked("?before="), asked("?before=n26")]).toEqual([null, null, "n26"]);
  });
});
