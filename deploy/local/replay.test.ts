import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { findScript, replayTargets, type ReplaySample } from "../../runner/scripted-cli.mts";

// deploy/local/replay.py (AFK-2629): the scripts it gives each replayed
// session and what it reads from its ticks, run in python3 against figures
// made here, and the fixture of profiles it plays. Nothing reaches a sample.
const py = (code: string) => {
  const r = spawnSync("python3", ["-I", "-c", `import sys, json; sys.path.insert(0, ${JSON.stringify(__dirname)}); import replay\n${code}`], { cwd: tmpdir(), encoding: "utf8" });
  expect(r.status, r.stderr).toBe(0);
  return JSON.parse(r.stdout);
};
const fixture = JSON.parse(readFileSync(path.join(__dirname, "replay-profiles.json"), "utf8")) as { profiles: { name: string; job: string; peakAt: number; samples: ReplaySample[] }[] };

describe("deploy/local/replay-profiles.json", () => {
  it("holds six Do lives and an exploration's, as figures alone, each peaking where it says", () => {
    expect(fixture.profiles.filter((p) => p.job === "do")).toHaveLength(6);
    expect(fixture.profiles.filter((p) => p.job === "exploration")).toHaveLength(1);
    for (const p of fixture.profiles) {
      expect(Object.keys(p).sort()).toEqual(["job", "name", "peakAt", "samples"]);
      for (const s of p.samples) {
        expect(s).toHaveLength(4);
        expect(s.every((v) => v === null || typeof v === "number")).toBe(true);
      }
      // Within the hour either side of its peak, and the peak where the profile names it.
      const total = p.samples.reduce((n, s) => n + s[0], 0);
      expect(total).toBeLessThanOrEqual(3700);
      const anon = p.samples.map((s) => replayTargets(s).anonMib);
      let at = 0;
      for (const s of p.samples.slice(0, anon.indexOf(Math.max(...anon)))) at += s[0];
      expect(Math.abs(at - p.peakAt)).toBeLessThanOrEqual(20);
    }
  });
});

describe("deploy/local/replay.py", () => {
  it("scripts a Do that replays and closes its own todo, on each turn a move brings it back for", () => {
    const s = py(`print(json.dumps(replay.script({"name": "a", "job": "do", "peakAt": 300, "samples": [[10, 900, 600, 2]]}, 1000)))`);
    expect(s.turns).toHaveLength(3);
    for (const turn of s.turns) {
      expect(turn[0]).toEqual({ replay: { delay: 700, samples: [[10, 900, 600, 2]] } });
      expect(turn.at(-1)).toMatchObject({ tool: "close_todo", input: { todo_id: "{{step:1:stdout}}", outcome: "done" } });
    }
    // The scripted CLI reads what it writes.
    expect(findScript("```afk-script\n" + JSON.stringify(s) + "\n```")![0][0]).toEqual({ replay: { delay: 700, samples: [[10, 900, 600, 2]] } });
  });

  it("scripts an exploration that replays from its own start, then rests finished", () => {
    const s = py(`print(json.dumps(replay.script({"name": "e", "job": "exploration", "peakAt": 300, "samples": [[10, 900, 600, 2]]})))`);
    expect(s).toEqual([{ replay: { delay: 0, samples: [[10, 900, 600, 2]] } }, { rest: { state: "finished", line: "Replayed its profile" } }]);
  });

  it("cuts a profile to the samples about its peak, its peak where it now falls (AFK-11422)", () => {
    const p = { name: "a", job: "do", peakAt: 30, samples: [[10, 1, 1, 0], [10, 2, 2, 0], [10, 3, 3, 0], [10, 9, 9, 0], [10, 4, 4, 0], [10, 1, 1, 0]] };
    expect(py(`print(json.dumps(replay.shortened(${JSON.stringify(p)}, 2)))`)).toEqual({ ...p, peakAt: 10, samples: [[10, 3, 3, 0], [10, 9, 9, 0]] });
    // Near an end, it keeps n samples all the same.
    const late = { ...p, peakAt: 50 };
    expect(py(`print(json.dumps(replay.shortened(${JSON.stringify(late)}, 3)))`)).toEqual({ ...late, peakAt: 20, samples: [[10, 9, 9, 0], [10, 4, 4, 0], [10, 1, 1, 0]] });
    // Cut on the real fixture, each still holds its whole life's peak.
    for (const f of fixture.profiles) {
      const cut = py(`print(json.dumps(replay.shortened(${JSON.stringify(f)}, 12)))`) as typeof f;
      expect(cut.samples).toHaveLength(12);
      expect(Math.max(...cut.samples.map((s) => replayTargets(s).anonMib))).toBe(Math.max(...f.samples.map((s) => replayTargets(s).anonMib)));
    }
  });

  it("reads memory.pressure's totals in seconds", () => {
    expect(py(`print(json.dumps(replay.pressure_totals("some avg10=1.00 avg60=2.00 avg300=0 total=2500000\\nfull avg10=0.50 avg60=0 avg300=0 total=1200000")))`)).toEqual({ some: 2.5, full: 1.2 });
    expect(py(`print(json.dumps(replay.pressure_totals(None)))`)).toEqual({ some: null, full: null });
  });

  it("reads how many ran at once, a move and its reason, time stalled and the node at its worst", () => {
    const pod = (uid: string, o: Record<string, unknown>) => ({ pod: uid, uid, phase: "Running", reason: null, request: 4608, limit: 9216, ended: null, restarts: 0, current: 3000, high: 6000, stalled: { some: 0, full: 0 }, ...o });
    const ticks = [
      { at: 100, node: { workingSet: 12000, free: 9000 }, pods: { s1: [pod("a", {})], s2: [pod("c", {})] } },
      { at: 115, node: { workingSet: 18000, free: 3000 }, pods: { s1: [pod("a", { stalled: { some: 9, full: 6 }, current: 6100 })], s2: [pod("c", {})] } },
      { at: 130, node: { workingSet: 15000, free: 6000 }, pods: { s1: [pod("a", { phase: "Failed", reason: "Evicted", stalled: null, current: null }), pod("b", { phase: "Pending" })], s2: [pod("c", {})] } },
      { at: 145, node: { workingSet: 14000, free: 7000 }, pods: { s1: [pod("b", {})] } },
    ];
    const profiles = { x: { samples: [[10, 1, 1, 0], [20, 1, 1, 0]] }, y: { samples: [[60, 1, 1, 0]] } };
    const run = { ticks, sessions: { x: "s1", y: "s2" }, closed: { x: 400 }, profiles, started: 50 };
    const r = py(`from types import SimpleNamespace\nprint(json.dumps(replay.summary(SimpleNamespace(**json.loads(${JSON.stringify(JSON.stringify(run))})))))`);
    expect(r.peakRunning).toBe(2);
    expect(r.nodePeakWorkingSet).toBe(18000);
    expect(r.nodeLeastFree).toBe(3000);
    expect(r.sessions.x).toMatchObject({ pods: 2, moves: ["Evicted"], waitedS: 50, ranS: 300, profileS: 30, stalledFullS: 6, peakCurrent: 6100, done: true });
    expect(r.sessions.x.worstStall).toMatchObject({ at: 115, stalledS: 6, nodeFree: 3000, current: 6100, high: 6000 });
    expect(r.sessions.y).toMatchObject({ pods: 1, moves: [], done: false, stalledFullS: 0, worstStall: null });
  });
});
