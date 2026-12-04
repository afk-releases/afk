import { execFile } from "node:child_process";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { pruneServerReadings, spawnReadingsSince, writeSpawnReading } from "@/lib/store/bound/server-readings";
import { behindRequest, withRequestNote, type RequestNote } from "./request-note";
import { writeSpawnHolds } from "./server-readings";
import { relayingExecFile, relayStatus, startRelay, stopRelay } from "./exec-relay";
import { commandOf, countSpawnHolds, SPAWN_HOLD_MS, spawnCaller, spawnsAs, spawnsWithin, takeSpawnTallies, tallyRelayed, tallySpawn } from "./spawn-holds";

/** Run a real process and wait for it to end, its failure included. */
const run = (file: string, args: string[] = []) => new Promise<void>((resolve) => execFile(file, args, { cwd: tmpdir() }, () => resolve()));

const note = (): RequestNote => ({ statements: 0 }) as RequestNote;

beforeEach(() => {
  countSpawnHolds();
  takeSpawnTallies();
});
afterEach(() => {
  takeSpawnTallies();
});

describe("the spawn holds (AFK-7713)", () => {
  it("counts a spawn once, however many copies of the module subscribe, and reads a mark one copy made from the other", async () => {
    vi.resetModules();
    const again = await import("./spawn-holds");
    again.countSpawnHolds();
    await again.spawnsAs("lander", () => run("git", ["--version"]));
    const tallies = takeSpawnTallies();
    expect(tallies).toEqual([expect.objectContaining({ caller: "lander", command: "git", spawns: 1 })]);
    expect(tallies[0].holdMs).toBeGreaterThan(0);
    expect(tallies[0].holdMaxMs).toBe(tallies[0].holdMs);
    // One tally the process over: the copy's take finds the first copy's take already had it.
    expect(again.takeSpawnTallies()).toEqual([]);
  });

  it("closes a spawn that fails before exec at its error, and tallies nothing for it", async () => {
    await run("afk-no-such-command-7713");
    expect(takeSpawnTallies()).toEqual([]);
    await run("git", ["--version"]);
    expect(takeSpawnTallies()).toEqual([expect.objectContaining({ command: "git", spawns: 1 })]);
  });

  it("keeps the command's file name alone, never its directories or arguments", async () => {
    await run("/bin/sh", ["-c", "true secret-looking-argument"]);
    const [t] = takeSpawnTallies();
    expect(t.command).toBe("sh");
    expect(JSON.stringify(t)).not.toContain("secret-looking-argument");
    expect(commandOf(undefined)).toBe("unknown");
  });

  it("tells the lander, a route, work behind a route and anything else apart", async () => {
    await spawnsAs("lander", () => withRequestNote(note(), () => run("git", ["--version"])));
    await withRequestNote(note(), () => run("git", ["--version"]));
    await withRequestNote(note(), () => behindRequest(() => run("git", ["--version"])));
    await run("git", ["--version"]);
    const by = Object.fromEntries(takeSpawnTallies().map((t) => [t.caller, t.spawns]));
    expect(by).toEqual({ lander: 1, route: 1, behind: 1, other: 1 });
    expect(spawnCaller()).toBe("other");
  });

  it("counts a call the exec relay runs as relayed, by the caller that made it, and not as a fork", async () => {
    const relayed = relayingExecFile(await import("node:child_process"));
    startRelay();
    try {
      const by = Date.now() + 5_000;
      while (!relayStatus().ready && Date.now() < by) await new Promise((r) => setTimeout(r, 10));
      takeSpawnTallies();
      await spawnsAs("lander", () => new Promise((r) => relayed("git", ["--version"], r)));
      const [t] = takeSpawnTallies();
      expect(t).toMatchObject({ caller: "lander", command: "git", spawns: 0, holdMs: 0, relayed: 1 });
      expect(t.relayedMs).toBeGreaterThan(0);
    } finally {
      stopRelay();
    }
  });

  it("adds a caller's holds, keeps the longest, and takes them once", () => {
    tallySpawn("route", "git", 40);
    tallySpawn("route", "git", 50);
    tallySpawn("route", "kubectl", 10);
    expect(takeSpawnTallies()).toEqual([
      { caller: "route", command: "git", spawns: 2, holdMs: 90, holdMaxMs: 50, relayed: 0, relayedMs: 0, relayedMaxMs: 0 },
      { caller: "route", command: "kubectl", spawns: 1, holdMs: 10, holdMaxMs: 10, relayed: 0, relayedMs: 0, relayedMaxMs: 0 },
    ]);
    expect(takeSpawnTallies()).toEqual([]);
  });

  it("puts back what a failed write took, beside what came since", async () => {
    tallySpawn("lander", "git", 40);
    tallySpawn("route", "git", 30);
    tallyRelayed("route", "git", 0.5);
    let calls = 0;
    const failing = async () => {
      if (calls++ === 1) throw new Error("store down");
    };
    await expect(writeSpawnHolds("2026-01-05T10:00:00.000Z", "leader", failing)).rejects.toThrow("store down");
    tallySpawn("route", "git", 60);
    tallyRelayed("route", "git", 0.25);
    expect(takeSpawnTallies()).toEqual([{ caller: "route", command: "git", spawns: 2, holdMs: 90, holdMaxMs: 60, relayed: 2, relayedMs: 0.75, relayedMaxMs: 0.5 }]);
  });
});

describe("spawn_readings", () => {
  const H = "2026-01-05T10:00:00.000Z";

  it("folds a holder's writes in one hour into one row a caller's command: the spawns and holds added, the longest kept", async () => {
    const holder = `p/${Math.random()}`;
    await writeSpawnReading(H, holder, "leader", { caller: "lander", command: "git", spawns: 3, holdMs: 120, holdMaxMs: 50, relayed: 5, relayedMs: 2, relayedMaxMs: 0.75 });
    await writeSpawnReading(H, holder, "leader", { caller: "lander", command: "git", spawns: 1, holdMs: 70, holdMaxMs: 70, relayed: 1, relayedMs: 0.5, relayedMaxMs: 0.5 });
    await writeSpawnReading(H, holder, "leader", { caller: "route", command: "git", spawns: 1, holdMs: 40, holdMaxMs: 40, relayed: 0, relayedMs: 0, relayedMaxMs: 0 });
    const rows = (await spawnReadingsSince(H)).filter((r) => r.holder === holder);
    expect(rows).toEqual([
      { hour: H, holder, role: "leader", caller: "lander", command: "git", spawns: 4, holdMs: 190, holdMaxMs: 70, relayed: 6, relayedMs: 2.5, relayedMaxMs: 0.75 },
      { hour: H, holder, role: "leader", caller: "route", command: "git", spawns: 1, holdMs: 40, holdMaxMs: 40, relayed: 0, relayedMs: 0, relayedMaxMs: 0 },
    ]);
  });

  it("goes with server_readings' prune", async () => {
    const holder = `p/${Math.random()}`;
    await writeSpawnReading("2025-12-01T10:00:00.000Z", holder, "leader", { caller: "other", command: "git", spawns: 1, holdMs: 1, holdMaxMs: 1, relayed: 0, relayedMs: 0, relayedMaxMs: 0 });
    await pruneServerReadings("2025-12-02T00:00:00.000Z");
    expect((await spawnReadingsSince("2025-12-01T00:00:00.000Z")).filter((r) => r.holder === holder)).toEqual([]);
  });
});

describe("spawnsWithin (AFK-8989)", () => {
  it("lets as many units start together as keep their holds within the line, and at least one", () => {
    // Activity's Done cards: afk's two repos and an index refresh, three spawns a product, at the stall log's 500 ms.
    expect(spawnsWithin(500, 3)).toBe(3);
    expect(spawnsWithin(500, 2)).toBe(5);
    expect(spawnsWithin(500, 40)).toBe(1);
    expect(spawnsWithin(500, 0)).toBe(Math.floor(500 / SPAWN_HOLD_MS));
  });
});
