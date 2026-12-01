// AFK-4410: the hub's server watches its own starts in each cell, and the
// Inbox tells the Admins once a cell stops starting sessions.

import { beforeEach, describe, expect, it, vi } from "vitest";

const live = vi.hoisted(() => ({ nudge: vi.fn() }));
vi.mock("../live", () => live);

import {
  cellStartAlerts,
  cellStartReading,
  durationWords,
  keptStartWatch,
  resetStartWatchForTests,
  restoreStartWatch,
  startAsked,
  startDropped,
  startFailed,
  startFirstTurn,
  startHelloed,
  startPodWaits,
  watchCellStarts,
  watchFirstTurn,
} from "./start-watch";
import type { PauseStrength } from "./types";

const T0 = Date.parse("2026-11-02T03:00:00Z");
const min = (m: number) => T0 + m * 60_000;
const CELL: { id: string; name: string; pause: PauseStrength | null } = { id: "cell-a", name: "acme", pause: null };
const tick = (m: number, cells = [CELL]) => watchCellStarts(cells, min(m));

beforeEach(() => {
  resetStartWatchForTests(min(-120));
  live.nudge.mockClear();
});

describe("the cell-start watch (AFK-4410)", () => {
  it("1. raises one alert for a cell once two starts fail there within 30 minutes, From afk with the cell's name", () => {
    startFirstTurn("cell-a", min(-60));
    startAsked("cell-a", "acme", "s1", min(0));
    startFailed("cell-a", "acme", "s1", "hello", null, min(20));
    tick(20);
    expect(cellStartAlerts(min(20))).toEqual([]);
    startAsked("cell-a", "acme", "s2", min(5));
    startFailed("cell-a", "acme", "s2", "pod", 'pods "afk-s2" is forbidden: exceeded quota: afk-cell', min(25));
    tick(25);
    const [item, ...rest] = cellStartAlerts(min(25));
    expect(rest).toEqual([]);
    expect(item).toMatchObject({
      key: "alert:cell-start:cell-a",
      kind: "alert",
      product: null,
      from: { lead: "afk", trail: null },
      title: "acme isn't starting sessions",
      subject: "acme not starting sessions",
      snippet: "Two starts failed in the last 30 minutes.",
      at: new Date(min(-60)).toISOString(),
      alert: { id: "cell-start:cell-a" },
    });
    expect(item.alert!.body).toEqual([
      "Two starts failed there in the last 30 minutes: in one, the runner didn't say hello within 20 minutes; and in one, the cell couldn't make the session's pod.",
      "No session there has reached its first turn for 1 hour 25 minutes.",
      "Until a start there succeeds, no session in acme can start or be woken, the ops manager included. The board still serves.",
      "The last failure's reason, as the cluster gave it:",
      'pods "afk-s2" is forbidden: exceeded quota: afk-cell',
      "To find out what is wrong and fix it yourself, use the laptop kit, which runs on your own laptop, outside afk.",
      "This leaves the Inbox once a session there reaches a first turn and none fails for 10 minutes.",
    ]);
    // The window rolls with now.
    expect(cellStartAlerts(min(51))[0].snippet).toBe("One start failed in the last 30 minutes.");
  });

  it("1. two failures more than 30 minutes apart raise nothing", () => {
    startFailed("cell-a", "acme", "s1", "hello", null, min(0));
    startFailed("cell-a", "acme", "s2", "hello", null, min(31));
    tick(31);
    expect(cellStartAlerts(min(31))).toEqual([]);
  });

  it("2. raises it for a start with no hello 10 minutes after the cell was asked, and says so", () => {
    startAsked("cell-a", "acme", "s1", min(0));
    tick(9);
    expect(cellStartAlerts(min(9))).toEqual([]);
    tick(10);
    const [item] = cellStartAlerts(min(14));
    expect(item.snippet).toBe("A start has waited 14 minutes for the runner.");
    expect(item.alert!.body[0]).toBe("One start there has waited 14 minutes for the runner to say hello, not counting time the pod waited for room.");
    expect(item.alert!.body[1]).toBe("No session there has reached its first turn since afk's server started watching, 2 hours 14 minutes ago.");
    expect(live.nudge).toHaveBeenCalledTimes(1);
  });

  it("2. leaves out time the cell reports the pod waiting for room", () => {
    startAsked("cell-a", "acme", "s1", min(0));
    startPodWaits("cell-a", new Map([["s1", "room"]]), min(1));
    startPodWaits("cell-a", new Map([["s1", "room"]]), min(6));
    startPodWaits("cell-a", new Map(), min(8));
    // 15 minutes since the ask, 7 of them waiting for room: 8 counted.
    tick(15);
    expect(cellStartAlerts(min(15))).toEqual([]);
    tick(17);
    expect(cellStartAlerts(min(17))).toHaveLength(1);
  });

  it("2. counts time the pod waits for a node", () => {
    startAsked("cell-a", "acme", "s1", min(0));
    for (let m = 1; m <= 10; m++) startPodWaits("cell-a", new Map([["s1", "node"]]), min(m));
    tick(10);
    expect(cellStartAlerts(min(10))).toHaveLength(1);
  });

  it("3. a cell whose pods wait for room 20 minutes, with no failure, raises nothing", () => {
    for (const s of ["s1", "s2", "s3"]) startAsked("cell-a", "acme", s, min(0));
    for (let m = 0; m <= 20; m++) {
      startPodWaits("cell-a", new Map([["s1", "room"], ["s2", "room"], ["s3", "room"]]), min(m));
      tick(m);
    }
    expect(cellStartAlerts(min(20))).toEqual([]);
    for (const s of ["s1", "s2", "s3"]) startHelloed(s, min(20));
    tick(21);
    expect(cellStartAlerts(min(21))).toEqual([]);
    expect(live.nudge).not.toHaveBeenCalled();
  });

  it("3. a pod that waits for room 90 minutes, past the hub's 20-minute hello wait, raises nothing while it waits and once it says hello (AFK-5797)", () => {
    startAsked("cell-a", "acme", "s1", min(0));
    for (let m = 0; m <= 90; m++) {
      startPodWaits("cell-a", new Map([["s1", "room"]]), min(m));
      tick(m);
    }
    expect(cellStartAlerts(min(90))).toEqual([]);
    startPodWaits("cell-a", new Map(), min(91));
    startHelloed("s1", min(92));
    tick(92);
    expect(cellStartAlerts(min(92))).toEqual([]);
    expect(cellStartReading("cell-a", min(92)).failures).toBe(0);
    expect(live.nudge).not.toHaveBeenCalled();
  });

  it("4. lifts once a start reaches its first turn and none fails for 10 minutes, and a failure inside keeps the one item up", () => {
    startFailed("cell-a", "acme", "s1", "hello", null, min(0));
    startFailed("cell-a", "acme", "s2", "hello", null, min(1));
    tick(1);
    expect(cellStartAlerts(min(1))).toHaveLength(1);
    startFirstTurn("cell-a", min(5));
    tick(10);
    expect(cellStartAlerts(min(10))).toHaveLength(1);
    // A flap inside the window: the same item stays, and the wait starts again.
    startFailed("cell-a", "acme", "s3", "pod", null, min(12));
    tick(16);
    expect(cellStartAlerts(min(16)).map((i) => i.key)).toEqual(["alert:cell-start:cell-a"]);
    startFirstTurn("cell-a", min(17));
    tick(26);
    expect(cellStartAlerts(min(26))).toHaveLength(1);
    tick(27);
    expect(cellStartAlerts(min(27))).toEqual([]);
    // The failures before the lift don't raise it again.
    tick(28);
    expect(cellStartAlerts(min(28))).toEqual([]);
    expect(cellStartReading("cell-a", min(28))).toEqual({ failing: false, failures: 3 });
  });

  it("4. an overdue start keeps it up until that start says hello and a later one reaches its first turn", () => {
    startAsked("cell-a", "acme", "s1", min(0));
    tick(10);
    startFirstTurn("cell-a", min(11));
    tick(25);
    expect(cellStartAlerts(min(25))).toHaveLength(1);
    startHelloed("s1", min(26));
    startFirstTurn("cell-a", min(27));
    tick(36);
    expect(cellStartAlerts(min(36))).toHaveLength(1);
    tick(37);
    expect(cellStartAlerts(min(37))).toEqual([]);
  });

  it("5. two failing cells raise two items, a paused one among them, and pausing an up cell keeps its item", () => {
    const b = { ...CELL, id: "cell-b", name: "fixture" };
    const c = { id: "cell-c", name: "globex", pause: "now" as const };
    for (const cell of [b, CELL, c]) {
      startFailed(cell.id, cell.name, `${cell.id}-1`, "hello", null, min(0));
      startFailed(cell.id, cell.name, `${cell.id}-2`, "admission", null, min(1));
    }
    tick(1, [CELL, b, c]);
    expect(live.nudge).toHaveBeenCalledTimes(1);
    const items = cellStartAlerts(min(2));
    expect(items.map((i) => i.title)).toEqual(["fixture isn't starting sessions", "acme isn't starting sessions", "globex isn't starting sessions"]);
    expect(items[0].alert!.body[0]).toBe(
      "Two starts failed there in the last 30 minutes: in one, the runner didn't say hello within 20 minutes; and in one, no room came free for it within 6 hours.",
    );
    // Paused while up (AFK-5154): it stays, and says the pause.
    tick(3, [{ ...CELL, pause: "turn" }, b, c]);
    const after = cellStartAlerts(min(3));
    expect(after.map((i) => i.title)).toEqual(["fixture isn't starting sessions", "acme isn't starting sessions", "globex isn't starting sessions"]);
    expect(after[1].at).toBe(items[1].at);
    expect(after[1].alert!.body[1]).toBe(
      "acme is paused after the current turn: no Do starts or comes back there, and the managers' scheduled runs wait, but release Verifies, managers woken by an event and sessions people start still start.",
    );
    expect(live.nudge).toHaveBeenCalledTimes(1);
  });

  it("5. several starts of one kind, and several overdue, are worded", () => {
    for (const s of ["s1", "s2", "s3"]) startFailed("cell-a", "acme", s, "hello", null, min(0));
    startAsked("cell-a", "acme", "s4", min(0));
    startAsked("cell-a", "acme", "s5", min(2));
    tick(15);
    const [item] = cellStartAlerts(min(15));
    expect(item.alert!.body.slice(0, 2)).toEqual([
      "Three starts failed there in the last 30 minutes: in each, the runner didn't say hello within 20 minutes.",
      "Two starts there are waiting for their runners to say hello, the longest for 15 minutes, not counting time their pods waited for room.",
    ]);
  });

  it("a start that ends for a reason not the cell's is forgotten, not counted", () => {
    startAsked("cell-a", "acme", "s1", min(0));
    startDropped("s1");
    tick(30);
    expect(cellStartAlerts(min(30))).toEqual([]);
  });

  it("AFK-4735 1. a restart (a new leader) finds the same item up, with the same key and `at`", () => {
    startFirstTurn("cell-a", min(-60));
    startFailed("cell-a", "acme", "s1", "hello", null, min(0));
    startFailed("cell-a", "acme", "s2", "pod", null, min(1));
    tick(1);
    const [before] = cellStartAlerts(min(1));
    const value = keptStartWatch();
    // The leader goes; a new one starts watching an hour later, with nothing in memory.
    resetStartWatchForTests(min(60));
    expect(cellStartAlerts(min(60))).toEqual([]);
    restoreStartWatch(value);
    live.nudge.mockClear();
    tick(60);
    const [after, ...rest] = cellStartAlerts(min(60));
    expect(rest).toEqual([]);
    expect(after.key).toBe(before.key);
    expect(after.at).toBe(before.at);
    expect(after.at).toBe(new Date(min(-60)).toISOString());
    // Not raised again: nothing changed for the Inbox to be nudged about.
    expect(live.nudge).not.toHaveBeenCalled();
    expect(cellStartReading("cell-a", min(60)).failing).toBe(true);
  });

  it("AFK-4735 2. a restart just before the 10 quiet minutes end lifts on time, not early and not lost", () => {
    startFailed("cell-a", "acme", "s1", "hello", null, min(0));
    startFailed("cell-a", "acme", "s2", "hello", null, min(1));
    tick(1);
    startFirstTurn("cell-a", min(5));
    tick(14);
    const value = keptStartWatch();
    resetStartWatchForTests(min(14.5));
    restoreStartWatch(value);
    tick(14.5);
    expect(cellStartAlerts(min(14.5))).toHaveLength(1);
    // 9 minutes 59 seconds after the first turn: still up.
    tick(14 + 59 / 60);
    expect(cellStartAlerts(min(14 + 59 / 60))).toHaveLength(1);
    tick(15);
    expect(cellStartAlerts(min(15))).toEqual([]);
    expect(cellStartReading("cell-a", min(15)).failing).toBe(false);
  });

  it("AFK-4735 what a new leader's starts said before its first tick is folded into what it takes up", () => {
    startFailed("cell-a", "acme", "s1", "hello", null, min(0));
    startFailed("cell-a", "acme", "s2", "hello", null, min(1));
    tick(1);
    startFirstTurn("cell-a", min(5));
    const value = keptStartWatch();
    resetStartWatchForTests(min(8));
    // Before the new leader's first tick, a start there fails again: the quiet wait starts again.
    startFailed("cell-a", "acme", "s3", "pod", null, min(8));
    restoreStartWatch(value);
    tick(15);
    expect(cellStartAlerts(min(15))[0].alert!.body[0]).toBe(
      "Three starts failed there in the last 30 minutes: in two, the runner didn't say hello within 20 minutes; and in one, the cell couldn't make the session's pod.",
    );
    startFirstTurn("cell-a", min(9));
    tick(18);
    expect(cellStartAlerts(min(18))).toHaveLength(1);
    tick(19);
    expect(cellStartAlerts(min(19))).toEqual([]);
  });

  it("AFK-4735 a kept watch it can't read starts afresh", () => {
    restoreStartWatch("{not json");
    restoreStartWatch(null);
    tick(0);
    expect(cellStartAlerts(min(0))).toEqual([]);
  });

  it("says durations in words", () => {
    expect(durationWords(30_000)).toBe("1 minute");
    expect(durationWords(14 * 60_000)).toBe("14 minutes");
    expect(durationWords(120 * 60_000)).toBe("2 hours");
    expect(durationWords(61 * 60_000)).toBe("1 hour 1 minute");
  });
});

/** A runner's link as `watchFirstTurn` reads it, settled by hand. */
function link() {
  let turn!: (at: number) => void;
  let over!: (v: { closed: boolean }) => void;
  return {
    firstTurn: new Promise<number>((r) => (turn = r)),
    over: new Promise<{ closed: boolean }>((r) => (over = r)),
    turn: (at: number) => turn(at),
    end: (closed = false) => over({ closed }),
  };
}

/** A start asked at `asked` and helloed a minute later, watched to its first turn. */
function helloed(session: string, asked: number) {
  const l = link();
  startAsked("cell-a", "acme", session, min(asked));
  startHelloed(session, min(asked + 1));
  const watched = watchFirstTurn("cell-a", "acme", session, l);
  return { ...l, watched };
}

describe("a start whose session ends after its hello and before its first turn (AFK-4627)", () => {
  it("1. counts as a failure of its cell, of a kind of its own, and a helloed start is never overdue", async () => {
    vi.spyOn(Date, "now").mockReturnValue(min(3));
    try {
      const s = helloed("s1", 0);
      tick(20);
      expect(cellStartAlerts(min(20))).toEqual([]);
      s.end();
      await s.watched;
      expect(cellStartReading("cell-a", min(3))).toEqual({ failing: false, failures: 1 });
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("2. two in one cell within 30 minutes raise its alert, worded in its several-start form", async () => {
    vi.spyOn(Date, "now").mockReturnValue(min(3));
    const a = helloed("s1", 0);
    a.end();
    await a.watched;
    vi.spyOn(Date, "now").mockReturnValue(min(20));
    const b = helloed("s2", 15);
    b.end();
    await b.watched;
    vi.restoreAllMocks();
    tick(20);
    const [item] = cellStartAlerts(min(20));
    expect(item.alert!.body[0]).toBe(
      "Two starts failed there in the last 30 minutes: in each, the runner said hello but the session ended before a first turn.",
    );
  });

  it("3. one beside a failure of another kind within 30 minutes raises the alert, worded in its one-start form", async () => {
    startFailed("cell-a", "acme", "s0", "pod", null, min(0));
    vi.spyOn(Date, "now").mockReturnValue(min(10));
    const a = helloed("s1", 5);
    a.end();
    await a.watched;
    vi.restoreAllMocks();
    tick(10);
    const [item] = cellStartAlerts(min(10));
    expect(item.alert!.body[0]).toBe(
      "Two starts failed there in the last 30 minutes: in one, the cell couldn't make the session's pod; and in one, the runner said hello but the session ended before a first turn.",
    );
  });

  it("4. a session that ends after its first turn counts nothing, and the turn reaches the cell", async () => {
    for (const s of ["s1", "s2"]) {
      const l = helloed(s, 0);
      l.turn(min(2));
      l.end();
      await l.watched;
    }
    tick(5);
    expect(cellStartAlerts(min(5))).toEqual([]);
    expect(cellStartReading("cell-a", min(5))).toEqual({ failing: false, failures: 0 });
    // Its first turn lifts an alert as any first turn does. Beside the two first turns, three failures outnumber them (AFK-9122).
    startFailed("cell-a", "acme", "s3", "pod", null, min(6));
    startFailed("cell-a", "acme", "s4", "pod", null, min(7));
    startFailed("cell-a", "acme", "s6", "pod", null, min(7));
    tick(7);
    expect(cellStartAlerts(min(7))).toHaveLength(1);
    const l = helloed("s5", 8);
    l.turn(min(10));
    await l.watched;
    tick(20);
    expect(cellStartAlerts(min(20))).toEqual([]);
  });

  it("5. one the hub asked to close, a person's End among them, counts nothing", async () => {
    for (const s of ["s1", "s2"]) {
      const l = helloed(s, 0);
      l.end(true);
      await l.watched;
    }
    tick(5);
    expect(cellStartAlerts(min(5))).toEqual([]);
    expect(cellStartReading("cell-a", min(5))).toEqual({ failing: false, failures: 0 });
  });
});

describe("a paused cell (AFK-5154)", () => {
  const LINES = {
    todos:
      "acme is paused after running todos finish: no new Do starts there, but Verifies, the managers, sessions people start and Dos coming back to their todos still start.",
    turn: "acme is paused after the current turn: no Do starts or comes back there, and the managers' scheduled runs wait, but release Verifies, managers woken by an event and sessions people start still start.",
    now: "acme is paused now: no Do starts or comes back there, and the managers' scheduled runs wait, but release Verifies, managers woken by an event and sessions people start still start.",
  } as const;

  for (const strength of ["todos", "turn", "now"] as const) {
    it(`1. at \`${strength}\`, raises the alert from the starts it still takes, and says the pause after the failures`, () => {
      const paused = [{ ...CELL, pause: strength }];
      startFirstTurn("cell-a", min(-60));
      startFailed("cell-a", "acme", "s1", "hello", null, min(0));
      tick(0, paused);
      expect(cellStartAlerts(min(0))).toEqual([]);
      startFailed("cell-a", "acme", "s2", "hello", null, min(5));
      tick(5, paused);
      const [item, ...rest] = cellStartAlerts(min(5));
      expect(rest).toEqual([]);
      expect(item.title).toBe("acme isn't starting sessions");
      expect(item.alert!.body.slice(0, 3)).toEqual([
        "Two starts failed there in the last 30 minutes: in each, the runner didn't say hello within 20 minutes.",
        LINES[strength],
        "No session there has reached its first turn for 1 hour 5 minutes.",
      ]);
      expect(cellStartReading("cell-a", min(5))).toEqual({ failing: true, failures: 2 });
    });

    it(`2. at \`${strength}\`, lifts as an unpaused cell does`, () => {
      const paused = [{ ...CELL, pause: strength }];
      startFailed("cell-a", "acme", "s1", "hello", null, min(0));
      startFailed("cell-a", "acme", "s2", "pod", null, min(1));
      tick(1, paused);
      startFirstTurn("cell-a", min(5));
      tick(14, paused);
      expect(cellStartAlerts(min(14))).toHaveLength(1);
      tick(15, paused);
      expect(cellStartAlerts(min(15))).toEqual([]);
    });
  }

  it("3. an unpaused cell's alert says no pause, and a Resume takes the line away", () => {
    startFailed("cell-a", "acme", "s1", "hello", null, min(0));
    startFailed("cell-a", "acme", "s2", "hello", null, min(1));
    tick(1, [{ ...CELL, pause: "todos" }]);
    expect(cellStartAlerts(min(1))[0].alert!.body).toContain(LINES.todos);
    tick(2);
    expect(cellStartAlerts(min(2))[0].alert!.body.some((l) => l.includes("is paused"))).toBe(false);
  });

  it("4. a Do a `now` pause rests while its start is in flight counts no failure: the hub ends it after its turn", async () => {
    tick(0, [{ ...CELL, pause: "now" }]);
    startAsked("cell-a", "acme", "s1", min(0));
    startHelloed("s1", min(2));
    await watchFirstTurn("cell-a", "acme", "s1", { firstTurn: new Promise(() => {}), over: Promise.resolve({ closed: true }) });
    tick(15, [{ ...CELL, pause: "now" }]);
    expect(cellStartAlerts(min(15))).toEqual([]);
    expect(cellStartReading("cell-a", min(15))).toEqual({ failing: false, failures: 0 });
  });

  it("5. a watch kept before AFK-5154, with `paused` a boolean, is read as no strength until the next tick", () => {
    const kept = { since: min(-120), cells: { "cell-a": { name: "acme", failures: [], lastFirstTurnAt: null, badAt: null, turnAfterBad: null, upSince: null, stoppedAt: null, liftedAt: null, paused: true } } };
    resetStartWatchForTests(min(0));
    restoreStartWatch(JSON.stringify(kept));
    const cell = (JSON.parse(keptStartWatch()) as { cells: Record<string, Record<string, unknown>> }).cells["cell-a"];
    expect(cell.pause).toBeNull();
    expect("paused" in cell).toBe(false);
    tick(1, [{ ...CELL, pause: "turn" }]);
    expect((JSON.parse(keptStartWatch()) as { cells: Record<string, Record<string, unknown>> }).cells["cell-a"].pause).toBe("turn");
  });
});

describe("a busy cell, whose own starts weigh its failures (AFK-9122)", () => {
  /** `n` sessions of `job` reaching their first turn there at minute `m`. */
  const turns = (n: number, m: number, job: string | null = "verify") => {
    for (let i = 0; i < n; i++) startFirstTurn("cell-a", min(m), job);
  };
  /** A start of `job` asked at `asked`, failing at `at`. */
  const fails = (id: string, asked: number, at: number, job = "do") => {
    startAsked("cell-a", "acme", id, min(asked), job);
    startFailed("cell-a", "acme", id, "pod", null, min(at));
  };
  const words = (m: number) => {
    const [item] = cellStartAlerts(min(m));
    return { title: item.title, subject: item.subject, snippet: item.snippet, body: item.alert!.body };
  };
  const KIT = "To find out what is wrong and fix it yourself, use the laptop kit, which runs on your own laptop, outside afk.";
  const LIFT = "This leaves the Inbox once a session there reaches a first turn and none fails for 10 minutes.";

  it("5. a quiet cell, whose last first turn is more than 15 minutes old, keeps 2 failures or 10 minutes", () => {
    turns(5, -16);
    fails("s1", 0, 0);
    fails("s2", 0, 20);
    tick(20);
    expect(words(20).title).toBe("acme isn't starting sessions");
    resetStartWatchForTests(min(-120));
    turns(5, -16);
    startAsked("cell-a", "acme", "s3", min(0), "do");
    tick(10);
    expect(words(10).body.slice(1, 3)).toEqual([
      "No session there has reached its first turn for 26 minutes.",
      "Until a start there succeeds, no session in acme can start or be woken, the ops manager included. The board still serves.",
    ]);
  });

  it("one slow start and one failed start among many first turns, their own job's among them, raise nothing", () => {
    fails("s1", 0, 2);
    startAsked("cell-a", "acme", "s2", min(0), "do");
    for (let m = 0; m <= 20; m++) {
      if (m % 5 === 1) turns(2, m, "do");
      tick(m);
    }
    expect(cellStartAlerts(min(20))).toEqual([]);
    expect(live.nudge).not.toHaveBeenCalled();
  });

  it("1. state 1: failures outnumbering the cell's first turns raise it, worded as failing most session starts", () => {
    turns(2, 1, "verify");
    fails("s1", 0, 2, "do");
    fails("s2", 0, 3, "verify");
    tick(3);
    expect(cellStartAlerts(min(3))).toEqual([]);
    fails("s3", 0, 4, "explore");
    tick(4);
    expect(words(4)).toEqual({
      title: "acme is failing most session starts",
      subject: "acme failing most session starts",
      snippet: "Three starts failed in the last 30 minutes.",
      body: [
        "Three starts failed there in the last 30 minutes: in each, the cell couldn't make the session's pod.",
        "Two sessions there reached their first turn in the last 15 minutes, but more starts there failed or are overdue than that.",
        "So any session in acme, the ops manager included, might not start or be woken. The board still serves.",
        KIT,
        LIFT,
      ],
    });
  });

  it("6. state 2: every start of one job failing raises it whatever other jobs start, naming every job outnumbered", () => {
    turns(10, 1, "verify");
    fails("s1", 0, 2, "do");
    tick(2);
    expect(cellStartAlerts(min(2))).toEqual([]);
    fails("s2", 0, 3, "do");
    tick(3);
    expect(words(3)).toEqual({
      title: "acme is failing most Do starts",
      subject: "acme failing most Do starts",
      snippet: "Two starts failed in the last 30 minutes.",
      body: [
        "Two starts failed there in the last 30 minutes: in each, the cell couldn't make the session's pod.",
        "Ten sessions there reached their first turn in the last 15 minutes, but most Do starts there failed or are overdue.",
        "Other sessions in acme still start, but Dos there might not. The board still serves.",
        KIT,
        LIFT,
      ],
    });
    fails("s3", 0, 4, "ops_manager");
    fails("s4", 0, 4, "ops_manager");
    tick(4);
    expect(words(4).title).toBe("acme is failing most ops manager and Do starts");
    expect(words(4).body[2]).toBe("Other sessions in acme still start, but ops manager sessions and Dos there might not. The board still serves.");
  });

  it("6. a job's two failures beside more first turns of its own raise nothing", () => {
    turns(3, 1, "do");
    fails("s1", 0, 2, "do");
    fails("s2", 0, 3, "do");
    tick(3);
    expect(cellStartAlerts(min(3))).toEqual([]);
  });

  it("7. state 3: a start whose pod fits no node raises it at 10 minutes beside many first turns, worded as no node", () => {
    startAsked("cell-a", "acme", "s1", min(0), "do");
    for (let m = 0; m <= 10; m++) {
      startPodWaits("cell-a", new Map([["s1", "nowhere"]]), min(m));
      turns(3, m, "do");
      tick(m);
    }
    expect(words(10)).toEqual({
      title: "acme can't start a session on any node",
      subject: "acme can't start a session on any node",
      snippet: "A start has waited 10 minutes for the runner.",
      body: [
        "One start there has waited 10 minutes for the runner to say hello, not counting time the pod waited for room.",
        "33 sessions there reached their first turn in the last 15 minutes, but one session's pod fits no node there, however much room comes free.",
        "Other sessions in acme still start, but that one won't until its pod or the nodes there change. The board still serves.",
        KIT,
        LIFT,
      ],
    });
    startAsked("cell-a", "acme", "s2", min(1), "do");
    startPodWaits("cell-a", new Map([["s1", "nowhere"], ["s2", "nowhere"]]), min(11));
    expect(words(11).title).toBe("acme can't start two sessions on any node");
    expect(words(11).body[1]).toBe("33 sessions there reached their first turn in the last 15 minutes, but the pods of two sessions fit no node there, however much room comes free.");
    expect(words(11).body[2]).toBe("Other sessions in acme still start, but those won't until their pods or the nodes there change. The board still serves.");
  });

  it("8. state 4: while it waits for the lift, it says the cell is starting sessions again, with no lift line", () => {
    fails("s1", 0, 0);
    fails("s2", 0, 1);
    tick(1);
    expect(words(1).title).toBe("acme isn't starting sessions");
    turns(1, 5, "do");
    expect(words(5).title).toBe("acme is failing most session starts");
    turns(2, 5, "do");
    tick(5);
    expect(words(5)).toEqual({
      title: "acme is starting sessions again",
      subject: "acme starting sessions again",
      snippet: "Two starts failed in the last 30 minutes.",
      body: [
        "Two starts failed there in the last 30 minutes: in each, the cell couldn't make the session's pod.",
        "Three sessions there reached their first turn in the last 15 minutes.",
        KIT,
      ],
    });
    // A failure that rolls out of the window leaves the turns as the snippet.
    resetStartWatchForTests(min(-120));
    startAsked("cell-a", "acme", "s3", min(0), "do");
    tick(10);
    startHelloed("s3", min(11));
    turns(1, 12);
    tick(12);
    expect(words(12).snippet).toBe("One session there reached a first turn in the last 15 minutes.");
  });

  it("keeps its first turns across a restart, so a new leader weighs them too", () => {
    turns(5, 1, "do");
    fails("s1", 0, 2);
    const value = keptStartWatch();
    resetStartWatchForTests(min(3));
    restoreStartWatch(value);
    fails("s2", 0, 3);
    tick(3);
    expect(cellStartAlerts(min(3))).toEqual([]);
  });
});
