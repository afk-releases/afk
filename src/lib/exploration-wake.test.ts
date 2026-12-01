import { describe, expect, it } from "vitest";
import { explorationWakeOf, wakeLine, wokenByWords } from "@/lib/domain/activity";
import { deliveredEpic } from "@/lib/filer-reach";

/** AFK-1593: the words a woken exploration's row and Details say, as AFK-1503 settled them. */
describe("a wake's words", () => {
  const at = "2026-10-20T16:31:00.000Z";

  it("says why on the row", () => {
    expect(wakeLine({ kind: "question", ref: "AFK-1497", at })).toBe("Answering a question from AFK-1497");
    expect(wakeLine({ kind: "loose_end", ref: "AFK-1497", at })).toBe("Weighing a loose end from AFK-1497");
    expect(wakeLine({ kind: "review", ref: "AFK-1314", at })).toBe("AFK-1314 delivered: reviewing what it filed");
    expect(wakeLine({ kind: "review", ref: null, at })).toBe("Every todo it filed is done: reviewing them");
    expect(wakeLine({ kind: "message", ref: "AFK-1173", from: "afk/do/AFK-1173", at })).toBe(
      "Reading a message from AFK-1173",
    );
    expect(wakeLine({ kind: "message", ref: null, from: "a-terminal", at })).toBe("Reading a message from a-terminal");
  });

  it("says who in Details", () => {
    expect(wokenByWords({ kind: "question", ref: "AFK-1497", at })).toBe("AFK-1497's Do");
    expect(wokenByWords({ kind: "review", ref: "AFK-1314", at })).toBe("AFK-1314 delivered");
    expect(wokenByWords({ kind: "review", ref: null, at })).toBe("Todos done");
  });

  it("finds the ref in a peer's name, and none in a place's", () => {
    expect(explorationWakeOf("peer_message_relayed", { from: "dev-2351/fixture/role/FIX-45" }, at)).toMatchObject({
      ref: "FIX-45",
    });
    expect(explorationWakeOf("turn_woken", { from: "dev-2351" }, at)).toMatchObject({ ref: null });
    expect(explorationWakeOf("user_input", { text: "hi" }, at)).toBeNull();
  });
});

describe("deliveredEpic", () => {
  const member = (epic: string | null) => ({ ref: "X-1", title: "t", outcome: "done", body: null, epic, filed: [] });
  const epic = (ref: string, states: string[]) => ({
    ref,
    title: "e",
    others: states.map((state, i) => ({ ref: `Y-${i}`, title: "o", state, outcome: null, filer: "s" })),
  });

  it("names the one epic everything it filed sits in, once nothing in it is open", () => {
    expect(deliveredEpic({ members: [member("E-1"), member("E-1")], epics: [epic("E-1", ["closed"])] })).toBe("E-1");
  });

  it("names none where the epic is still open, or its todos sit in several or none", () => {
    expect(deliveredEpic({ members: [member("E-1")], epics: [epic("E-1", ["open"])] })).toBeNull();
    expect(deliveredEpic({ members: [member("E-1"), member("E-2")], epics: [epic("E-1", []), epic("E-2", [])] })).toBeNull();
    expect(deliveredEpic({ members: [member(null)], epics: [] })).toBeNull();
  });
});
