import { describe, expect, it } from "vitest";
import { BY_SESSION, BY_UNNAMED, UNOWNED, byKeyOf, ownerKeyOf, peopleCounts, peopleMatch, personChips } from "./todo-people";

/**
 * The todo board's people cuts (AFK-1132): who filed it, a person or a
 * session, and whose it is. The chips are the people on the rows the reader
 * was sent, and nobody else, since a name is personal data.
 */
const sam = { id: "p-sam", name: "Sam Okafor" };
const jo = { id: "p-jo", name: "Jo Park" };
const row = (creator: "agent" | "human" | null, filer: typeof sam | null, owner: typeof sam | null) => ({ creator, filer, owner });

describe("the todo board's people cuts", () => {
  it("keys a row by its filer, a session, or a hand filing nobody was recorded for", () => {
    expect(byKeyOf(row("human", sam, null))).toBe(sam.id);
    expect(byKeyOf(row("agent", null, sam))).toBe(BY_SESSION);
    expect(byKeyOf(row("human", null, null))).toBe(BY_UNNAMED);
    expect(byKeyOf(row(null, null, null))).toBeNull();
    expect(ownerKeyOf(row("agent", null, null))).toBe(UNOWNED);
    expect(ownerKeyOf(row("agent", null, jo))).toBe(jo.id);
  });

  it("narrows by both cuts at once, and keeps an old link's words", () => {
    const rows = [row("human", sam, sam), row("agent", null, sam), row("agent", null, null), row("human", null, null)];
    expect(rows.filter((t) => peopleMatch(t, [BY_SESSION], [sam.id]))).toEqual([rows[1]]);
    expect(rows.filter((t) => peopleMatch(t, [], [UNOWNED]))).toEqual([rows[2], rows[3]]);
    expect(rows.filter((t) => peopleMatch(t, ["agent"], []))).toEqual([rows[1], rows[2]]);
    expect(rows.filter((t) => peopleMatch(t, ["human"], []))).toEqual([rows[0], rows[3]]);
  });

  it("offers only the people on the rows, the reader first", () => {
    const counts = peopleCounts([row("human", sam, jo), row("agent", null, null)]);
    expect(counts).toEqual({
      by: { [sam.id]: 1, [BY_SESSION]: 1 },
      owners: { [jo.id]: 1, [UNOWNED]: 1 },
      names: { [sam.id]: "Sam Okafor", [jo.id]: "Jo Park" },
    });
    // Someone on another client the reader can't see is on none of the rows,
    // so on none of the chips.
    const chips = personChips(counts.owners, counts.names, jo.id, [], [UNOWNED]);
    expect(chips).toEqual([{ id: jo.id, name: "Jo Park", n: 1 }]);
    expect(personChips(counts.by, counts.names, null, ["p-gone"], [BY_SESSION, BY_UNNAMED]).map((c) => c.id)).toEqual([
      sam.id,
      "p-gone",
    ]);
  });
});
