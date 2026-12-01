import { describe, expect, it } from "vitest";
import { crossedFloors, floorLines, type FloorWorld } from "./chain";

/**
 * A rollback's floors (AFK-11123) on a world of two repos: deploy, whose
 * commits d1 → d2 → d3 are the versions, and afk, which each pins (a1, a2,
 * a3). A floor crosses where what runs holds it and the version doesn't.
 */
const HISTORY: Record<string, string[]> = { d1: ["d1"], d2: ["d1", "d2"], d3: ["d1", "d2", "d3"], a1: ["a1"], a2: ["a1", "a2"], a3: ["a1", "a2", "a3"] };
const PINS: Record<string, string | null> = { d1: "a1", d2: "a2", d3: "a3" };

function world(o: { unknown?: string[]; pins?: Record<string, string | null> } = {}): FloorWorld & { asked: string[] } {
  const asked: string[] = [];
  return {
    asked,
    repo: "deploy",
    contains: async (repo, commit, floor) => {
      asked.push(`${repo}:${floor} in ${commit}`);
      if (o.unknown?.includes(floor)) return null;
      return HISTORY[commit]?.includes(floor) ?? null;
    },
    pinAt: async (v) => (o.pins ?? PINS)[v] ?? null,
  };
}

const FLOOR = { release: "d2", why: "below it the volume renders at 64Gi, a shrink" };
const PINNED = { release: "a2", repo: "afk", why: "a hub before it packs deploy/ whole" };

describe("a rollback's floors", () => {
  it("names a floor of the step's own repo a rollback goes past, as a line that informs", async () => {
    expect(await floorLines("hub", [FLOOR], { version: "d1", running: "d3" }, world())).toEqual([
      { key: "rollback-floor:d2", label: "a rollback of hub to d1 goes past its floor d2: below it the volume renders at 64Gi, a shrink", met: false, overridable: false, informs: true },
    ]);
  });

  it("reads a floor of the repo the target runs at a pin by the commits each version pins", async () => {
    const [line] = await floorLines("hub", [PINNED], { version: "d1", running: "d3" }, world());
    expect(line.label).toBe("a rollback of hub to d1 goes past its floor a2 of afk: a hub before it packs deploy/ whole");
  });

  it("lets a rollback that stays on or above every floor through with no line", async () => {
    expect(await floorLines("hub", [FLOOR, PINNED], { version: "d2", running: "d3" }, world())).toEqual([]);
  });

  it("never reads a move from below the floor, so what runs already lacking it adds nothing", async () => {
    const w = world();
    expect(await floorLines("hub", [{ ...FLOOR, release: "d3" }], { version: "d1", running: "d2" }, w)).toEqual([]);
    expect(w.asked).toEqual(["deploy:d3 in d2"]);
  });

  it("counts a floor git can't read, or a pin it can't, as crossed", async () => {
    const [unread] = await floorLines("hub", [FLOOR], { version: "d1", running: "d3" }, world({ unknown: ["d2"] }));
    expect(unread.label).toBe("git couldn't read whether a rollback of hub to d1 goes past its floor d2, so it counts as past it: below it the volume renders at 64Gi, a shrink");
    const [unpinned] = await floorLines("hub", [PINNED], { version: "d1", running: "d3" }, world({ pins: { d1: null, d3: "a3" } }));
    expect(unpinned).toMatchObject({ key: "rollback-floor:a2", met: false, label: expect.stringMatching(/^git couldn't read whether/) });
  });

  it("finds the crossed floors among a delivery's evidence, and nothing else", async () => {
    const lines = await floorLines("hub", [FLOOR], { version: "d1", running: "d3" }, world());
    const others = [{ key: "rollback", label: "a rollback", met: true, overridable: true }, { key: "floor:prd", label: "the app's floor", met: false, overridable: true }];
    expect(crossedFloors([...others.slice(0, 1), ...lines])).toEqual(lines);
    // The app-store floor gate keys its line `floor:<target>`: a gate that refuses, never a rollback's floor.
    expect(crossedFloors(others)).toEqual([]);
  });
});
