import { BY_PLATFORM } from "./domain/todos";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { log } from "./log";

/**
 * Releases' kept readings (AFK-1672): served at once inside their time to
 * live, read again behind the page once expired or dropped, served stale and
 * marked while that runs, dropped only where what they stand on changed, and
 * read afresh, waited for, on a press.
 */
const nudged = vi.hoisted(() => vi.fn());
vi.mock("./live", async (original) => ({ ...(await original<typeof import("./live")>()), nudge: nudged }));

const db = { ...(await import("./store/bound/docs")), ...(await import("./store/bound/products")), ...(await import("./store/bound/todo-writes")) };
const { keep, keptKeys, keptReads, keptSettled, keptSpecOf, keptUnread, KEPT_FAILED_MS, KEPT_IDLE_MS, refreshKept, forgetKept, standing } = await import("./releases-kept");
const { withRequestNote } = await import("./request-note");

beforeEach(() => {
  forgetKept();
  nudged.mockClear();
});
afterEach(() => vi.useRealTimers());

/** A read that answers when told to, counting its calls. */
function gated<T>(values: T[]) {
  let calls = 0;
  const waiting: (() => void)[] = [];
  return {
    get calls() {
      return calls;
    },
    read: () => {
      const v = values[Math.min(calls, values.length - 1)];
      calls++;
      return new Promise<T>((resolve) => waiting.push(() => resolve(v)));
    },
    release: () => waiting.splice(0).forEach((f) => f()),
  };
}

describe("a kept reading", () => {
  it("is served at once inside its time to live, and read again behind the page once it runs out", async () => {
    let n = 0;
    const read = async () => ++n;
    expect((await keep({ key: "k", ttlMs: 60_000, read }))!.value).toBe(1);
    expect(await keep({ key: "k", ttlMs: 60_000, read })).toMatchObject({ value: 1, refreshing: false });
    expect(n).toBe(1);
    // Past its time to live, a read that answers inside the wait is served fresh.
    expect(await keep({ key: "k", ttlMs: 0, read })).toMatchObject({ value: 2, refreshing: false });
  });

  it("lets go of the look's context once no look has asked for a reading in KEPT_IDLE_MS, and keeps one asked for (AFK-15042, AFK-15192)", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-24T10:00:00Z"));
    const read = async () => "a version's judgement";
    const old = { key: "idle:old", ttlMs: 60_000, ttlOf: () => 60_000, still: async () => "", tags: ["step:p:hub:v1"], read };
    const asked = { key: "idle:asked", ttlMs: 60_000, read };
    const nest = { key: "idle:nest", ttlMs: 60_000, nests: true, read: async () => (await keep(old))!.value };
    await keep(nest);
    await keep(asked);
    vi.setSystemTime(new Date(Date.parse("2026-12-24T10:00:00Z") + KEPT_IDLE_MS / 2));
    await keep(asked);
    vi.setSystemTime(new Date(Date.parse("2026-12-24T10:00:00Z") + KEPT_IDLE_MS));
    await keep({ key: "idle:new", ttlMs: 60_000, read });
    // The idle are kept, holding no closure of the look that made them, only the tags a press reaches them by, a nest's held ones with its own.
    const stub = (key: string) => ({ key, ttlMs: 0, tags: ["step:p:hub:v1"], read: expect.any(Function) });
    expect({
      keys: keptKeys("idle:"),
      old: keptSpecOf("idle:old"),
      nest: keptSpecOf("idle:nest"),
      oldReadsAsLooked: keptSpecOf("idle:old")!.read === read,
      askedKeepsItsSpec: keptSpecOf("idle:asked") === asked,
      oldStanding: standing("idle:old"),
    }).toEqual({ keys: ["idle:nest", "idle:old", "idle:asked", "idle:new"], old: stub("idle:old"), nest: stub("idle:nest"), oldReadsAsLooked: false, askedKeepsItsSpec: true, oldStanding: null });
    // A look that comes back puts its own back, and it goes idle again once no look asks for another hour.
    await keep(old);
    expect(keptSpecOf("idle:old")).toBe(old);
    vi.setSystemTime(new Date(Date.parse("2026-12-24T10:00:00Z") + 2 * KEPT_IDLE_MS));
    await keep({ key: "idle:newer", ttlMs: 60_000, read });
    expect(keptSpecOf("idle:old")).not.toBe(old);
  });

  it("lets a press reach an idle reading and the nest made of it, so the next look serves nothing from before it (AFK-15192)", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-24T10:00:00Z"));
    let n = 0;
    const inner = { key: "judgement:p:hub:v1", ttlMs: 60_000, tags: ["step:p:hub:v1"], read: async () => ++n };
    const nest = { key: "releases:p", ttlMs: 60_000, nests: true, read: async () => (await keep(inner))!.value * 10 };
    expect((await keep(nest))!.value).toBe(10);
    vi.setSystemTime(new Date(Date.parse("2026-12-24T10:00:00Z") + KEPT_IDLE_MS));
    await keep({ key: "other", ttlMs: 60_000, read: async () => 0 });
    await refreshKept("step:p:hub:v1");
    expect(keptKeys("judgement:")).toEqual([]);
    expect(keptKeys("releases:")).toEqual([]);
    expect(await keep(nest)).toMatchObject({ value: 20, refreshing: false });
  });

  it("lets a press read again a nest still standing over an idle reading it holds (AFK-15192)", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-24T10:00:00Z"));
    let n = 0;
    const inner = { key: "judgement:p:hub:v1", ttlMs: 3 * KEPT_IDLE_MS, tags: ["step:p:hub:v1"], read: async () => ++n };
    const nest = { key: "releases:p", ttlMs: 3 * KEPT_IDLE_MS, nests: true, read: async () => (await keep(inner))!.value * 10 };
    await keep(nest);
    // The nest stands, so its look asks nothing of the reading it holds, which goes idle at the next look.
    vi.setSystemTime(new Date(Date.parse("2026-12-24T10:00:00Z") + KEPT_IDLE_MS / 2));
    expect(await keep(nest)).toMatchObject({ value: 10, refreshing: false });
    vi.setSystemTime(new Date(Date.parse("2026-12-24T10:00:00Z") + KEPT_IDLE_MS));
    await keep({ key: "other", ttlMs: 60_000, read: async () => 0 });
    expect(keptSpecOf(inner.key)).not.toBe(inner);
    expect(keptSpecOf(nest.key)).toBe(nest);
    await refreshKept("step:p:hub:v1");
    expect(keptReads(nest.key)).toBe(2);
    expect(await keep(nest)).toMatchObject({ value: 20, refreshing: false });
  });

  it("leaves a reading with a read on its way to a later look, holding its look's spec (AFK-15192)", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-24T10:00:00Z"));
    const g = gated(["first", "second"]);
    const spec = { key: "flying", ttlMs: 0, read: g.read };
    const first = keep(spec);
    g.release();
    await first;
    // Expired at once, so this look starts a read that stays on its way.
    expect(await keep(spec, 0)).toMatchObject({ value: "first", refreshing: true });
    vi.setSystemTime(new Date(Date.parse("2026-12-24T10:00:00Z") + KEPT_IDLE_MS));
    await keep({ key: "other", ttlMs: 60_000, read: async () => 0 });
    expect(keptSpecOf("flying")).toBe(spec);
    g.release();
    await keptSettled();
    await keep({ key: "other2", ttlMs: 60_000, read: async () => 0 });
    expect(keptSpecOf("flying")).not.toBe(spec);
  });

  it("stands as long as its own reading says, where it says (AFK-2109)", async () => {
    let n = 0;
    const read = async () => ++n;
    // The first reading lives no time at all, the second a minute.
    const spec = { key: "own", ttlMs: 60_000, ttlOf: (v: number) => (v === 1 ? 0 : 60_000), read };
    expect((await keep(spec))!.value).toBe(1);
    expect((await keep(spec))!.value).toBe(2);
    expect((await keep(spec))!.value).toBe(2);
    expect(n).toBe(2);
  });

  it("paints without the first reading, then nudges once it is in", async () => {
    const g = gated(["first"]);
    expect(await keep({ key: "cold", ttlMs: 60_000, read: g.read }, 10)).toBeNull();
    expect(nudged).not.toHaveBeenCalled();
    g.release();
    await vi.waitFor(() => expect(nudged).toHaveBeenCalledTimes(1));
    expect(await keep({ key: "cold", ttlMs: 60_000, read: g.read }, 10)).toMatchObject({ value: "first", refreshing: false });
    expect(g.calls).toBe(1);
  });

  it("is served stale and marked, with when it was read, while its next reading is slow", async () => {
    const g = gated(["old", "new"]);
    const first = keep({ key: "slow", ttlMs: 0, read: g.read }, 1000);
    g.release();
    const old = (await first)!;
    const stale = (await keep({ key: "slow", ttlMs: 0, read: g.read }, 10))!;
    expect(stale).toMatchObject({ value: "old", refreshing: true, at: old.at });
    // Looks while it reads share the one read.
    await keep({ key: "slow", ttlMs: 0, read: g.read }, 10);
    expect(g.calls).toBe(2);
    g.release();
    await vi.waitFor(() => expect(nudged).toHaveBeenCalled());
    expect((await keep({ key: "slow", ttlMs: 60_000, read: g.read }, 10))!.value).toBe("new");
  });

  it("stands while what it read of the store reads the same, and is dropped once it doesn't", async () => {
    const product = await db.createProduct(`kept ${Math.random().toString(36).slice(2)}`);
    const watched = await db.createTodo(product.id, "What the reading stands on", { creator: "human" });
    const other = await db.createTodo(product.id, "Something else", { creator: "human" });
    let n = 0;
    const spec = {
      key: `store:${product.id}`,
      ttlMs: 60_000,
      read: async () => ++n,
      still: async () => (await db.getTodo(watched.id))!.title,
    };
    await keep(spec);
    // A write to the same table that leaves its answer alone: asked again, kept.
    await db.updateTodo(BY_PLATFORM, other.id, { title: "Something else, renamed" });
    expect(await keep(spec)).toMatchObject({ value: 1, refreshing: false });
    expect(n).toBe(1);
    // A write it stands on drops it.
    await db.updateTodo(BY_PLATFORM, watched.id, { title: "What the reading stands on, changed" });
    expect(await keep(spec)).toMatchObject({ value: 2, refreshing: false });
  });

  it("is read afresh by a press, which waits for it", async () => {
    let n = 0;
    const spec = { key: "pressed", ttlMs: 60_000, tags: ["target:p:stg"], read: async () => ++n };
    const untouched = { key: "elsewhere", ttlMs: 60_000, tags: ["target:p:prd"], read: async () => "same" };
    await keep(spec);
    await keep(untouched);
    await refreshKept("target:p:stg");
    expect(n).toBe(2);
    expect(await keep(spec)).toMatchObject({ value: 2, refreshing: false });
  });
});

describe("a read again that fails with a good reading kept (AFK-8952)", () => {
  /** A reading read once at noon, whose reads after it fail until told otherwise, counting its calls. */
  async function keptThenFailing(ttlMs = 60_000) {
    vi.spyOn(log, "warn").mockImplementation(() => {});
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-21T12:00:00Z"));
    let calls = 0;
    let fails = false;
    let gate: Promise<void> | null = null;
    const spec = {
      key: "kept-fails",
      ttlMs,
      tags: ["releases:p"],
      read: async () => {
        calls++;
        if (gate) await gate;
        if (fails) throw new Error("the statement timed out");
        return calls;
      },
    };
    expect((await keep(spec))!.value).toBe(1);
    fails = true;
    return {
      spec,
      get calls() {
        return calls;
      },
      heal: () => (fails = false),
      /** Hold each read until the answer is let go. */
      hold: () => {
        let go!: () => void;
        gate = new Promise((r) => (go = r));
        return () => {
          gate = null;
          go();
        };
      },
    };
  }
  const noon = "2026-11-21T12:00:00.000Z";

  it("serves it with when it was read, refreshing, to the look whose own wait saw the read throw", async () => {
    const r = await keptThenFailing();
    vi.setSystemTime(new Date("2026-11-21T12:01:30Z"));
    expect(await keep(r.spec)).toMatchObject({ value: 1, at: noon, refreshing: true });
    expect(r.calls).toBe(2);
    // Something good still answers, so no failure is said.
    expect(keptUnread("kept-fails")).toBeNull();
  });

  it("serves it so to a look while the read is on its way, and to every look inside the minute after, starting no read", async () => {
    const r = await keptThenFailing();
    vi.setSystemTime(new Date("2026-11-21T12:01:30Z"));
    const go = r.hold();
    expect(await keep(r.spec, 0)).toMatchObject({ value: 1, at: noon, refreshing: true });
    expect(await keep(r.spec, 0)).toMatchObject({ value: 1, at: noon, refreshing: true });
    go();
    await keptSettled();
    vi.setSystemTime(new Date("2026-11-21T12:01:59Z"));
    expect(await keep(r.spec)).toMatchObject({ value: 1, at: noon, refreshing: true });
    expect(r.calls).toBe(2);
    // The first look after the minute reads again, and its answer stands fresh.
    r.heal();
    vi.setSystemTime(new Date("2026-11-21T12:02:30Z"));
    expect(await keep(r.spec)).toMatchObject({ value: 3, at: "2026-11-21T12:02:30.000Z", refreshing: false });
    expect(r.calls).toBe(3);
  });

  it("is read again at a press, inside the minute", async () => {
    const r = await keptThenFailing();
    vi.setSystemTime(new Date("2026-11-21T12:01:30Z"));
    await keep(r.spec);
    r.heal();
    await refreshKept("releases:p");
    expect(r.calls).toBe(3);
    expect(await keep(r.spec)).toMatchObject({ value: 3, refreshing: false });
  });

  it("answers for as long again as it stands, counted from when it was read, then fails through", async () => {
    const r = await keptThenFailing();
    vi.setSystemTime(new Date("2026-11-21T12:01:30Z"));
    expect(await keep(r.spec)).toMatchObject({ value: 1, at: noon, refreshing: true });
    // Twice its minute from noon, inside the failed minute: null at once, saying when afk reads it again.
    vi.setSystemTime(new Date("2026-11-21T12:02:00Z"));
    expect(await keep(r.spec)).toBeNull();
    expect(r.calls).toBe(2);
    expect(keptUnread("kept-fails")).toBe("2026-11-21T12:02:30.000Z");
    // The read after it fails too, so it fails through at once again.
    vi.setSystemTime(new Date("2026-11-21T12:02:30Z"));
    expect(await keep(r.spec)).toBeNull();
    expect(r.calls).toBe(3);
    expect(keptUnread("kept-fails")).toBe("2026-11-21T12:03:30.000Z");
  });
});

describe("a first reading that fails (AFK-8806)", () => {
  /** A read that fails until told otherwise, counting its calls. */
  function failing() {
    let calls = 0;
    let fails = true;
    return {
      get calls() {
        return calls;
      },
      heal: () => (fails = false),
      spec: {
        key: "first",
        ttlMs: 60_000,
        tags: ["releases:p"],
        read: async () => {
          calls++;
          if (fails) throw new Error("the statement timed out");
          return "read";
        },
      },
    };
  }

  it("stands as a failure for KEPT_FAILED_MS, starting no read, and the first look after it reads again", async () => {
    vi.spyOn(log, "warn").mockImplementation(() => {});
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-21T12:00:00Z"));
    const r = failing();
    expect(keptUnread("first")).toBeNull();
    expect(await keep(r.spec)).toBeNull();
    expect(r.calls).toBe(1);
    expect(keptUnread("first")).toBe(new Date(Date.parse("2026-11-21T12:00:00Z") + KEPT_FAILED_MS).toISOString());
    // A look inside the minute answers the failure at once, and reads nothing.
    vi.setSystemTime(new Date("2026-11-21T12:00:59Z"));
    expect(await keep(r.spec)).toBeNull();
    expect(r.calls).toBe(1);
    expect(keptUnread("first")).not.toBeNull();
    // The first look after it reads again, and its answer clears the failure.
    r.heal();
    vi.setSystemTime(new Date("2026-11-21T12:01:00Z"));
    expect((await keep(r.spec))!.value).toBe("read");
    expect(r.calls).toBe(2);
    expect(keptUnread("first")).toBeNull();
  });

  it("is read again at a press, inside the minute", async () => {
    vi.spyOn(log, "warn").mockImplementation(() => {});
    const r = failing();
    expect(await keep(r.spec)).toBeNull();
    r.heal();
    await refreshKept("releases:p");
    expect(r.calls).toBe(2);
    expect(keptUnread("first")).toBeNull();
    expect((await keep(r.spec))!.value).toBe("read");
  });

  it("is no failure while a reading is still under way", async () => {
    const g = gated(["slow"]);
    expect(await keep({ key: "slow", ttlMs: 60_000, read: g.read }, 0)).toBeNull();
    expect(keptUnread("slow")).toBeNull();
    g.release();
    await keptSettled();
  });

  it("fails again for another minute where the read after it fails too", async () => {
    vi.spyOn(log, "warn").mockImplementation(() => {});
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-21T12:00:00Z"));
    const r = failing();
    await keep(r.spec);
    vi.setSystemTime(new Date("2026-11-21T12:01:05Z"));
    expect(await keep(r.spec)).toBeNull();
    expect(r.calls).toBe(2);
    expect(keptUnread("first")).toBe(new Date(Date.parse("2026-11-21T12:01:05Z") + KEPT_FAILED_MS).toISOString());
  });
});

describe("a reading made of others (AFK-2270)", () => {
  /** An inner reading the outer one is made of, by key, counting its reads. */
  function made(ttlMs = 60_000) {
    let inner = 0;
    let outer = 0;
    const innerSpec = (ttl = ttlMs) => ({ key: "inner", ttlMs: ttl, tags: ["target:p:prd"], read: async () => ++inner });
    const outerSpec = (over: { beside?: string; innerTtl?: number } = {}) => ({
      key: "outer",
      ttlMs: 60_000,
      nests: true,
      beside: over.beside,
      read: async () => `outer ${++outer} of inner ${(await keep(innerSpec(over.innerTtl)))?.value}`,
    });
    return { innerSpec, outerSpec, counts: () => ({ inner, outer }) };
  }

  it("stands while what the look holds outside the store says the same, and is dropped once it doesn't", async () => {
    const m = made();
    expect((await keep(m.outerSpec({ beside: "main at a" })))!.value).toBe("outer 1 of inner 1");
    expect((await keep(m.outerSpec({ beside: "main at a" })))!.value).toBe("outer 1 of inner 1");
    expect((await keep(m.outerSpec({ beside: "main at b" })))!.value).toBe("outer 2 of inner 1");
    expect(keptReads("outer")).toBe(2);
  });

  it("lives no longer than a reading it holds", async () => {
    const m = made();
    await keep(m.outerSpec({ innerTtl: 0 }));
    // Its inner reading has run out, so it reads again, and the inner one with it.
    expect((await keep(m.outerSpec({ innerTtl: 0 })))!.value).toBe("outer 2 of inner 2");
  });

  it("is refreshing while a reading it holds is, and read again once that one lands", async () => {
    const g = gated(["first", "second"]);
    const inner = { key: "slow-inner", ttlMs: 60_000, read: g.read };
    let outer = 0;
    const spec = { key: "slow-outer", ttlMs: 60_000, nests: true, read: async () => `outer ${++outer}: ${(await keep(inner, 10))?.value ?? "none yet"}` };
    expect(await keep(spec, 1000)).toMatchObject({ value: "outer 1: none yet", refreshing: true });
    // While the inner reading is still on its way, it is served as it is.
    expect(await keep(spec, 1000)).toMatchObject({ value: "outer 1: none yet", refreshing: true });
    expect(outer).toBe(1);
    g.release();
    await vi.waitFor(() => expect(nudged).toHaveBeenCalled());
    expect(await keep(spec, 1000)).toMatchObject({ value: "outer 2: first", refreshing: false });
    expect(await keep(spec, 1000)).toMatchObject({ value: "outer 2: first", refreshing: false });
    expect(outer).toBe(2);
  });

  it("is read afresh after the readings it holds on a press of their tag", async () => {
    const m = made();
    await keep(m.outerSpec());
    await refreshKept("target:p:prd");
    expect(m.counts()).toEqual({ inner: 2, outer: 2 });
    expect(await keep(m.outerSpec(), 1)).toMatchObject({ value: "outer 2 of inner 2", refreshing: false });
  });

  it("watches the tables its own read names, asking a cheap read first where it has one", async () => {
    const product = await db.createProduct(`watched ${Math.random().toString(36).slice(2)}`);
    const todo = await db.createTodo(product.id, "Read whole", { creator: "human" });
    const policy = await db.createDoc({ productId: product.id }, "What it reads", "Its schedule.");
    let n = 0;
    let cheap = 0;
    const spec = {
      key: `watch:${product.id}`,
      ttlMs: 60_000,
      watchRead: true,
      stillFor: { documents: async () => `${++cheap && "the same"}` },
      read: async () => `${(await db.getTodo(todo.id))!.title} ${(await db.getDoc(policy.id))!.title} ${++n}`,
    };
    await keep(spec);
    await db.createDoc({ productId: product.id }, "Notes", "Nothing it holds.");
    // A write to a table it named with a cheap read that answers the same: asked, kept.
    expect(await keep(spec)).toMatchObject({ value: "Read whole What it reads 1", refreshing: false });
    expect(cheap).toBe(2);
    await db.updateTodo(BY_PLATFORM, todo.id, { title: "Read again" });
    // One with none: read whole again.
    expect(await keep(spec)).toMatchObject({ value: "Read again What it reads 2", refreshing: false });
  });
});

describe("a reading made of one whose read fails (AFK-9097)", () => {
  /**
   * A leaf read once at noon, whose reads after it fail until told otherwise, a nest of 15 minutes made of it, and
   * with `deep` a nest made of that nest, each counting its reads.
   */
  async function nestOverFailing(over: { leafTtl?: number; failsFirst?: boolean; nestMs?: number; deep?: boolean } = {}) {
    vi.spyOn(log, "warn").mockImplementation(() => {});
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-21T12:00:00Z"));
    let leafCalls = 0;
    let fails = !!over.failsFirst;
    const leaf = (beside?: string) => ({
      key: "leaf",
      ttlMs: over.leafTtl ?? 5 * 60_000,
      tags: ["leaf"],
      beside,
      read: async () => {
        leafCalls++;
        if (fails) throw new Error("the statement timed out");
        return leafCalls;
      },
    });
    const pause = () => (over.nestMs ? new Promise((r) => setTimeout(r, over.nestMs)) : Promise.resolve());
    const nest = {
      key: "nest",
      ttlMs: 15 * 60_000,
      nests: true,
      read: async () => {
        const k = await keep(leaf("a"));
        await pause();
        return `nest of leaf ${k?.value ?? "none"}`;
      },
    };
    const holder = { key: "holder", ttlMs: 15 * 60_000, nests: true, read: async () => `holder of ${(await keep(nest))?.value ?? "none"}` };
    const top = over.deep ? holder : nest;
    const first = await keep(top, 5_000);
    fails = true;
    return {
      top,
      leaf,
      first,
      get leafCalls() {
        return leafCalls;
      },
      heal: () => (fails = false),
      reads: () => ({ holder: keptReads("holder"), nest: keptReads("nest"), leaf: leafCalls }),
    };
  }
  const at = (time: string) => vi.setSystemTime(new Date(`2026-11-21T${time}Z`));

  it("starts no read of the nest inside the failed minute, and stands for the move sheet", async () => {
    const r = await nestOverFailing();
    at("12:05:30");
    expect(await keep(r.top)).toMatchObject({ value: "nest of leaf 1", refreshing: true });
    expect(r.reads()).toMatchObject({ nest: 2, leaf: 2 });
    for (let s = 31; s < 60; s += 3) {
      at(`12:05:${s}`);
      expect(await keep(r.top)).toMatchObject({ value: "nest of leaf 1", refreshing: true });
      expect(standing("nest")).toMatchObject({ kept: { value: "nest of leaf 1", refreshing: true } });
    }
    expect(r.reads()).toMatchObject({ nest: 2, leaf: 2 });
  });

  it("stops nudging once read, where its read outlasts the look's wait and the page asks again at each nudge", async () => {
    const r = await nestOverFailing({ nestMs: 40 });
    at("12:05:30");
    nudged.mockClear();
    for (let ask = 0; ask < 10; ask++) {
      await keep(r.top, 10);
      await keptSettled();
    }
    expect(nudged).toHaveBeenCalledTimes(1);
    expect(r.reads()).toMatchObject({ nest: 2, leaf: 2 });
  });

  it("reads the nest once at the first look after the minute, and the failing reading once with it", async () => {
    const r = await nestOverFailing();
    at("12:05:30");
    await keep(r.top);
    at("12:06:29");
    await keep(r.top);
    expect(r.reads()).toMatchObject({ nest: 2, leaf: 2 });
    r.heal();
    at("12:06:30");
    expect(await keep(r.top)).toMatchObject({ value: "nest of leaf 3", refreshing: false });
    expect(await keep(r.top)).toMatchObject({ value: "nest of leaf 3", refreshing: false });
    expect(r.reads()).toMatchObject({ nest: 3, leaf: 3 });
  });

  it("is read again at a press, inside the minute", async () => {
    const r = await nestOverFailing();
    at("12:05:30");
    await keep(r.top);
    r.heal();
    await refreshKept("leaf");
    expect(r.reads()).toMatchObject({ nest: 3, leaf: 3 });
    expect(await keep(r.top)).toMatchObject({ value: "nest of leaf 3", refreshing: false });
  });

  it("lets the failure through at the first look past twice the failing reading's time to live, once", async () => {
    const r = await nestOverFailing({ leafTtl: 60_000 });
    at("12:01:30");
    expect(await keep(r.top)).toMatchObject({ value: "nest of leaf 1", refreshing: true });
    at("12:01:45");
    await keep(r.top);
    expect(r.reads()).toMatchObject({ nest: 2, leaf: 2 });
    // The leaf answers nothing from noon plus twice its minute, so neither does the nest.
    at("12:02:00");
    expect(await keep(r.top)).toMatchObject({ value: "nest of leaf none", refreshing: true });
    at("12:02:15");
    expect(await keep(r.top)).toMatchObject({ value: "nest of leaf none", refreshing: true });
    expect(r.reads()).toMatchObject({ nest: 3, leaf: 2 });
    // The failed minute over, the next look reads both again.
    at("12:02:30");
    await keep(r.top);
    expect(r.reads()).toMatchObject({ nest: 4, leaf: 3 });
  });

  it("reads again once over a reading that failed after being served standing, then stands", async () => {
    const r = await nestOverFailing();
    expect(r.first).toMatchObject({ value: "nest of leaf 1", refreshing: false });
    // The leaf's own reader looks with another world beside it, inside its time to live, and its read fails.
    at("12:01:00");
    expect(await keep(r.leaf("b"))).toMatchObject({ value: 1, refreshing: true });
    expect(r.leafCalls).toBe(2);
    expect(await keep(r.top)).toMatchObject({ value: "nest of leaf 1", refreshing: true });
    at("12:01:30");
    expect(await keep(r.top)).toMatchObject({ value: "nest of leaf 1", refreshing: true });
    expect(r.reads()).toMatchObject({ nest: 2, leaf: 2 });
  });

  it("stands over a reading served nothing because its first read failed, until the minute ends", async () => {
    const r = await nestOverFailing({ failsFirst: true });
    expect(r.first).toMatchObject({ value: "nest of leaf none", refreshing: true });
    at("12:00:30");
    expect(await keep(r.top)).toMatchObject({ value: "nest of leaf none", refreshing: true });
    expect(standing("nest")).toMatchObject({ kept: { value: "nest of leaf none", refreshing: true } });
    expect(r.reads()).toMatchObject({ nest: 1, leaf: 1 });
    r.heal();
    at("12:01:00");
    expect(await keep(r.top)).toMatchObject({ value: "nest of leaf 2", refreshing: false });
    expect(r.reads()).toMatchObject({ nest: 2, leaf: 2 });
  });

  it("holds a nest made of such a nest too, while the inner one stands as served", async () => {
    const r = await nestOverFailing({ deep: true });
    expect(r.first).toMatchObject({ value: "holder of nest of leaf 1", refreshing: false });
    at("12:05:30");
    expect(await keep(r.top)).toMatchObject({ value: "holder of nest of leaf 1", refreshing: true });
    for (let s = 31; s < 60; s += 3) {
      at(`12:05:${s}`);
      expect(await keep(r.top)).toMatchObject({ value: "holder of nest of leaf 1", refreshing: true });
    }
    expect(standing("holder")).toMatchObject({ kept: { refreshing: true } });
    expect(r.reads()).toEqual({ holder: 2, nest: 2, leaf: 2 });
    r.heal();
    at("12:06:30");
    expect(await keep(r.top)).toMatchObject({ value: "holder of nest of leaf 3", refreshing: false });
    expect(r.reads()).toEqual({ holder: 3, nest: 3, leaf: 3 });
  });

  it("holds a nest made of a nest whose reading is still on its way, and reads it once that lands", async () => {
    const g = gated(["first"]);
    const leaf = { key: "slow-leaf", ttlMs: 60_000, read: g.read };
    const inner = { key: "slow-nest", ttlMs: 60_000, nests: true, read: async () => `nest of ${(await keep(leaf, 10))?.value ?? "none yet"}` };
    const holder = { key: "slow-holder", ttlMs: 60_000, nests: true, read: async () => `holder of ${(await keep(inner))?.value}` };
    expect(await keep(holder, 1000)).toMatchObject({ value: "holder of nest of none yet", refreshing: true });
    for (let look = 0; look < 10; look++) expect(await keep(holder, 1000)).toMatchObject({ value: "holder of nest of none yet", refreshing: true });
    expect([keptReads("slow-holder"), keptReads("slow-nest")]).toEqual([1, 1]);
    g.release();
    await vi.waitFor(() => expect(nudged).toHaveBeenCalled());
    expect(await keep(holder, 1000)).toMatchObject({ value: "holder of nest of first", refreshing: false });
    for (let look = 0; look < 5; look++) await keep(holder, 1000);
    expect([keptReads("slow-holder"), keptReads("slow-nest"), g.calls]).toEqual([2, 2, 1]);
  });

  it("reads the holder again where a reading the inner nest holds standing moves, while it waits on a failure", async () => {
    vi.spyOn(log, "warn").mockImplementation(() => {});
    const product = await db.createProduct(`moved ${Math.random().toString(36).slice(2)}`);
    const todo = await db.createTodo(product.id, "A verdict", { creator: "human" });
    const failing = { key: `failing:${product.id}`, ttlMs: 60_000, read: async (): Promise<string> => { throw new Error("git failed"); } };
    const judgement = {
      key: `judgement:${product.id}`,
      ttlMs: 60_000,
      read: async () => (await db.getTodo(todo.id))!.title,
      still: async () => (await db.getTodo(todo.id))!.title,
    };
    const inner = {
      key: `row:${product.id}`,
      ttlMs: 60_000,
      nests: true,
      read: async () => `${(await keep(judgement))?.value} beside ${(await keep(failing))?.value ?? "a failure"}`,
    };
    let holderReads = 0;
    const holder = { key: `whole:${product.id}`, ttlMs: 60_000, nests: true, read: async () => `${++holderReads}: ${(await keep(inner))?.value}` };
    expect(await keep(holder, 5_000)).toMatchObject({ value: "1: A verdict beside a failure", refreshing: true });
    expect(await keep(holder, 5_000)).toMatchObject({ value: "1: A verdict beside a failure", refreshing: true });
    expect(holderReads).toBe(1);
    await db.updateTodo(BY_PLATFORM, todo.id, { title: "Another verdict" });
    expect(await keep(holder, 5_000)).toMatchObject({ value: "2: Another verdict beside a failure", refreshing: true });
    expect(await keep(holder, 5_000)).toMatchObject({ value: "2: Another verdict beside a failure", refreshing: true });
    expect([holderReads, keptReads(inner.key), keptReads(judgement.key)]).toEqual([2, 2, 2]);
  });
});

describe("a recheck whose cheap read throws (AFK-3378)", () => {
  it("reads the reading whole again, its own and one a nest holds, and the flight never rejects", async () => {
    const product = await db.createProduct(`throws ${Math.random().toString(36).slice(2)}`);
    const todo = await db.createTodo(product.id, "What it stands on", { creator: "human" });
    const rejected = vi.fn();
    process.on("unhandledRejection", rejected);
    try {
      // Each cheap read throws once, at its recheck, and answers on the whole read after it.
      const thrown = new Set<string>();
      let throwing = false;
      const titleFor = (key: string) => async () => {
        if (throwing && !thrown.has(key)) {
          thrown.add(key);
          throw new Error("the cheap read failed");
        }
        return (await db.getTodo(todo.id))!.title;
      };
      let own = 0;
      let watched = 0;
      let inner = 0;
      let outer = 0;
      const stillSpec = { key: `still:${product.id}`, ttlMs: 60_000, read: async () => ++own, still: titleFor("still") };
      const forSpec = { key: `for:${product.id}`, ttlMs: 60_000, watchRead: true, stillFor: { todos: titleFor("for") }, read: async () => `${(await db.getTodo(todo.id))!.title} ${++watched}` };
      const innerSpec = { key: `inner:${product.id}`, ttlMs: 60_000, read: async () => ++inner, still: titleFor("inner") };
      const outerSpec = { key: `outer:${product.id}`, ttlMs: 60_000, nests: true, read: async () => `outer ${++outer} of inner ${(await keep(innerSpec))?.value}` };
      await keep(stillSpec);
      await keep(forSpec);
      await keep(outerSpec);
      expect([keptReads(stillSpec.key), keptReads(forSpec.key), keptReads(innerSpec.key), keptReads(outerSpec.key)]).toEqual([1, 1, 1, 1]);
      // A write to the table each stands on, and every cheap read throws.
      throwing = true;
      await db.updateTodo(BY_PLATFORM, todo.id, { title: "What it stands on, written" });
      expect(await keep(stillSpec, 5_000)).toMatchObject({ value: 2, refreshing: false });
      expect(await keep(forSpec, 5_000)).toMatchObject({ value: "What it stands on, written 2", refreshing: false });
      expect(await keep(outerSpec, 5_000)).toMatchObject({ value: "outer 2 of inner 2", refreshing: false });
      await keptSettled();
      expect([keptReads(stillSpec.key), keptReads(forSpec.key), keptReads(innerSpec.key), keptReads(outerSpec.key)]).toEqual([2, 2, 2, 2]);
      await new Promise((r) => setTimeout(r, 0));
      expect([...thrown].sort()).toEqual(["for", "inner", "still"]);
      expect(rejected).not.toHaveBeenCalled();
    } finally {
      process.off("unhandledRejection", rejected);
    }
  });
});

describe("a look that waits says on what (AFK-13204)", () => {
  afterEach(() => vi.restoreAllMocks());
  type Note = import("./request-note").RequestNote;
  /** Run `look` as a request of its own, and give back its kept waits, by kind and why, with their flags and counts. */
  async function waits(look: () => Promise<unknown>): Promise<string[]> {
    const note: Note = { statements: 0, bytes: null };
    await withRequestNote(note, look);
    return [...(note.keeps?.values() ?? [])].sort((a, b) => a.kind.localeCompare(b.kind)).map((k) => `${k.kind} ${k.why}${k.cold ? " cold" : ""}${k.joined ? " joined" : ""}${k.behind ? " behind" : ""} ×${k.count}`);
  }

  it("names a reading never read on this server, and a look that joins its read", async () => {
    const g = gated(["first"]);
    const spec = { key: "releases:p1", ttlMs: 60_000, read: g.read };
    expect(await waits(() => keep(spec, 5))).toEqual(["releases never-read cold ×1"]);
    expect(await waits(() => keep(spec, 5))).toEqual(["releases never-read cold joined ×1"]);
    g.release();
    await keptSettled();
    // Served from what it kept, it waits on nothing.
    expect(await waits(() => keep(spec, 5))).toEqual([]);
    // A key whose kind isn't plain words is named by none.
    expect(await waits(() => keep({ key: "v2:p1", ttlMs: 60_000, read: async () => 1 }))).toEqual(["other never-read cold ×1"]);
  });

  it("names a reading the cap let go", async () => {
    const fill = (i: number) => keep({ key: `fill:${i}`, ttlMs: 60_000, read: async () => i });
    for (let i = 0; i <= 500; i++) await fill(i);
    expect(await waits(() => fill(0))).toEqual(["fill evicted cold ×1"]);
    // Keeping fill:0 again let go the oldest, fill:1, so it too reads as evicted.
    expect(await waits(() => fill(1))).toEqual(["fill evicted cold ×1"]);
    expect(await waits(() => keep({ key: "fill:new", ttlMs: 60_000, read: async () => 0 }))).toEqual(["fill never-read cold ×1"]);
  });

  it("names a reading whose slot took a new key, and the key it let go if it comes back", async () => {
    const path = (takes: string) => ({ key: `release-path:p1:${takes}`, slot: "release-path:p1", ttlMs: 60_000, read: async () => takes });
    expect(await waits(() => keep(path("a")))).toEqual(["release-path never-read cold ×1"]);
    expect(await waits(() => keep(path("b")))).toEqual(["release-path replaced cold ×1"]);
    expect(await waits(() => keep(path("a")))).toEqual(["release-path replaced cold ×1"]);
  });

  it("names a reading whose last read failed, once the failure no longer stands", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    let fail = true;
    const spec = { key: "range:p1:a", ttlMs: 60_000, read: async () => (fail ? Promise.reject(new Error("git failed")) : 1) };
    vi.spyOn(log, "warn").mockImplementation(() => {});
    expect(await waits(() => keep(spec))).toEqual(["range never-read cold ×1"]);
    fail = false;
    vi.setSystemTime(Date.now() + KEPT_FAILED_MS);
    expect(await waits(() => keep(spec))).toEqual(["range failed cold ×1"]);
  });

  it("names a good reading whose read again failed, once the failure no longer stands", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.spyOn(log, "warn").mockImplementation(() => {});
    let n = 0;
    const spec = { key: "range:p1:b", ttlMs: 60_000, read: async () => (++n === 2 ? Promise.reject(new Error("git failed")) : n) };
    await keep(spec);
    vi.setSystemTime(Date.now() + 60_000);
    expect(await waits(() => keep(spec))).toEqual(["range expired ×1"]);
    vi.setSystemTime(Date.now() + KEPT_FAILED_MS);
    expect(await waits(() => keep(spec))).toEqual(["range failed cold ×1"]);
  });

  it("names a reading past its time to live, which has one to serve meanwhile", async () => {
    const spec = { key: "judgement:p1:stg", ttlMs: 0, read: async () => 1 };
    await keep(spec);
    expect(await waits(() => keep(spec))).toEqual(["judgement expired ×1"]);
  });

  it("names a reading a press dropped, to a look that joins the press's read", async () => {
    vi.spyOn(log, "warn").mockImplementation(() => {});
    let fail = true;
    let release = () => {};
    const read = () => (fail ? Promise.reject(new Error("git failed")) : new Promise<number>((r) => (release = () => r(1))));
    const spec = { key: "versions:p1", ttlMs: 60_000, tags: ["releases:p1"], read };
    await keep(spec);
    fail = false;
    const pressed = refreshKept("releases:p1");
    expect(await waits(() => keep(spec, 5))).toEqual(["versions dropped cold joined ×1"]);
    release();
    await pressed;
  });

  it("names a reading a press dropped while a read was on its way, to a look that joins before the press's own read", async () => {
    const g = gated([1, 2]);
    const spec = { key: "versions:p1", ttlMs: 60_000, tags: ["releases:p1"], read: g.read };
    expect(await waits(() => keep(spec, 5))).toEqual(["versions never-read cold ×1"]);
    const pressed = refreshKept("releases:p1");
    expect(await waits(() => keep(spec, 5))).toEqual(["versions dropped cold joined ×1"]);
    g.release();
    await new Promise((r) => setTimeout(r, 0));
    g.release();
    await pressed;
    expect(await keep(spec)).toMatchObject({ value: 2, refreshing: false });
  });

  it("names what the look holds outside the store moving", async () => {
    const spec = (beside: string) => ({ key: "releases:p1", ttlMs: 60_000, beside, read: async () => beside });
    await keep(spec("main at a"));
    expect(await waits(() => keep(spec("main at b")))).toEqual(["releases beside-moved ×1"]);
  });

  it("names what it read of the store moving", async () => {
    const product = await db.createProduct(`kept ${Math.random().toString(36).slice(2)}`);
    const watched = await db.createTodo(product.id, "What the reading stands on", { creator: "human" });
    let n = 0;
    const spec = { key: `store:${product.id}`, ttlMs: 60_000, read: async () => ++n, still: async () => (await db.getTodo(watched.id))!.title };
    await keep(spec);
    await db.updateTodo(BY_PLATFORM, watched.id, { title: "What the reading stands on, changed" });
    expect(await waits(() => keep(spec))).toEqual(["store store-moved ×1"]);
  });

  it("names a reading it is made of that no longer stands, and the waits behind the look, summed by kind", async () => {
    let inner = 0;
    const innerSpec = (i: number, ttl: number) => ({ key: `judgement:p1:${i}`, ttlMs: ttl, read: async () => ++inner });
    const outer = (ttl: number) => ({ key: "releases:p1", ttlMs: 60_000, nests: true, read: async () => Promise.all([0, 1, 2].map((i) => keep(innerSpec(i, ttl)))) });
    expect(await waits(() => keep(outer(0), 1000))).toEqual(["judgement never-read cold behind ×3", "releases never-read cold ×1"]);
    expect(await waits(() => keep(outer(0), 1000))).toEqual(["judgement expired behind ×3", "releases nest-moved ×1"]);
  });
});

describe("a look's waits on kept readings share one bound (AFK-13821)", () => {
  beforeEach(() => vi.useFakeTimers({ toFake: ["setTimeout", "performance"] }));
  type Note = import("./request-note").RequestNote;

  /** A reading read once, which expires at once and whose read again never answers. */
  async function expired(key: string) {
    let n = 0;
    const spec = { key, ttlMs: 0, read: () => (n++ === 0 ? Promise.resolve(n) : new Promise<number>(() => {})) };
    await keep(spec);
    return spec;
  }
  /** A reading never read, whose read never answers. */
  const unread = (key: string) => ({ key, ttlMs: 60_000, read: () => new Promise<number>(() => {}) });

  /** How long `look` takes as a request of its own, on the stand-in clock. */
  async function timed(look: () => Promise<unknown>): Promise<number> {
    const note: Note = { statements: 0, bytes: null };
    const began = performance.now();
    let end = Number.NaN;
    const settled = withRequestNote(note, look).then(() => (end = performance.now()));
    for (let i = 0; i < 200 && Number.isNaN(end); i++) await vi.advanceTimersByTimeAsync(25);
    await settled;
    return end - began;
  }

  it("holds three expired readings met in series, and one never read, to one KEPT_WAIT_MS in all", async () => {
    const held = [await expired("releases:p1"), await expired("release-row:p1"), await expired("release:p1")];
    const ms = await timed(async () => {
      for (const spec of held) expect(await keep(spec)).toMatchObject({ value: 1, refreshing: true });
      expect(await keep(unread("judgement:p1:stg"))).toBeNull();
    });
    expect(ms).toBeGreaterThanOrEqual(300);
    expect(ms).toBeLessThanOrEqual(350);
  });

  it("lets a cold wait given a longer bound keep it, without taking the look's deadline or being cut by it", async () => {
    const a = await expired("releases:p1");
    const b = await expired("release-row:p1");
    // Cold first: its 3 s takes no deadline, so the held wait after it waits its own bound.
    expect(await timed(async () => [await keep(unread("releases:p2"), 300, 3_000), await keep(a)])).toBe(3_300);
    // Cold after a held wait: its 3 s isn't cut to what is left of the held wait's bound.
    expect(await timed(async () => [await keep(b), await keep(unread("releases:p3"), 300, 3_000)])).toBe(3_300);
  });

  it("serves a reading no look has asked for in KEPT_IDLE_MS within KEPT_WAIT_MS, not the cold bound (AFK-15192)", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "performance", "Date"] });
    let n = 0;
    const spec = { key: "releases:p1", ttlMs: KEPT_IDLE_MS / 4, read: () => (n++ === 0 ? Promise.resolve("before") : new Promise<string>((r) => setTimeout(() => r("after"), 3_000))) };
    await keep(spec, 300, 3_000);
    vi.setSystemTime(Date.now() + KEPT_IDLE_MS);
    // Another look lets go of it, as Releases' own neighbours do.
    await keep({ key: "release:p1", ttlMs: 60_000, read: async () => 1 });
    const note: Note = { statements: 0, bytes: null };
    const began = performance.now();
    let end = Number.NaN;
    const look = withRequestNote(note, () => keep(spec, 300, 3_000)).finally(() => (end = performance.now()));
    for (let i = 0; i < 200 && Number.isNaN(end); i++) await vi.advanceTimersByTimeAsync(25);
    expect(await look).toMatchObject({ value: "before", refreshing: true });
    expect(end - began).toBeLessThanOrEqual(325);
    expect([...(note.keeps?.values() ?? [])].map((k) => `${k.kind} ${k.why}${k.cold ? " cold" : ""}`)).toEqual(["releases expired"]);
  });

  it("lets a wait of no bound take no deadline", async () => {
    const a = await expired("release:p1");
    const b = await expired("range:p1");
    expect(await timed(async () => [await keep(a, 0), await keep(b)])).toBe(300);
  });

  it("leaves the waits behind the look, inside a nest's read, at their own bound", async () => {
    const inner = [await expired("judgement:p1:a"), await expired("judgement:p1:b")];
    const first = await expired("release:p1");
    let readFor = Number.NaN;
    const nest = {
      key: "releases:p1",
      ttlMs: 60_000,
      nests: true,
      read: async () => {
        const began = performance.now();
        const read = [await keep(inner[0]), await keep(inner[1])];
        readFor = performance.now() - began;
        return read;
      },
    };
    // The look's own waits end at its deadline, 300 ms in, cutting the nest's wait to nothing.
    expect(await timed(async () => [await keep(first), await keep(nest)])).toBe(300);
    // Its read waits its two held readings 300 ms each behind the look.
    for (let i = 0; i < 40 && Number.isNaN(readFor); i++) await vi.advanceTimersByTimeAsync(25);
    expect(readFor).toBe(600);
  });
});
