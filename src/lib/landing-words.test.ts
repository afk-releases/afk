import { describe, expect, it } from "vitest";
import type { LandingOnCard } from "./domain/chrome-status";
import { checkedAgainLine, doingOf, landingLine, landingOfSession, landingSession, landingStateWord, landingTitle, landingWord, minutesWords, needSkipped, placeIn, reusedNote, shortDoing, startsIn, TRAIN_AGAIN_STEP, TRAIN_WAIT_STEP, waitingNote } from "./landing-words";
import { journeySpan } from "./journey-steps";

// AFK-2291: what Activity says of a landing, on its card and in its pane.

const NOW = Date.parse("2026-10-24T00:25:00Z");
const MIN = 60_000;

const card = (over: Partial<LandingOnCard> = {}): LandingOnCard => ({
  id: "l1",
  repo: "afk",
  state: "queued",
  ahead: 2,
  train: null,
  startsInMs: 14 * MIN,
  doing: null,
  doingSince: null,
  landed: null,
  restart: null,
  pull: null,
  ...over,
});

describe("a card's words", () => {
  it("says queued, muted, with its place and when it should start", () => {
    expect(landingWord(card(), "landing")).toEqual({ text: "queued", className: "text-muted-foreground" });
    expect(landingLine(card(), "landing", NOW)).toBe("2 ahead on afk · starts in about 14 min");
    expect(landingLine(card({ ahead: 1, startsInMs: 5 * MIN }), "landing", NOW)).toBe("next on afk · starts in about 5 min");
  });

  it("says what a landing the lander sent back to the queue waits on, in place of its place (AFK-4822)", () => {
    const held = "held: every landing on this repo is failing for want of disk, so it waits in its place for the next try";
    expect(doingOf({ state: "queued", step: held, startedAt: null }, [])).toEqual({ doing: held, since: null });
    expect(doingOf({ state: "queued", step: null, startedAt: null }, [])).toEqual({ doing: null, since: null });
    expect(landingLine(card({ doing: held }), "landing", NOW)).toBe(held);
  });

  it("leaves the start out where the repo has no landed run this week", () => {
    expect(landingLine(card({ ahead: 1, startsInMs: null }), "landing", NOW)).toBe("next on afk");
  });

  it("says landing in the working colour, with what it is checking and for how long", () => {
    const running = card({ state: "running", ahead: 0, startsInMs: null, doing: "checking: suite", doingSince: new Date(NOW - 4 * MIN - 20_000).toISOString() });
    expect(landingWord(running, "landing")).toEqual({ text: "landing", className: "text-primary" });
    expect(landingLine(running, "landing", NOW)).toBe("checking: suite · 4 min");
  });

  it("says landed in green in Proving, with no line of its own, a stored restart included (AFK-10549)", () => {
    const landed = card({ state: "landed", ahead: 0, startsInMs: null, landed: "9d41c7b0a1", restart: "restarted" });
    expect(landingWord(landed, "proving")).toEqual({ text: "landed", className: "text-success" });
    expect(landingLine(landed, "proving", NOW)).toBeNull();
  });

  it("says where its pull request on GitHub has got to, in the band's form for a wait (AFK-10415)", () => {
    const open = card({ state: "in_review", ahead: 0, startsInMs: null, pull: { kind: "approval", since: new Date(NOW - 192 * MIN).toISOString(), approvals: 1, cause: null, sha: null } });
    expect(landingWord(open, "landing")).toEqual({ text: "landing", className: "text-primary" });
    expect(landingLine(open, "landing", NOW)).toBe("waiting for 1 approval on GitHub · 3h 12m");
    const merged = card({ state: "landed", ahead: 0, startsInMs: null, landed: "4f1c2d9aa", pull: { kind: "merged", since: null, approvals: 0, cause: null, sha: "4f1c2d9aa" } });
    expect(landingLine(merged, "done", NOW)).toBe("merged on GitHub as 4f1c2d9");
    // A later push still on the lander says what the lander does.
    const pushing = card({ state: "running", ahead: 0, startsInMs: null, doing: "checking: suite", doingSince: new Date(NOW - 4 * MIN).toISOString(), pull: null });
    expect(landingLine(pushing, "landing", NOW)).toBe("checking: suite · 4 min");
  });

  it("says nothing of its own once the landing has ended short of the push: the card reads as any met wait does", () => {
    const failed = card({ state: "failed", ahead: 0, startsInMs: null });
    expect(landingWord(failed, "blocked")).toBeNull();
    expect(landingLine(failed, "blocked", NOW)).toBeNull();
  });
});

describe("a running landing's minutes", () => {
  it("round as the journey's Landing step rounds them, so the card and the journey agree", () => {
    for (const ms of [20_000, 89_000, 165_000, 4 * MIN + 20_000, 59 * MIN]) expect(minutesWords(ms)).toBe(journeySpan(ms));
    expect(minutesWords(165_000)).toBe("3 min");
  });
});

describe("the estimate", () => {
  it("is the running landing's time left against the week's median, plus a median for each queued ahead", () => {
    expect(startsIn({ runningFor: 4 * MIN, queuedAhead: 1, medianRun: 8 * MIN })).toBe(12 * MIN);
    expect(startsIn({ runningFor: 4 * MIN, queuedAhead: 0, medianRun: 8 * MIN })).toBe(4 * MIN);
  });

  it("counts a running landing past the median as about to push", () => {
    expect(startsIn({ runningFor: 11 * MIN, queuedAhead: 1, medianRun: 8 * MIN })).toBe(8 * MIN);
  });

  it("is a whole median for each where nothing runs, and unknown with no run to go by", () => {
    expect(startsIn({ runningFor: null, queuedAhead: 2, medianRun: 8 * MIN })).toBe(16 * MIN);
    expect(startsIn({ runningFor: 4 * MIN, queuedAhead: 1, medianRun: null })).toBeNull();
  });
});

describe("what a running landing is doing", () => {
  it("names the checks still running, from the earliest of them", () => {
    const landing = { state: "running" as const, step: "checking: types, suite", startedAt: "2026-10-24T00:20:00Z" };
    const runs = [
      { name: "types", state: "passed" as const, startedAt: "2026-10-24T00:20:30Z" },
      { name: "suite", state: "running" as const, startedAt: "2026-10-24T00:20:31Z" },
    ];
    expect(doingOf(landing, runs)).toEqual({ doing: "checking: suite", since: "2026-10-24T00:20:31Z" });
    expect(doingOf({ ...landing, step: "pushing" }, runs)).toEqual({ doing: "pushing", since: "2026-10-24T00:20:00Z" });
  });

  it("names three running checks at most, then a count (AFK-4126)", () => {
    const names = ["suite", "e2e", "types", "guards", "copies", "mac-types", "mac-suite", "diagrams", "reach", "terraform"];
    const step = `checking: ${names.join(", ")}`;
    const landing = { state: "running" as const, step, startedAt: "2026-10-24T00:20:00Z" };
    const runs = names.map((name) => ({ name, state: "running" as const, startedAt: "2026-10-24T00:20:30Z" }));
    expect(doingOf(landing, runs).doing).toBe("checking: suite, e2e, types and 7 more");
    expect(doingOf(landing, runs.slice(0, 4)).doing).toBe("checking: suite, e2e, types and 1 more");
    expect(doingOf(landing, runs.slice(0, 3)).doing).toBe("checking: suite, e2e and types");
    expect(doingOf(landing, runs.slice(0, 2)).doing).toBe("checking: suite and e2e");
    // Before any has started, the lander's step is held to the same three.
    expect(doingOf(landing, []).doing).toBe("checking: suite, e2e, types and 7 more");
    expect(doingOf({ ...landing, step: "checking: types, suite" }, []).doing).toBe("checking: types and suite");
  });

  it("names only the checks actually running, and waits for room where none runs and one waits for it (AFK-4951)", () => {
    const landing = { state: "running" as const, step: "checking: suite-1, suite-2, suite-3, suite-4, types", startedAt: "2026-11-04T10:00:00Z" };
    const run = (name: string, extra: object = {}) => ({ name, state: "running" as const, startedAt: "2026-11-04T10:01:00Z", ...extra });
    const room = { waitsFor: "room" as const, waitingSince: "2026-11-04T10:00:30Z" };
    const runs = [run("suite-1"), run("suite-2", room), run("suite-3", room), run("suite-4", room), run("types")];
    expect(doingOf(landing, runs)).toEqual({ doing: "checking: suite-1 and types", since: "2026-11-04T10:01:00Z" });
    // Waiting for a need, by its record or by a row made before it, isn't checking either.
    expect(doingOf(landing, [run("build"), run("e2e", { waitsFor: "needs" }), run("lint", { output: "[afk] waiting for build" })]).doing).toBe("checking: build");
    // Nothing runs and checks wait for room: "waiting for room", since the earliest wait.
    expect(doingOf(landing, [run("suite-2", room), run("suite-3", { ...room, waitingSince: "2026-11-04T10:00:10Z" })])).toEqual({ doing: "waiting for room", since: "2026-11-04T10:00:10Z" });
  });

  it("names a sharded check once, however many of its shards still run (AFK-4129)", () => {
    const landing = { state: "running" as const, step: "checking: types, suite", startedAt: "2026-10-24T00:20:00Z" };
    const runs = [1, 2, 3, 4].map((n) => ({ name: "suite", state: n === 3 ? ("passed" as const) : ("running" as const), startedAt: `2026-10-24T00:20:3${n}Z`, shard: { index: n, count: 4 } }));
    expect(doingOf(landing, [{ name: "types", state: "running" as const, startedAt: "2026-10-24T00:20:30Z" }, ...runs])).toEqual({ doing: "checking: types and suite", since: "2026-10-24T00:20:30Z" });
    expect(doingOf(landing, runs).doing).toBe("checking: suite");
    // Toward the three names, a sharded check is one.
    const others = ["types", "e2e"].map((name) => ({ name, state: "running" as const, startedAt: "2026-10-24T00:20:30Z" }));
    expect(doingOf(landing, [...others, ...runs]).doing).toBe("checking: types, e2e and suite");
  });
});

describe("a train's words (AFK-4435)", () => {
  it("words the train's steps short for the card and the picker, and leaves every other step as it is", () => {
    expect(shortDoing(TRAIN_WAIT_STEP)).toBe("waiting on those ahead");
    expect(shortDoing(TRAIN_AGAIN_STEP)).toBe("checking again");
    expect(shortDoing("checking: suite")).toBe("checking: suite");
    expect(shortDoing(null)).toBeNull();
  });

  it("counts a train's worth of queued landings for each median run ahead of a queued one", () => {
    const m = 10 * 60_000;
    expect(startsIn({ runningFor: 4 * 60_000, queuedAhead: 0, medianRun: m, running: 2 })).toBe(6 * 60_000);
    expect(startsIn({ runningFor: 4 * 60_000, queuedAhead: 1, medianRun: m, running: 2 })).toBe(6 * 60_000);
    expect(startsIn({ runningFor: 4 * 60_000, queuedAhead: 2, medianRun: m, running: 2 })).toBe(16 * 60_000);
    // One at a time, as before.
    expect(startsIn({ runningFor: 4 * 60_000, queuedAhead: 2, medianRun: m })).toBe(26 * 60_000);
  });
});

describe("a queued landing's place (AFK-5129)", () => {
  const q = (...states: string[]) => states.map((state, i) => ({ id: `l${i}`, state }));
  it("counts the queued ahead and the train as one, however deep", () => {
    expect(placeIn(q("running", "running", "queued", "queued"), "l2")).toBe(1);
    expect(placeIn(q("running", "running", "queued", "queued"), "l3")).toBe(2);
    expect(placeIn(q("queued", "queued"), "l0")).toBe(0);
    expect(placeIn(q("queued", "queued"), "l1")).toBe(1);
  });
  it("is 0 for a running landing, or one not in the queue", () => {
    expect(placeIn(q("running", "queued"), "l0")).toBe(0);
    expect(placeIn(q("running"), "gone")).toBe(0);
  });
});

describe("checkedAgainLine (AFK-6351)", () => {
  const rows = new Map([
    ["a", { ref: "AFK-1", state: "failed" }],
    ["b", { ref: "AFK-2", state: "running" }],
    ["c", { ref: "AFK-3", state: "landed" }],
  ]);
  const rowOf = (id: string) => rows.get(id);

  it("names a carried landing that ended without landing, ahead of the one it was checked on", () => {
    expect(checkedAgainLine({ shas: ["x"], carried: ["a", "b"], moved: "b" }, rowOf)).toBe("checked first on AFK-1's landing, which failed, then again without it");
  });

  it("names the landing that moved where none it carried has ended otherwise", () => {
    expect(checkedAgainLine({ shas: ["x"], carried: ["c", "b"], moved: "b" }, rowOf)).toBe("checked first on AFK-2's landing, which was checked again, then again on it as it then stood");
    expect(checkedAgainLine({ shas: ["x"], carried: [], moved: "b" }, rowOf)).toBe("checked first without AFK-2's landing, which was checked again, then again with it");
    expect(checkedAgainLine({ shas: ["x"], carried: ["c"], moved: "c", why: "handedBack" }, rowOf)).toBe("checked first on AFK-3's landing, which then took a commit of what its checks handed back, then again on that");
  });

  it("says plainly where main moved, or the landing named is gone", () => {
    expect(checkedAgainLine({ shas: ["x"], carried: [], moved: null, why: "newerMain" }, rowOf)).toBe("checked first on an older main, then again on a newer one");
    expect(checkedAgainLine({ shas: ["x"], carried: ["gone"], moved: "gone" }, rowOf)).toBe("checked first on a base that moved, then again");
  });
});

describe("a landing through a pull request's state word (AFK-10411)", () => {
  it("reads open on GitHub while its pull request is open, and merged on GitHub for a merge afk didn't check, never failed", () => {
    expect(landingStateWord({ state: "in_review" })).toBe("open on GitHub");
    expect(landingStateWord({ state: "merged" })).toBe("merged on GitHub");
    expect(landingStateWord({ state: "failed" })).toBe("failed");
  });
});

// AFK-10697: a landing as Activity's picker names it and the address that opens it.
describe("a landing in Activity's picker", () => {
  it("names it as the todo page's Work section does", () => {
    expect(landingTitle({ state: "landed", repoName: "afk", landedSha: "c87fb2d".padEnd(40, "0") })).toBe("Landing on afk as c87fb2d");
    expect(landingTitle({ state: "nothing", repoName: "afk", landedSha: null })).toBe("Main on afk already contained it");
    expect(landingTitle({ state: "conflict", repoName: "afk", landedSha: null })).toBe("Landing on afk");
  });

  it("opens one by its id at ?session=landing:<id>, and reads no landing out of any other address", () => {
    expect(landingSession("l1")).toBe("landing:l1");
    expect(landingOfSession("landing:l1")).toBe("l1");
    for (const other of [null, "landing", "landing:", "s1"]) expect(landingOfSession(other)).toBeNull();
  });
});
