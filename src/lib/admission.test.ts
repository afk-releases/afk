import { describe, expect, it } from "vitest";
import { admission, holdLine, type AdmissionFacts, type Hold } from "./admission";
import type { ListedTodo } from "./domain/todos";

const todo = { id: "t1", ref: "AFK-1", productId: "p1", incidentAt: null } as unknown as ListedTodo;

const clear: AdmissionFacts = {
  killSwitch: false,
  spendCeiling: async () => null,
  room: { cell: "M5", ceiling: 4, free: 2 },
  adoptionPending: false,
  accountStop: async () => null,
  holder: async () => null,
  cell: async () => ({ name: "M5", pause: null }),
};

const pausedAt = (strength: "todos" | "turn" | "now") => async () => ({
  name: "M5",
  pause: { strength, by: null, at: "2026-10-20T09:00:00.000Z", sinceJoin: false },
});

// Every hold at once, then each taken away in turn: the hold is always the
// first the sweep meets on that path.
const all: AdmissionFacts = {
  killSwitch: true,
  spendCeiling: async () => "afk",
  room: { cell: "M5", ceiling: 4, free: 0 },
  adoptionPending: true,
  accountStop: async () => "this account's weekly limit is reached",
  holder: async () => "needs an account its owner may use: Max is Ada's subscription",
  cell: pausedAt("now"),
  neverHoldsDo: async () => "a do session needs 4608 MiB, more than a node of Fixture's cell's pool holds (4096 MiB)",
  roomForDo: async () => false,
  pace: { hold: () => "the last 7 days spent $840, a week at $120 a day" },
  meter: async () => "Acme's subscription is 12 points ahead of its week; new starts wait",
  roomKept: async () => ROOM,
};

const ROOM = "the room left on Acme's accounts is kept for the sessions running there";

async function holds(path: "revive" | "start"): Promise<Hold["kind"][]> {
  const order: (keyof AdmissionFacts)[] =
    path === "revive"
      ? ["killSwitch", "spendCeiling", "room", "adoptionPending", "accountStop", "holder", "cell", "roomKept", "neverHoldsDo", "roomForDo"]
      : ["killSwitch", "spendCeiling", "room", "adoptionPending", "cell", "pace", "accountStop", "holder", "meter", "roomKept", "neverHoldsDo", "roomForDo"];
  const facts: AdmissionFacts = { ...all };
  const seen: Hold["kind"][] = [];
  for (const key of order) {
    seen.push((await admission(facts).hold(todo, path))!.kind);
    Object.assign(facts, { [key]: (clear as unknown as Record<string, unknown>)[key] });
  }
  expect(await admission(facts).hold(todo, path)).toBeNull();
  return seen;
}

describe("what holds a Do (AFK-1111)", () => {
  it("meets a revive's holds in the sweep's order", async () => {
    expect(await holds("revive")).toEqual([
      "kill-switch",
      "spend-ceiling",
      "slots",
      "adoption",
      "account",
      "holder",
      "paused",
      "room",
      "never",
      "cell",
    ]);
  });

  it("meets new work's holds in the sweep's order, pace among them", async () => {
    expect(await holds("start")).toEqual([
      "kill-switch",
      "spend-ceiling",
      "slots",
      "adoption",
      "paused",
      "pace",
      "account",
      "holder",
      "meter",
      "room",
      "never",
      "cell",
    ]);
  });

  it("revives through a cell paused after running todos finish, and starts nothing there", async () => {
    const facts = { ...clear, cell: pausedAt("todos") };
    expect(await admission(facts).hold(todo, "revive")).toBeNull();
    expect(await admission(facts).hold(todo, "start")).toMatchObject({ kind: "paused", strength: "todos" });
  });

  it("counts a slot taken by a revive as by a start", async () => {
    const a = admission({ ...clear, room: { cell: "M5", ceiling: 4, free: 1 } });
    expect(a.full()).toBeNull();
    a.take(todo, "revive");
    expect(a.full()).toEqual({ kind: "slots", cell: "M5", ceiling: 4 });
  });

  it("holds new work on the meter guard, never a revive or an incident (AFK-1946)", async () => {
    const line = "Dev Squad's subscriptions are 10.5 points ahead of their weeks; new starts wait";
    const facts = { ...clear, meter: async () => line };
    expect(await admission(facts).hold(todo, "start")).toEqual({ kind: "meter", line });
    expect(await admission(facts).hold(todo, "revive")).toBeNull();
    const incident = { ...todo, incidentAt: "2026-10-25T09:00:00.000Z" } as ListedTodo;
    expect(await admission(facts).hold(incident, "start")).toBeNull();
    expect(holdLine({ kind: "meter", line })).toBe(line);
  });

  it("lets tier-1 upkeep the gate passes past the meter guard, and counts its start (AFK-3084)", async () => {
    const line = "Dev Squad's subscriptions are 10.5 points ahead of their weeks; new starts wait";
    const passed: string[] = [];
    const tierOne = { past: (id: string) => id === todo.id && passed.length === 0, started: (id: string) => passed.push(id) };
    const a = admission({ ...clear, meter: async () => line, tierOne });
    expect(await a.hold(todo, "start")).toBeNull();
    a.take(todo, "start");
    expect(passed).toEqual([todo.id]);
    expect(await a.hold(todo, "start")).toEqual({ kind: "meter", line });
    // The pace and an account out of usage still hold it.
    expect(await admission({ ...clear, meter: async () => line, tierOne: { past: () => true, started: () => {} }, accountStop: async () => "out of usage" }).hold(todo, "start")).toEqual({ kind: "account", stop: "out of usage" });
  });

  it("counts no slots where room is a hosted cell's memory", async () => {
    const a = admission({ ...clear, room: null });
    for (let i = 0; i < 9; i++) a.take(todo, "start");
    expect(a.full()).toBeNull();
  });
});

describe("what a queued card says holds it", () => {
  it("names each hold, and nothing holding it as resuming", () => {
    expect(holdLine(null)).toBe("resuming now");
    expect(holdLine({ kind: "kill-switch" })).toBe("the kill switch is engaged");
    expect(holdLine({ kind: "spend-ceiling", product: "afk" })).toBe("afk's spend ceiling is holding new work");
    expect(holdLine({ kind: "slots", cell: "M5", ceiling: 3 })).toBe("all 3 of M5's Do slots are in use");
    expect(holdLine({ kind: "slots", cell: "Laurences-MBP", ceiling: 0 })).toBe("nothing can start on Laurences-MBP: its ceiling is 0");
    expect(holdLine({ kind: "account", stop: "this account's weekly limit is reached" })).toBe(
      "this account's weekly limit is reached",
    );
    expect(holdLine({ kind: "holder", why: "needs an account its owner may use: Max is Ada's" })).toBe(
      "needs an account its owner may use",
    );
    expect(holdLine({ kind: "paused", cell: "M5", strength: "turn" })).toBe("M5 is paused");
  });

  it("says so where a Do waits for room in its cell or for adoption to settle", () => {
    expect(holdLine({ kind: "cell", cell: "Dev Squad" })).toBe("Dev Squad has no room for another Do yet");
    // Where its cell counts its queue of Dos (AFK-2627), counted.
    expect(holdLine({ kind: "cell", cell: "Local cell", ahead: 2 })).toBe("waiting for room in Local cell, 2 ahead");
    expect(holdLine({ kind: "never", why: "a do session needs 4608 MiB, more than a node of Fixture's cell's pool holds (4096 MiB)" })).toBe(
      "a do session needs 4608 MiB, more than a node of Fixture's cell's pool holds (4096 MiB)",
    );
    expect(holdLine({ kind: "adoption" })).toBe("afk has just restarted and is still reconnecting to its running sessions");
  });
});

describe("a cell whose scheduler is the queue (AFK-2627)", () => {
  it("names how many Dos wait ahead where the cell counts them, and the plain hold where it doesn't", async () => {
    const todo = { id: "t", productId: "p", incidentAt: null } as unknown as ListedTodo;
    const facts = (dosAhead?: AdmissionFacts["dosAhead"]): AdmissionFacts => ({
      killSwitch: false,
      spendCeiling: async () => null,
      room: null,
          adoptionPending: false,
      accountStop: async () => null,
      holder: async () => null,
      cell: async () => ({ name: "Local cell", pause: null }),
      roomForDo: async () => false,
      neverHoldsDo: async () => null,
      ...(dosAhead ? { dosAhead } : {}),
    });
    expect(await admission(facts(async () => 2)).hold(todo, "revive")).toEqual({ kind: "cell", cell: "Local cell", ahead: 2 });
    expect(await admission(facts(async () => null)).hold(todo, "revive")).toEqual({ kind: "cell", cell: "Local cell" });
    expect(await admission(facts()).hold(todo, "start")).toEqual({ kind: "cell", cell: "Local cell" });
  });
});

describe("a new Do asks room as new work, and an incident's as an incident's (AFK-4037, AFK-7391)", () => {
  it("asks its cell's room and count as `new` for a new Do, `incident` for an incident's start or revive, and as `do` for a revive or a Verify", async () => {
    const asked: string[] = [];
    const facts: AdmissionFacts = {
      ...clear,
      room: null,
      cell: async () => ({ name: "Local cell", pause: null }),
      roomForDo: async (_p, job) => (asked.push(`room ${job}`), false),
      dosAhead: async (_p, job) => (asked.push(`ahead ${job}`), job === "new" ? 3 : 1),
      neverHoldsDo: async () => null,
    };
    const incident = { ...todo, incidentAt: "2026-11-08T09:00:00.000Z" } as unknown as ListedTodo;
    expect(await admission(facts).hold(todo, "start")).toEqual({ kind: "cell", cell: "Local cell", ahead: 3 });
    expect(await admission(facts).hold(incident, "start")).toEqual({ kind: "cell", cell: "Local cell", ahead: 1 });
    expect(await admission(facts).hold(todo, "revive")).toEqual({ kind: "cell", cell: "Local cell", ahead: 1 });
    expect(await admission(facts).hold(todo, "revive", "verify")).toEqual({ kind: "cell", cell: "Local cell", ahead: 1 });
    expect(await admission(facts).hold(incident, "revive")).toEqual({ kind: "cell", cell: "Local cell", ahead: 1 });
    expect(asked).toEqual(["room new", "ahead new", "room incident", "ahead incident", "room do", "ahead do", "room verify", "ahead verify", "room incident", "ahead incident"]);
    expect(holdLine({ kind: "cell", cell: "Local cell", ahead: 3 })).toBe("waiting for room in Local cell, 3 ahead");
  });
});

describe("room kept on a pool's accounts (AFK-12491)", () => {
  const kept = { ...clear, roomKept: async () => ROOM };

  it("holds a Do's start and revive after the meter guard and before the cell's room, in R's words", async () => {
    expect(await admission(kept).hold(todo, "start")).toEqual({ kind: "room", line: ROOM });
    expect(await admission(kept).hold(todo, "revive")).toEqual({ kind: "room", line: ROOM });
    expect(await admission(kept).hold(todo, "revive", "verdict")).toEqual({ kind: "room", line: ROOM });
    expect(holdLine({ kind: "room", line: ROOM })).toBe(ROOM);
  });

  it("never holds a Verify, an incident's Do, or the tier-1 todo the meter guard lets past", async () => {
    expect(await admission(kept).hold(todo, "revive", "verify")).toBeNull();
    const incident = { ...todo, incidentAt: "2026-12-01T09:00:00.000Z" } as ListedTodo;
    expect(await admission(kept).hold(incident, "start")).toBeNull();
    expect(await admission(kept).hold(incident, "revive")).toBeNull();
    const past = admission({ ...kept, meter: async () => "Acme's subscription is 12 points ahead of its week; new starts wait", tierOne: { past: () => true, started: () => {} } });
    expect(await past.hold(todo, "start")).toBeNull();
  });

  it("asks nothing where no account is short of room", async () => {
    expect(await admission({ ...clear, roomKept: async () => null }).hold(todo, "start")).toBeNull();
    expect(await admission(clear).hold(todo, "start")).toBeNull();
  });
});
