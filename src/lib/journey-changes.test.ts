import { describe, expect, it } from "vitest";
import { journeyChanges, reasonLine, type Declared } from "./journey-changes";
import { parseJourneys } from "./journeys-spec";

/** What changed a journey (AFK-3754): decision 10 of AFK-1826's plan, one rule for every reader. */
const decl = (ref: string, file = "e2e/pay.spec.ts", fast = "e2e"): Declared => ({ ref, test: { file, name: "a guest pays" }, fast });

describe("what changed a journey", () => {
  const main = [decl("J-1"), decl("J-2", "e2e/tip.spec.ts")];

  it("is its test file, on either side", () => {
    const moved = [decl("J-1", "e2e/pay2.spec.ts"), main[1]];
    expect(Object.fromEntries(journeyChanges({ before: main, after: main, paths: ["e2e/tip.spec.ts"], named: [] }))).toEqual({ "J-2": [{ kind: "test", file: "e2e/tip.spec.ts" }] });
    expect([...journeyChanges({ before: main, after: moved, paths: ["e2e/pay.spec.ts"], named: [] }).keys()]).toEqual(["J-1"]);
  });

  it("is its entry, added, removed or changed, only where the change touches .afk/journeys.yaml", () => {
    const after = [decl("J-1", undefined, "e2e-fast"), decl("J-3")];
    expect(journeyChanges({ before: main, after, paths: ["src/a.ts"], named: [] }).size).toBe(0);
    const changes = journeyChanges({ before: main, after, paths: [".afk/journeys.yaml"], named: [] });
    expect(changes.get("J-1")).toEqual([{ kind: "entry", how: "changed", fields: ["fast"] }]);
    expect(changes.get("J-2")).toEqual([{ kind: "entry", how: "removed", fields: [] }]);
    expect(changes.get("J-3")).toEqual([{ kind: "entry", how: "added", fields: [] }]);
  });

  it("is not which steps wait on work, which changes neither what a person does nor the recording (AFK-4635)", () => {
    const marked = [{ ...main[0], waiting: ["The guest waits for the bank"] }, main[1]];
    expect(journeyChanges({ before: main, after: marked, paths: [".afk/journeys.yaml"], named: [] }).size).toBe(0);
    const both = [{ ...marked[0], fast: "e2e-fast" }, main[1]];
    expect(journeyChanges({ before: main, after: both, paths: [".afk/journeys.yaml"], named: [] }).get("J-1")).toEqual([{ kind: "entry", how: "changed", fields: ["fast"] }]);
  });

  it("is not where a round replays it, replay: copy, which changes neither what a person does nor the recording (AFK-10901)", () => {
    const file = "base_url: E2E_BASE_URL\ncopy: { run: sh e2e/serve.sh }\njourneys:\n  AFK-1:\n    test: { file: e2e/pay.spec.ts, name: a guest pays }\n    fast: e2e\n    slow: sh e2e/pay.sh\n    surfaces: [{ kind: browser, name: Desk }]\n";
    const before = parseJourneys(file).journeys;
    const after = parseJourneys(file + "    replay: copy\n").journeys;
    expect(after[0].onCopy).toBe(true);
    expect(journeyChanges({ before, after, paths: [".afk/journeys.yaml"], named: [] }).size).toBe(0);
    const moved = parseJourneys(file.replace("slow: sh e2e/pay.sh", "slow: sh e2e/pay2.sh") + "    replay: copy\n").journeys;
    expect(journeyChanges({ before, after: moved, paths: [".afk/journeys.yaml"], named: [] }).get("AFK-1")).toEqual([{ kind: "entry", how: "changed", fields: ["slow"] }]);
  });

  it("is not the file's room_waits:, which is the staging place's and no journey's (AFK-8193)", () => {
    const file = "base_url: E2E_BASE_URL\njourneys:\n  AFK-1:\n    test: { file: e2e/pay.spec.ts, name: a guest pays }\n    fast: e2e\n    slow: sh e2e/pay.sh\n    surfaces: [{ kind: browser, name: Desk }]\n";
    const before = parseJourneys(file).journeys;
    const after = parseJourneys(file.replace("journeys:\n", "room_waits: /api/sessions/room-waits\njourneys:\n")).journeys;
    expect(journeyChanges({ before, after, paths: [".afk/journeys.yaml"], named: [] }).size).toBe(0);
  });

  it("is a landed todo naming it, and its becoming complete, which the recorder alone passes", () => {
    const changes = journeyChanges({ before: main, after: main, paths: ["e2e/pay.spec.ts"], named: [{ todo: "T-9", refs: ["J-1", "J-2"] }], completed: ["J-1"] });
    expect(changes.get("J-1")!.map(reasonLine)).toEqual(["it became complete", "its test changed (e2e/pay.spec.ts)", "T-9 landed"]);
    expect(changes.get("J-2")!.map(reasonLine)).toEqual(["T-9 landed"]);
  });

  it("is nothing where the change touches neither and names none", () => {
    expect(journeyChanges({ before: main, after: main, paths: ["src/a.ts"], named: [{ todo: "T-9", refs: [] }] }).size).toBe(0);
  });
});
