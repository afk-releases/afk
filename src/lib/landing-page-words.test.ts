import { describe, expect, it } from "vitest";
import type { LandingGraphStep, LandingView } from "./domain/chrome-status";
import { aheadWords, bandLine, barFill, boxWords, compactTime, headline, outputWords, podNoteAt, rowWords, runMs, shardWords, stateWords, waitMs, waitTime } from "./landing-page-words";
import { podNote } from "./landing-words";

/* AFK-4952: what a landing's page says, ticking from each step's start. */

const NOW = Date.parse("2026-11-05T10:00:00.000Z");
const ago = (s: number) => new Date(NOW - s * 1000).toISOString();

const step = (over: Partial<LandingGraphStep>): LandingGraphStep => ({
  id: "check:suite",
  label: "suite",
  stage: "checks",
  group: null,
  state: "passed",
  detail: null,
  startedAt: null,
  ms: null,
  waitingSince: null,
  waitedMs: null,
  usualMs: null,
  needs: [],
  ...over,
});

const view = (over: Partial<LandingView>): LandingView => ({
  id: "l1",
  productId: "p",
  pull: null,
  state: "running",
  repo: "afk",
  ref: "AFK-1",
  title: null,
  doSleeps: false,
  branch: "s/AFK-1/b",
  headSha: "a".repeat(40),
  createdAt: ago(600),
  startedAt: ago(540),
  endedAt: null,
  landedSha: null,
  verifyRound: 2,
  queue: null,
  done: 12,
  total: 21,
  leftMs: null,
  waitingForRoom: 0,
  steps: [],
  output: null,
  conflict: null,
  error: null,
  ...over,
});

describe("a landing page's times", () => {
  it("reads compact, to fit a 152px step", () => {
    expect([0, 47_000, 223_000, 3_900_000].map(compactTime)).toEqual(["0s", "47s", "3m 43s", "1h 5m"]);
    expect([47_000, 420_000].map(waitTime)).toEqual(["47s", "7m"]);
  });

  it("ticks a running step from its start and a wait from its own start, apart from the run", () => {
    expect(runMs(step({ state: "running", startedAt: ago(223), ms: 5 }), NOW)).toBe(223_000);
    expect(runMs(step({ state: "passed", startedAt: ago(223), ms: 60_000 }), NOW)).toBe(60_000);
    expect(waitMs(step({ state: "room", waitingSince: ago(420) }), NOW)).toBe(420_000);
  });

  it("fills a running step's bar towards its usual time, full past it, and draws none without one", () => {
    expect(barFill(step({ state: "running", startedAt: ago(225), usualMs: 450_000 }), NOW)).toBe(0.5);
    expect(barFill(step({ state: "running", startedAt: ago(900), usualMs: 450_000 }), NOW)).toBe(1);
    expect(barFill(step({ state: "running", startedAt: ago(10) }), NOW)).toBeNull();
    expect(barFill(step({ state: "passed", usualMs: 1 }), NOW)).toBeNull();
  });
});

describe("a landing page's words", () => {
  it("says a check waiting for room so, and nothing for one waiting on a need, whose edge says it", () => {
    expect(stateWords(step({ state: "room" }))).toBe("waiting for room");
    expect(stateWords(step({ state: "need", detail: "waiting for build" }))).toBeNull();
    expect(stateWords(step({ state: "pending" }))).toBe("pending");
    expect(stateWords(step({ state: "not_run" }))).toBe("not run");
  });

  it("heads the output with the step's state and time", () => {
    expect(outputWords(step({ state: "running", startedAt: ago(223), usualMs: 450_000 }), NOW, false)).toBe("running · 3m 43s of about 7m 30s");
    expect(outputWords(step({ state: "failed", ms: 358_000 }), NOW, false)).toBe("failed after 5m 58s");
    expect(outputWords(step({ state: "passed", ms: 431_000 }), NOW, true)).toBe("passed in 7m 11s, the last check to end");
    expect(outputWords(step({ state: "room", waitingSince: ago(420) }), NOW, false)).toBe("waiting for room · 7m");
  });

  it("counts a sharded check's shards", () => {
    expect(shardWords([{ state: "passed" }, { state: "running" }, { state: "passed" }, { state: "running" }])).toBe("2 of 4 done");
    expect(shardWords([{ state: "passed" }, { state: "failed" }])).toBe("1 failed");
    expect(shardWords([{ state: "passed" }, { state: "passed" }])).toBe("2 passed");
  });

  it("heads the band for each end, the ends the boards don't draw in today's words", () => {
    expect(headline(view({}), NOW)).toBe("Running · 9 min");
    expect(headline(view({ state: "landed", landedSha: "7c2e91a".padEnd(40, "0") }), NOW)).toBe("Landed on afk as 7c2e91a");
    expect(headline(view({ state: "nothing" }), NOW)).toBe("Main on afk already contained it");
    expect(headline(view({ state: "conflict" }), NOW)).toBe("A conflict on afk");
    expect(headline(view({ state: "failed", steps: [step({ state: "failed", label: "suite 3 of 4" })] }), NOW)).toBe("Failed on afk: suite 3 of 4");
    for (const state of ["held", "declined", "interrupted", "opened"] as const) expect(headline(view({ state }), NOW)).toBe("Failed on afk");
    expect(headline(view({ state: "queued", queue: { ahead: [{ id: "a", ref: "AFK-2", title: null, state: "running" }, { id: "b", ref: "AFK-3", title: null, state: "queued" }], startsInMs: 540_000 } }), NOW)).toBe("2 ahead on afk");
  });

  it("counts a queued landing's place as its card does, a two-landing train as one (AFK-5441)", () => {
    const ahead = (...states: ("running" | "queued")[]) => states.map((state, i) => ({ id: `a${i}`, ref: `AFK-${i}`, title: null, state }));
    const queued = (a: ReturnType<typeof ahead>) => view({ state: "queued", queue: { ahead: a, startsInMs: null } });
    expect(aheadWords(queued(ahead()))).toBe("Starting on afk");
    expect(aheadWords(queued(ahead("running", "running")))).toBe("Next on afk");
    expect(aheadWords(queued(ahead("running", "running", "queued")))).toBe("2 ahead on afk");
    expect(headline(queued(ahead("running", "running")), NOW)).toBe("Next on afk");
  });

  it("gives the count with the checks waiting for room, else about how long is left, and a failure's sentences", () => {
    const at = (iso: string) => iso.slice(11, 16);
    expect(bandLine(view({ waitingForRoom: 3, leftMs: null }), NOW, at)).toBe("12 of 21 done · 3 checks waiting for room in the cell");
    expect(bandLine(view({ leftMs: 240_000 }), NOW, at)).toBe("12 of 21 done · about 4 min left");
    expect(bandLine(view({ state: "landed", endedAt: ago(0), done: 24, total: 24 }), NOW, at)).toBe("Took 9 min · landed 10:00 · 24 of 24 done");
    expect(bandLine(view({ state: "failed", startedAt: ago(420), endedAt: ago(0), doSleeps: true }), NOW, at)).toBe(
      "After 7 min · 10:00 · main is unchanged · the Do wakes with this output when a slot is free",
    );
    // Once its Do has woken, the page says nothing of it.
    expect(bandLine(view({ state: "failed", startedAt: ago(420), endedAt: ago(0) }), NOW, at)).toBe("After 7 min · 10:00 · main is unchanged");
    expect(bandLine(view({ state: "queued", queue: { ahead: [], startsInMs: 540_000 } }), NOW, at)).toBe("Starts in about 9 min");
  });
});

describe("a check's pod's word before its command prints (AFK-5810)", () => {
  it("says each place and step, and counts up from its start as the page ticks", () => {
    const at = (line: string) => podNoteAt(line, NOW);
    expect(at(podNote("node", null, ago(150)))).toBe("[afk] the pod waits for a node, which the cell's pool is adding · 2m");
    expect(at(podNote("room", null, ago(40)))).toBe("[afk] the pod waits for room no node of the cell's pool can make · 40s");
    expect(at(podNote("cell", null, ago(5)))).toBe("[afk] the pod is made again on the cell's own pool · 5s");
    expect(at(podNote("placed", undefined, ago(61)))).toBe("[afk] the pod is on a node, preparing · 1m");
    expect(at(podNote("placed", { step: "tree", pulling: false }, ago(3)))).toBe("[afk] the pod is on a node, preparing: fetching the tree · 3s");
    expect(at(podNote("placed", { step: "keep", pulling: true }, ago(3)))).toBe("[afk] the pod is on a node, preparing: pulling an image, then copying the kept files · 3s");
    expect(at(podNote("placed", { step: "setup", pulling: false }, ago(3)))).toBe("[afk] the pod is on a node, preparing: running setup · 3s");
    expect(at(podNote("placed", { step: "check", pulling: true }, ago(3)))).toBe("[afk] the pod is on a node, preparing: pulling an image, then starting the check · 3s");
  });

  it("counts only its own line, under the notes before it, and drops its start once the output isn't live", () => {
    const text = `[afk] /repos/afk-deploy: afk-deploy at 0123456789ab (main)\n${podNote("node", null, ago(400))}`;
    expect(podNoteAt(text, NOW)).toBe("[afk] /repos/afk-deploy: afk-deploy at 0123456789ab (main)\n[afk] the pod waits for a node, which the cell's pool is adding · 6m");
    expect(podNoteAt(text, null)).toBe("[afk] /repos/afk-deploy: afk-deploy at 0123456789ab (main)\n[afk] the pod waits for a node, which the cell's pool is adding");
    expect(podNoteAt("PASS src/x.test.ts (since 2026-11-05T10:00:00.000Z)", NOW)).toBe("PASS src/x.test.ts (since 2026-11-05T10:00:00.000Z)");
  });
});

describe("a check that says which test files it ran (AFK-11886, the plan's rows 1 to 3)", () => {
  const selected = { selected: 1050, of: 1988, since: null };
  const whole = { selected: null, of: 1988, since: "package.json" };

  it("words its graph box `selected` or `whole` while it runs or once it passed", () => {
    expect(boxWords(step({ state: "running", selection: selected }))).toBe("selected");
    expect(boxWords(step({ state: "passed", selection: whole }))).toBe("whole");
  });

  it("words its graph box in every other state as before", () => {
    expect(boxWords(step({ state: "failed", detail: "timed out", selection: selected }))).toBe("timed out");
    expect(boxWords(step({ state: "room", selection: selected }))).toBe("waiting for room");
    expect(boxWords(step({ state: "running" }))).toBeNull();
  });

  it("words its list row `N of M files` or `all M files`, with thousands commas", () => {
    expect(rowWords(step({ state: "running", selection: selected }))).toBe("1,050 of 1,988 files");
    expect(rowWords(step({ state: "passed", selection: whole }))).toBe("all 1,988 files");
    expect(rowWords(step({ state: "not_run", selection: whole }))).toBe("not run");
  });

  it("heads a running check's output with the files it runs", () => {
    const running = step({ state: "running", startedAt: ago(223), ms: 1, usualMs: 450_000, selection: selected });
    expect(outputWords(running, NOW, false)).toBe("Running the 1,050 of 1,988 test files this change reaches · 3m 43s of about 7m 30s");
    expect(outputWords(step({ state: "running", startedAt: ago(10), ms: 1, selection: whole }), NOW, false)).toBe("Running all 1,988 test files, since the change touches package.json · 10s");
  });

  it("heads a passed check's output with the same tails", () => {
    expect(outputWords(step({ state: "passed", ms: 223_000, selection: selected }), NOW, true)).toBe("Passed: the 1,050 of 1,988 test files this change reaches, in 3m 43s, the last check to end");
    expect(outputWords(step({ state: "passed", ms: 223_000, selection: { ...whole, since: null } }), NOW, false)).toBe("Passed: all 1,988 test files, in 3m 43s");
  });

  it("heads a failed, timed-out or unrun check's output with the same tails, or as before", () => {
    expect(outputWords(step({ state: "failed", ms: 358_000, selection: selected }), NOW, false)).toBe("Failed in the 1,050 of 1,988 test files this change reaches, after 5m 58s");
    expect(outputWords(step({ state: "failed", detail: "timed out", ms: 358_000, selection: whole }), NOW, false)).toBe("Timed out in all 1,988 test files, since the change touches package.json, after 5m 58s");
    expect(outputWords(step({ state: "failed", detail: "could not run", ms: 1000, selection: whole }), NOW, false)).toBe("could not run after 1s");
  });
});
