import { describe, expect, it } from "vitest";
import type { PermissionResult } from "@anthropic-ai/claude-agent-sdk";
import { CardSlot, DENY_DEFAULT, DENY_REASON_PREFIX, PLAIN_CARD, type CardRow, type CardSlotHost } from "./card-slot";

/** A fake session: every write, status change and timer is recorded, and the clock is a number. */
function fake(rows: Record<string, CardRow> = {}, over: Partial<CardSlotHost> = {}) {
  const log: string[] = [];
  const events: { type: string; payload: Record<string, unknown> }[] = [];
  const timers: { at: number; fn: () => void }[] = [];
  const state = { now: 1_000, watched: false, failWrites: 0, open: null as string | null, presence: 3 };
  const host: CardSlotHost = {
    emit: async (type, payload) => {
      log.push(`emit ${type}`);
      if (state.failWrites > 0) {
        state.failWrites--;
        throw new Error("store down");
      }
      events.push({ type, payload });
    },
    awaiting: async () => void log.push("awaiting"),
    released: async () => void log.push("released"),
    opened: (card) => void log.push(`opened ${card.requestId}`),
    rowOf: (tool) => rows[tool] ?? PLAIN_CARD,
    watched: () => state.watched,
    stepAway: () => {
      const was = state.presence;
      state.presence = 0;
      return () => void (state.presence = was);
    },
    steppedAway: () => void log.push("presence saved"),
    openInLog: async () => state.open,
    parkMs: () => 60_000,
    now: () => state.now,
    setTimer: (fn, ms) => void timers.push({ at: state.now + ms, fn }),
    error: (what, e) => void log.push(`error ${what}: ${String(e)}`),
    ...over,
  };
  const advance = async (ms: number) => {
    state.now += ms;
    for (const t of timers.splice(0)) {
      if (t.at <= state.now) t.fn();
      else timers.push(t);
    }
    await new Promise((r) => setTimeout(r, 0));
  };
  return { slot: new CardSlot(host), log, events, state, advance };
}

/** A promise's state without awaiting it. */
function track<T>(p: Promise<T>) {
  const t: { value?: T; settled: boolean } = { settled: false };
  void p.then((v) => {
    t.value = v;
    t.settled = true;
  });
  return t;
}

const flush = () => new Promise((r) => setTimeout(r, 0));

const STORED: CardRow = {
  inProcess: true,
  clock: true,
  store: async () => ({ behavior: "allow", updatedInput: { storedAway: "stored as Q-1" } }),
};

describe("CardSlot", () => {
  it("opens a card: takes the slot at once, then waits, tells, and writes the request", async () => {
    const { slot, log, events } = fake();
    const decided = slot.open("Bash", { command: "ls" }, { requestId: "r1", reason: "why" });
    expect(slot.pending).toMatchObject({ requestId: "r1", toolName: "Bash", input: { command: "ls" } });
    await flush();
    expect(log).toEqual(["awaiting", "opened r1", "emit permission_request"]);
    expect(events[0]).toEqual({ type: "permission_request", payload: { requestId: "r1", toolName: "Bash", input: { command: "ls" }, reason: "why" } });
    expect(track(decided).settled).toBe(false);
  });

  // `permission_resolved`'s payloads are read by the fold, `waitsOf` and
  // `openPermissionRequest`, so each end is pinned to the byte.
  const ends: { name: string; tool: string; end: Parameters<CardSlot["end"]>[1]; payload: unknown; result: PermissionResult }[] = [
    {
      name: "an allow",
      tool: "Bash",
      end: { kind: "answered", allow: true, person: "person:ada", byPerson: { id: "ada", name: "Ada" } },
      payload: { requestId: "r1", allow: true, person: "person:ada", byPerson: { id: "ada", name: "Ada" } },
      result: { behavior: "allow", updatedInput: { command: "ls" } },
    },
    {
      name: "an allow carrying its answer",
      tool: "Bash",
      end: { kind: "answered", allow: true, updatedInput: { ran: true } },
      payload: { requestId: "r1", allow: true },
      result: { behavior: "allow", updatedInput: { ran: true } },
    },
    {
      name: "a bare no, which stops the turn",
      tool: "Bash",
      end: { kind: "answered", allow: false },
      payload: { requestId: "r1", allow: false },
      result: { behavior: "deny", message: DENY_DEFAULT, interrupt: true },
    },
    {
      name: "a no with a reason, which lets the turn go on",
      tool: "Bash",
      end: { kind: "answered", allow: false, message: "not on this box" },
      payload: { requestId: "r1", allow: false, message: "not on this box" },
      result: { behavior: "deny", message: DENY_REASON_PREFIX + "not on this box", interrupt: false },
    },
    {
      name: "a decline",
      tool: "q",
      end: { kind: "declined" },
      payload: { requestId: "r1", allow: false },
      result: { behavior: "deny", message: DENY_DEFAULT, interrupt: false },
    },
    {
      name: "a drop",
      tool: "Bash",
      end: { kind: "dropped" },
      payload: { requestId: "r1", gone: true },
      result: { behavior: "deny", message: DENY_DEFAULT, interrupt: false },
    },
  ];
  for (const c of ends) {
    it(`ends on ${c.name}`, async () => {
      const { slot, events, log } = fake({ q: STORED });
      const decided = track(slot.open(c.tool, { command: "ls" }, { requestId: "r1" }));
      await flush();
      expect(await slot.end("r1", c.end)).toBe(true);
      await flush();
      expect(JSON.stringify(events.at(-1))).toBe(JSON.stringify({ type: "permission_resolved", payload: c.payload }));
      expect(decided.value).toEqual(c.result);
      expect(slot.pending).toBeNull();
      expect(log.at(-1)).toBe("released");
      // Ended once: a second end reaches nothing.
      expect(await slot.end("r1", c.end)).toBe(false);
    });
  }

  /* AFK-2050: a signed document's acceptance records the person whose yes let the write through. */
  it("says who answered, and nobody where no person did", async () => {
    const { slot } = fake();
    const answered = slot.decide("Bash", { command: "ls" }, { requestId: "r1" });
    await flush();
    await slot.end("r1", { kind: "answered", allow: true, person: "person:ada", byPerson: { id: "ada", name: "Ada" } });
    expect(await answered).toEqual({ result: { behavior: "allow", updatedInput: { command: "ls" } }, by: { id: "ada", name: "Ada" } });

    const unnamed = slot.decide("Bash", { command: "ls" }, { requestId: "r2" });
    await flush();
    await slot.end("r2", { kind: "answered", allow: true });
    expect((await unnamed).by).toBeNull();

    const dropped = slot.decide("Bash", { command: "ls" }, { requestId: "r3" });
    await flush();
    await slot.end("r3", { kind: "dropped" });
    expect((await dropped).by).toBeNull();
  });

  it("refuses an end for another card", async () => {
    const { slot } = fake();
    void slot.open("Bash", {}, { requestId: "r1" });
    expect(await slot.end("r2", { kind: "answered", allow: true })).toBe(false);
    expect(slot.pending?.requestId).toBe("r1");
  });

  it("declines only a card parked in this process", async () => {
    const { slot, events } = fake({ q: STORED });
    void slot.open("Bash", {}, { requestId: "r1" });
    await flush();
    expect(await slot.end("r1", { kind: "declined" })).toBe(false);
    expect(slot.pending?.requestId).toBe("r1");
    expect(events.filter((e) => e.type === "permission_resolved")).toEqual([]);
  });

  it("holds a card while its answer is written: a second press and a decline leave it be", async () => {
    const { slot, events } = fake({ q: STORED });
    void slot.open("q", {}, { requestId: "r1" });
    await flush();
    const first = slot.end("r1", { kind: "answered", allow: true });
    expect(slot.answerable("r1")).toBe(false);
    expect(await slot.end("r1", { kind: "answered", allow: false })).toBe(false);
    expect(await slot.end("r1", { kind: "declined" })).toBe(false);
    expect(await first).toBe(true);
    expect(events.filter((e) => e.type === "permission_resolved")).toHaveLength(1);
  });

  it("leaves a card whose answer could not be written on the slot, for the next press (AFK-817)", async () => {
    const { slot, state } = fake();
    const decided = track(slot.open("Bash", {}, { requestId: "r1" }));
    await flush();
    state.failWrites = 1;
    await expect(slot.end("r1", { kind: "answered", allow: true })).rejects.toThrow("store down");
    expect(slot.answerable("r1")).toBe(true);
    expect(decided.settled).toBe(false);
    expect(await slot.end("r1", { kind: "answered", allow: true })).toBe(true);
    await flush();
    expect(decided.value?.behavior).toBe("allow");
  });

  it("lets a declined call go even where the store is down, its write asked first", async () => {
    const { slot, state, log } = fake({ q: STORED });
    const decided = track(slot.open("q", {}, { requestId: "r1" }));
    await flush();
    state.failWrites = 1;
    await expect(slot.end("r1", { kind: "declined" })).rejects.toThrow("store down");
    await flush();
    expect(decided.value).toEqual({ behavior: "deny", message: DENY_DEFAULT, interrupt: false });
    expect(slot.pending).toBeNull();
    expect(log).toContain("emit permission_resolved");
  });

  it("drops the card when the CLI stops waiting on it", async () => {
    const { slot, events } = fake();
    const abort = new AbortController();
    const decided = track(slot.open("Bash", {}, { requestId: "r1", signal: abort.signal }));
    await flush();
    abort.abort();
    await flush();
    expect(events.at(-1)).toEqual({ type: "permission_resolved", payload: { requestId: "r1", gone: true } });
    expect(decided.value?.behavior).toBe("deny");
  });

  describe("retire", () => {
    for (const how of ["gone", "replaced"] as const) {
      it(`closes the card the log holds open as ${how}, and lets go of the call`, async () => {
        const { slot, events, state } = fake();
        const decided = track(slot.open("Bash", {}, { requestId: "r1" }));
        await flush();
        state.open = "r0";
        await slot.retire(how);
        await flush();
        expect(events.at(-1)).toEqual({ type: "permission_resolved", payload: { requestId: "r0", [how]: true } });
        expect(decided.value).toEqual({ behavior: "deny", message: DENY_DEFAULT, interrupt: false });
        expect(slot.pending).toBeNull();
      });
    }

    it("writes nothing where the log holds nothing open", async () => {
      const { slot, events } = fake();
      await slot.retire("gone");
      expect(events).toEqual([]);
    });

    it("leaves a call whose answer is being written to that answer", async () => {
      const { slot, state } = fake();
      const decided = track(slot.open("Bash", {}, { requestId: "r1" }));
      await flush();
      const answer = slot.end("r1", { kind: "answered", allow: true });
      await slot.retire("gone");
      expect(state.open).toBeNull();
      await answer;
      await flush();
      expect(decided.value?.behavior).toBe("allow");
    });
  });

  describe("the card clock (AFK-893)", () => {
    it("stores a card with a stored form once it has sat its bound unwatched", async () => {
      const { slot, events, log, advance } = fake({ q: STORED });
      const decided = track(slot.open("q", {}, { requestId: "r1" }));
      await flush();
      await advance(59_000);
      expect(slot.pending).not.toBeNull();
      await advance(2_000);
      await flush();
      expect(events.at(-1)).toEqual({ type: "permission_resolved", payload: { requestId: "r1", gone: true, steppedAway: true } });
      expect(decided.value).toEqual({ behavior: "allow", updatedInput: { storedAway: "stored as Q-1" } });
      expect(log).toContain("presence saved");
      expect(slot.pending).toBeNull();
    });

    it("never stores a watched card, and the last viewer leaving stores it", async () => {
      const { slot, state, advance } = fake({ q: STORED });
      void slot.open("q", {}, { requestId: "r1" });
      await flush();
      state.watched = true;
      await advance(61_000);
      expect(slot.pending).not.toBeNull();
      state.watched = false;
      slot.viewerLeft();
      await flush();
      expect(slot.pending).toBeNull();
    });

    it("runs no clock for a card with no stored form", async () => {
      const { slot, advance } = fake({ policy: { inProcess: true, clock: false } });
      void slot.open("policy", {}, { requestId: "r1" });
      await advance(120_000);
      expect(await slot.storeAway()).toBe(false);
      expect(slot.pending).not.toBeNull();
    });

    it("refuses a store that is not yet due", async () => {
      const { slot, state } = fake({ q: STORED });
      void slot.open("q", {}, { requestId: "r1" });
      await flush();
      expect(await slot.storeAway(state.now + 59_999)).toBe(false);
      expect(await slot.storeAway(state.now + 60_000)).toBe(true);
    });

    it("puts presence back and leaves the card where nothing was stored", async () => {
      const { slot, state, events } = fake({ q: { inProcess: true, clock: true, store: async () => null } });
      void slot.open("q", {}, { requestId: "r1" });
      await flush();
      expect(await slot.storeAway(state.now + 60_000)).toBe(false);
      expect(state.presence).toBe(3);
      expect(slot.answerable("r1")).toBe(true);
      expect(events.filter((e) => e.type === "permission_resolved")).toEqual([]);
    });

    it("holds a card being stored against a press", async () => {
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      const { slot, state } = fake({
        q: {
          inProcess: true,
          clock: true,
          store: async () => {
            await gate;
            return { behavior: "allow", updatedInput: { storedAway: "x" } };
          },
        },
      });
      void slot.open("q", {}, { requestId: "r1" });
      await flush();
      const storing = slot.storeAway(state.now + 60_000);
      expect(await slot.end("r1", { kind: "answered", allow: true })).toBe(false);
      release();
      expect(await storing).toBe(true);
    });
  });
});
