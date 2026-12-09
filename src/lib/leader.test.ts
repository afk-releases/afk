import { describe, expect, it } from "vitest";
import { afterOutside, DRAIN_CAP_MS, everyOutside, HANDOVER_MS, HOLD_MAX, HOLD_MS, HOLD_POLL_MS, LATE_GRACE_MS, READY_BY_MS, RENEW_MS, STANDBY_MS, TTL_MS, WARM_BY_MS, WITHDRAW_MS, WITHDRAW_TRIES, standForLeader, type LeaderWorld } from "./leader";
import { leaderEndpoints, pointsAt, publishLeader } from "./leader-slice";
import type { Kube } from "./cells/kube";
import { PRE_WARM_MS, holdForWarmUp, waitForWarmUp } from "./warm-up";
import { requestNote, withRequestNote, type RequestNote } from "./request-note";

/** A world on a hand-turned clock: timers fire only when `advance` passes them. */
function aWorld(opts: { takes?: (holder: string) => boolean | Error | "hang"; publishes?: () => boolean; early?: number } = {}) {
  let now = 0;
  let timers: { at: number; every?: number; fn: () => void; stopped?: boolean }[] = [];
  let term: (() => void) | null = null;
  const log: string[] = [];
  const calls: string[] = [];
  const exits: number[] = [];
  const world: LeaderWorld = {
    take: async (holder) => {
      calls.push(`take ${holder}`);
      const r = opts.takes ? opts.takes(holder) : true;
      if (r === "hang") return new Promise<boolean>(() => {});
      if (r instanceof Error) throw r;
      return r;
    },
    release: async (holder) => void calls.push(`release ${holder}`),
    publish: async () => {
      calls.push("publish");
      if (opts.publishes && !opts.publishes()) throw new Error("forbidden");
    },
    exit: (code) => void exits.push(code),
    now: () => now,
    every: (ms, fn) => {
      const t: { at: number; every?: number; fn: () => void; stopped?: boolean } = { at: now + ms, every: ms, fn };
      timers.push(t);
      return { stop: () => void (t.stopped = true) };
    },
    // `early` fires a one-shot timer that many ms before its time, as Node's can by the wall clock.
    after: (ms, fn) => void timers.push({ at: now + Math.max(0, ms - (opts.early ?? 0)), fn }),
    onTerm: (fn) => void (term = fn),
    log: (line) => void log.push(line),
  };
  const flush = () => new Promise((r) => setTimeout(r, 0));
  return {
    world,
    log,
    calls,
    exits,
    async advance(ms: number) {
      const until = now + ms;
      for (;;) {
        const next = timers.filter((t) => !t.stopped && t.at <= until).sort((a, b) => a.at - b.at)[0];
        if (!next) break;
        now = next.at;
        if (next.every) next.at += next.every;
        else timers = timers.filter((t) => t !== next);
        next.fn();
        await flush();
        await flush();
      }
      now = until;
    },
    /**
     * The thread held for `ms`: the clock moves with no timer run, then every
     * timer now due runs in one go, in the order due, with nothing settled
     * between them, as Node's timers phase runs them after a hold.
     */
    async hold(ms: number) {
      now += ms;
      const due = timers.filter((t) => !t.stopped && t.at <= now).sort((a, b) => a.at - b.at);
      for (const t of due) {
        if (t.every) t.at += t.every * Math.ceil((now - t.at + 1) / t.every);
        else timers = timers.filter((x) => x !== t);
        t.fn();
      }
      await flush();
      await flush();
    },
    async term() {
      term?.();
      await flush();
      await flush();
    },
    flush,
  };
}

const idle = { takeOver: async () => {}, lead: async () => {} };

describe("the warm-up before the door (AFK-4636)", () => {
  it("warms after the takeover and before the door is pointed here, then boots", async () => {
    const w = aWorld();
    const order: string[] = [];
    let finishWarm!: () => void;
    let warmUntil = -1;
    w.world.warm = (until) => {
      order.push("warming");
      warmUntil = until;
      return new Promise<void>((r) => (finishWarm = r));
    };
    w.world.publish = async () => void order.push("publish");
    standForLeader(w.world, { takeOver: async () => void order.push("taken over"), lead: async () => void order.push("booted") }, "me");
    await w.flush();
    await w.flush();
    expect(order).toEqual(["taken over", "warming"]);
    expect(warmUntil).toBe(WARM_BY_MS);
    await w.advance(WARM_BY_MS - 1);
    expect(order).not.toContain("publish");
    finishWarm();
    await w.flush();
    await w.flush();
    expect(order).toEqual(["taken over", "warming", "publish", "booted"]);
  });

  it("points the door here at its bound, though the warm-up hasn't finished, within the handover's 5 s", async () => {
    let free = false;
    const w = aWorld({ takes: () => free });
    w.world.warm = () => new Promise<void>(() => {});
    let publishedAt = -1;
    w.world.publish = async () => void (publishedAt = publishedAt < 0 ? w.world.now() : publishedAt);
    standForLeader(w.world, idle, "me");
    await w.flush();
    // The old leader gives the lease up at 10.5 s, between two of this standby's tries.
    await w.advance(10_500);
    free = true;
    await w.advance(HANDOVER_MS);
    expect(publishedAt).toBeGreaterThan(10_500);
    expect(publishedAt - 10_500).toBeLessThanOrEqual(HANDOVER_MS);
    // Taken at the next try, 12 s, and published exactly WARM_BY_MS later.
    expect(publishedAt).toBe(12_000 + WARM_BY_MS);
    expect(w.log.some((l) => /passed its 3 s bound/.test(l))).toBe(true);
  });

  it("points the door here at once when the warm-up fails", async () => {
    const w = aWorld();
    w.world.warm = async () => {
      throw new Error("connect ECONNREFUSED");
    };
    standForLeader(w.world, idle, "me");
    await w.flush();
    await w.flush();
    await w.flush();
    expect(w.calls).toContain("publish");
    expect(w.log.some((l) => /warm-up failed/.test(l))).toBe(true);
  });

  it("pre-warms once while another leads, and not at all when it leads at once", async () => {
    let free = false;
    const w = aWorld({ takes: () => free });
    let preWarms = 0;
    const warms: number[] = [];
    w.world.preWarm = () => void preWarms++;
    w.world.warm = async (until) => void warms.push(until);
    standForLeader(w.world, idle, "me");
    await w.flush();
    expect(preWarms).toBe(1);
    expect(warms).toEqual([]);
    await w.advance(STANDBY_MS * 5);
    expect(preWarms).toBe(1);
    free = true;
    await w.advance(STANDBY_MS);
    expect(warms.length).toBe(1);
    expect(preWarms).toBe(1);

    const first = aWorld();
    let firstPreWarms = 0;
    first.world.preWarm = () => void firstPreWarms++;
    standForLeader(first.world, idle, "me");
    await first.flush();
    expect(firstPreWarms).toBe(0);
  });
});

describe("readiness to the kubelet (AFK-7701)", () => {
  it("bounds a standby's not-ready time by the pre-warm's own bound", () => {
    expect(READY_BY_MS).toBe(PRE_WARM_MS);
  });

  it("reads not ready while standing by until its pre-warm ends, then ready once, and stays so when it leads", async () => {
    let free = false;
    const w = aWorld({ takes: () => free });
    let readies = 0;
    let endPreWarm!: () => void;
    w.world.preWarm = () => new Promise<void>((r) => (endPreWarm = r));
    w.world.ready = () => void readies++;
    standForLeader(w.world, idle, "me");
    await w.flush();
    await w.advance(READY_BY_MS - STANDBY_MS);
    expect(readies).toBe(0);
    endPreWarm();
    await w.flush();
    await w.flush();
    expect(readies).toBe(1);
    expect(w.log).toContain("the pre-warm has ended, so this standby reads ready");
    await w.advance(READY_BY_MS);
    free = true;
    await w.advance(STANDBY_MS);
    expect(readies).toBe(1);
  });

  it("reads ready unwarmed once the pre-warm passes its bound, and not before", async () => {
    const w = aWorld({ takes: () => false });
    let readies = 0;
    w.world.preWarm = () => new Promise<void>(() => {});
    w.world.ready = () => void readies++;
    standForLeader(w.world, idle, "me");
    await w.flush();
    await w.advance(READY_BY_MS - 1);
    expect(readies).toBe(0);
    await w.advance(1);
    expect(readies).toBe(1);
    expect(w.log.some((l) => /pre-warm passed its 60 s bound, so this standby reads ready unwarmed/.test(l))).toBe(true);
  });

  it("reads ready unwarmed at once where its pre-warm fails", async () => {
    const w = aWorld({ takes: () => false });
    let readies = 0;
    w.world.preWarm = async () => {
      throw new Error("refused");
    };
    w.world.ready = () => void readies++;
    standForLeader(w.world, idle, "me");
    await w.flush();
    await w.flush();
    expect(readies).toBe(1);
    expect(w.log.some((l) => /pre-warm failed, so this standby reads ready unwarmed: refused/.test(l))).toBe(true);
  });

  it("reads ready as it takes the lease where nobody led, with no pre-warm", async () => {
    const w = aWorld();
    let readies = 0;
    let preWarms = 0;
    w.world.preWarm = async () => void preWarms++;
    w.world.ready = () => void readies++;
    standForLeader(w.world, idle, "me");
    await w.flush();
    expect(readies).toBe(1);
    expect(preWarms).toBe(0);
  });

  it("as a warm standby, reads ready only once its row is written, so a rollout that stops the leader then finds it (AFK-9085)", async () => {
    const w = aWorld({ takes: () => false });
    const order: string[] = [];
    let written!: () => void;
    w.world.preWarm = async () => {};
    w.world.standBy = () => (order.push("stand"), new Promise<void>((r) => (written = r)));
    w.world.ready = () => void order.push("ready");
    standForLeader(w.world, idle, "me");
    await w.flush();
    await w.flush();
    expect(order).toEqual(["stand"]);
    written();
    await w.flush();
    expect(order).toEqual(["stand", "ready"]);
  });

  it("reads ready `STANDBY_MS` after its pre-warm where its row's write never answers, and not before", async () => {
    const w = aWorld({ takes: () => false });
    let readies = 0;
    w.world.preWarm = async () => {};
    w.world.standBy = () => new Promise<void>(() => {});
    w.world.ready = () => void readies++;
    standForLeader(w.world, idle, "me");
    await w.flush();
    await w.advance(STANDBY_MS - 1);
    expect(readies).toBe(0);
    await w.advance(1);
    expect(readies).toBe(1);
    expect(w.log).toContain("the pre-warm has ended, so this standby reads ready");
  });

  it("reads ready on taking the lease mid pre-warm, and not again at the bound", async () => {
    let free = false;
    const w = aWorld({ takes: () => free });
    let readies = 0;
    w.world.preWarm = () => new Promise<void>(() => {});
    w.world.ready = () => void readies++;
    standForLeader(w.world, idle, "me");
    await w.flush();
    free = true;
    await w.advance(STANDBY_MS);
    expect(readies).toBe(1);
    await w.advance(READY_BY_MS);
    expect(readies).toBe(1);
  });
});

describe("standForLeader (AFK-1066)", () => {
  it("points the door here only once the takeover is done, though renewals keep the lease meanwhile (AFK-2013)", async () => {
    const w = aWorld();
    let finish!: () => void;
    const order: string[] = [];
    standForLeader(
      w.world,
      {
        takeOver: () => new Promise<void>((r) => (finish = () => (order.push("taken over"), r()))),
        lead: async () => void order.push("booted"),
      },
      "me",
    );
    await w.flush();
    // Three renewals while the takeover runs: the lease is kept, the door is not moved.
    await w.advance(RENEW_MS * 3);
    expect(w.calls.filter((c) => c === "take me").length).toBe(4);
    expect(w.calls).not.toContain("publish");
    expect(w.exits).toEqual([]);
    finish();
    await w.flush();
    await w.flush();
    expect(order).toEqual(["taken over", "booted"]);
    expect(w.calls.filter((c) => c === "publish").length).toBe(1);
    await w.advance(RENEW_MS);
    expect(w.calls.filter((c) => c === "publish").length).toBe(2);
  });

  it("doesn't point the door here when it is stopped while it takes over", async () => {
    const w = aWorld();
    let finish!: () => void;
    standForLeader(w.world, { takeOver: () => new Promise<void>((r) => (finish = r)), lead: async () => {} }, "me");
    await w.flush();
    await w.term();
    finish();
    await w.flush();
    await w.flush();
    expect(w.calls).not.toContain("publish");
  });

  it("stands by while another holds the lease, then leads once, publishing itself", async () => {
    let free = false;
    const w = aWorld({ takes: () => free });
    let booted = 0;
    const me = standForLeader(w.world, { takeOver: async () => {}, lead: async () => void booted++ }, "me");
    await w.flush();
    expect(me.leading()).toBe(false);
    await w.advance(STANDBY_MS * 3);
    expect(booted).toBe(0);
    free = true;
    await w.advance(STANDBY_MS);
    expect(booted).toBe(1);
    expect(me.leading()).toBe(true);
    expect(w.calls).toContain("publish");
    // Renewals, never a second boot.
    await w.advance(RENEW_MS * 3);
    expect(booted).toBe(1);
    expect(w.calls.filter((c) => c === "take me").length).toBeGreaterThan(5);
  });

  it("exits at once when a renewal finds another server holding the lease", async () => {
    let mine = true;
    const w = aWorld({ takes: () => mine });
    standForLeader(w.world, idle, "me");
    await w.flush();
    mine = false;
    await w.advance(RENEW_MS);
    expect(w.exits).toEqual([1]);
  });

  it("keeps leading through a store that doesn't answer for a while, and exits before its hold could run out", async () => {
    let down = false;
    const w = aWorld({ takes: () => (down ? new Error("connection refused") : true) });
    standForLeader(w.world, idle, "me");
    await w.flush();
    down = true;
    await w.advance(RENEW_MS);
    expect(w.exits).toEqual([]);
    await w.advance(TTL_MS - RENEW_MS);
    expect(w.exits).toEqual([1]);
  });

  it("exits within TTL_MS - RENEW_MS of its last renewal when a renewal never settles (AFK-4251)", async () => {
    let hung = false;
    const w = aWorld({ takes: () => (hung ? "hang" : true) });
    const me = standForLeader(w.world, idle, "me");
    await w.flush();
    // Renewed at RENEW_MS, then every renewal after it waits on the store for good.
    await w.advance(RENEW_MS);
    hung = true;
    await w.advance(TTL_MS - RENEW_MS - 1);
    expect(w.exits).toEqual([]);
    expect(me.leading()).toBe(true);
    await w.advance(1);
    expect(w.exits).toEqual([1]);
    expect(me.leading()).toBe(false);
    // No renewal starts once it has left, and it exits only once.
    const takes = w.calls.filter((c) => c === "take me").length;
    await w.advance(TTL_MS * 2);
    expect(w.calls.filter((c) => c === "take me").length).toBe(takes);
    expect(w.exits).toEqual([1]);
  });

  it("exits on the deadline it armed for when its timer fires a millisecond early (AFK-4251)", async () => {
    let hung = false;
    const w = aWorld({ takes: () => (hung ? "hang" : true), early: 1 });
    standForLeader(w.world, idle, "me");
    await w.flush();
    await w.advance(RENEW_MS);
    hung = true;
    await w.advance(TTL_MS - RENEW_MS);
    expect(w.exits).toEqual([1]);
  });

  it("keeps the lease through a hold of the thread that ends past the deadline, its late renewal answered once the thread is free (AFK-6139)", async () => {
    const w = aWorld();
    standForLeader(w.world, idle, "me");
    await w.flush();
    await w.advance(RENEW_MS); // renewed at 5 s: the deadline is 15 s
    await w.advance(RENEW_MS - 1_000); // 9 s
    // Held from 9 s to 16 s: the renewal due at 10 s and the deadline's timer at 15 s both run at 16 s.
    await w.hold(7_000);
    expect(w.exits).toEqual([]);
    await w.advance(3 * RENEW_MS);
    expect(w.exits).toEqual([]);
    expect(w.calls.filter((c) => c === "take me").length).toBe(6);
  });

  it("still exits through such a hold when the late renewal isn't answered within the grace, short of the hold (AFK-6139)", async () => {
    let n = 0;
    const w = aWorld({ takes: () => (++n <= 2 ? true : "hang") });
    standForLeader(w.world, idle, "me");
    await w.flush();
    await w.advance(RENEW_MS);
    await w.advance(RENEW_MS - 1_000);
    await w.hold(7_000);
    expect(w.exits).toEqual([]);
    // The grace runs to 5 s + LATE_GRACE_MS, a second short of the hold the standby waits out.
    await w.advance(RENEW_MS + LATE_GRACE_MS - 16_000 - 1);
    expect(w.exits).toEqual([]);
    await w.advance(1);
    expect(w.exits).toEqual([1]);
    expect(LATE_GRACE_MS).toBeLessThan(TTL_MS);
  });

  it("gives a renewal that went out on time and waits on the store no grace (AFK-4251, AFK-6139)", async () => {
    let n = 0;
    const w = aWorld({ takes: () => (++n <= 2 ? true : "hang") });
    standForLeader(w.world, idle, "me");
    await w.flush();
    await w.advance(RENEW_MS);
    await w.advance(TTL_MS - RENEW_MS - 1);
    expect(w.exits).toEqual([]);
    await w.advance(1);
    expect(w.exits).toEqual([1]);
  });

  it("counts its hold from when a renewal was sent, not when it came back (AFK-4251)", async () => {
    let slow: (() => void) | null = null;
    let n = 0;
    const w = aWorld();
    w.world.take = async () => {
      n++;
      if (n !== 2) return n === 1;
      // The renewal sent at RENEW_MS answers only RENEW_MS later.
      await new Promise<void>((r) => (slow = r));
      return true;
    };
    standForLeader(w.world, idle, "me");
    await w.flush();
    await w.advance(RENEW_MS);
    await w.advance(RENEW_MS - 1);
    slow!();
    await w.flush();
    // Every later renewal waits on the store for good.
    w.world.take = () => new Promise<boolean>(() => {});
    // Renewed as of RENEW_MS: it goes at RENEW_MS + (TTL_MS - RENEW_MS) = TTL_MS.
    await w.advance(TTL_MS - RENEW_MS * 2);
    expect(w.exits).toEqual([]);
    await w.advance(1);
    expect(w.exits).toEqual([1]);
  });

  it("exits on SIGTERM within TTL_MS - RENEW_MS of its last renewal when the release never settles (AFK-4251)", async () => {
    const w = aWorld();
    w.world.release = (holder) => {
      w.calls.push(`release ${holder}`);
      return new Promise<void>(() => {});
    };
    standForLeader(w.world, idle, "me");
    await w.flush();
    await w.advance(RENEW_MS);
    await w.advance(2_000);
    await w.term();
    expect(w.calls.at(-1)).toBe("release me");
    expect(w.exits).toEqual([]);
    // Last renewed at RENEW_MS, so it goes at TTL_MS.
    await w.advance(TTL_MS - RENEW_MS - 2_000 - 1);
    expect(w.exits).toEqual([]);
    await w.advance(1);
    expect(w.exits).toEqual([143]);
  });

  it("exits on SIGTERM at the deadline when the stop mark never settles either (AFK-4251)", async () => {
    const w = aWorld();
    w.world.stopping = () => new Promise<void>(() => {});
    standForLeader(w.world, idle, "me");
    await w.flush();
    await w.term();
    expect(w.calls.some((c) => c.startsWith("release"))).toBe(false);
    await w.advance(TTL_MS - RENEW_MS);
    expect(w.exits).toEqual([143]);
  });

  it("writes the stop mark on SIGTERM before giving the lease up, and none when it loses the lease (AFK-3957)", async () => {
    const w = aWorld();
    const order: string[] = [];
    w.world.release = async () => void order.push("release");
    w.world.stopping = async (code) => void order.push(`stop ${code}`);
    w.world.exit = (code) => void order.push(`exit ${code}`);
    standForLeader(w.world, idle, "me");
    await w.flush();
    await w.term();
    await w.flush();
    expect(order).toEqual(["stop 0", "release", "exit 0"]);

    let mine = true;
    const lost = aWorld({ takes: () => mine });
    let marked = 0;
    lost.world.stopping = async () => void marked++;
    standForLeader(lost.world, idle, "me");
    await lost.flush();
    mine = false;
    await lost.advance(RENEW_MS);
    expect(lost.exits).toEqual([1]);
    expect(marked).toBe(0);
  });

  it("tells the server readings of each lease read or renewal that failed (AFK-3957)", async () => {
    let down = true;
    const w = aWorld({ takes: () => (down ? new Error("connection refused") : true) });
    const failed: string[] = [];
    w.world.leaseFailed = (m) => void failed.push(m);
    standForLeader(w.world, idle, "me");
    await w.flush();
    await w.advance(STANDBY_MS);
    expect(failed).toEqual(["the lease could not be read: connection refused", "the lease could not be read: connection refused"]);
    down = false;
    await w.advance(STANDBY_MS);
    down = true;
    await w.advance(RENEW_MS);
    expect(failed.at(-1)).toBe("the lease could not be renewed: connection refused");
  });

  it("exits once it has failed to point the door at itself for as long as a hold lasts", async () => {
    let reachable = true;
    const w = aWorld({ publishes: () => reachable });
    standForLeader(w.world, idle, "me");
    await w.flush();
    reachable = false;
    await w.advance(TTL_MS - RENEW_MS);
    expect(w.exits).toEqual([]);
    await w.advance(RENEW_MS);
    expect(w.exits).toEqual([1]);
  });

  it("gives the lease up on SIGTERM and then exits, so the standby needn't wait out the hold", async () => {
    const w = aWorld();
    standForLeader(w.world, idle, "me");
    await w.flush();
    await w.term();
    expect(w.calls.at(-1)).toBe("release me");
    expect(w.exits).toEqual([0]);
    // No renewal after it.
    const takes = w.calls.filter((c) => c === "take me").length;
    await w.advance(RENEW_MS * 2);
    expect(w.calls.filter((c) => c === "take me").length).toBe(takes);
  });

  it("takes its address out of the door's slice on SIGTERM, beside the stop mark, and exits once that and the release are done (AFK-5335)", async () => {
    const w = aWorld();
    let done!: () => void;
    w.world.withdraw = () => {
      w.calls.push("withdraw");
      return new Promise<boolean>((r) => (done = () => r(true)));
    };
    standForLeader(w.world, idle, "me");
    await w.flush();
    await w.term();
    expect(w.calls.slice(-2)).toEqual(["withdraw", "release me"]);
    expect(w.exits).toEqual([]);
    done();
    await w.flush();
    expect(w.exits).toEqual([0]);
  });

  it("tries the withdrawal again where it fails, and stops anyway once it has failed each time or taken WITHDRAW_MS (AFK-5335)", async () => {
    const failing = aWorld();
    failing.world.withdraw = async () => {
      failing.calls.push("withdraw");
      throw new Error("409 Conflict");
    };
    standForLeader(failing.world, idle, "me");
    await failing.flush();
    await failing.term();
    await failing.flush();
    expect(failing.calls.filter((c) => c === "withdraw")).toHaveLength(WITHDRAW_TRIES);
    expect(failing.log.at(-1)).toMatch(/could not be taken out of the door's slice as it stops: 409/);
    expect(failing.exits).toEqual([0]);

    const hung = aWorld();
    hung.world.withdraw = () => new Promise<boolean>(() => {});
    standForLeader(hung.world, idle, "me");
    await hung.flush();
    await hung.term();
    expect(hung.exits).toEqual([]);
    await hung.advance(WITHDRAW_MS);
    expect(hung.log.at(-1)).toMatch(/wasn't written within 2 s/);
    expect(hung.exits).toEqual([0]);
  });

  it("exits on SIGTERM as a standby without touching the lease", async () => {
    const w = aWorld({ takes: () => false });
    w.world.withdraw = async () => {
      w.calls.push("withdraw");
      return true;
    };
    standForLeader(w.world, idle, "me");
    await w.flush();
    await w.term();
    expect(w.calls.some((c) => c.startsWith("release") || c === "withdraw")).toBe(false);
    expect(w.exits).toEqual([0]);
  });
});

describe("publishLeader (AFK-1066)", () => {
  const slice = { metadata: { name: "afk-hub-leader", resourceVersion: "7" }, ports: [{ name: "http", port: 2350 }], endpoints: [] };

  function aKube(found: Record<string, unknown> | null) {
    const put: unknown[] = [];
    const kube: Kube = {
      get: async () => found,
      create: async () => ({}),
      replace: async (_path, body) => {
        put.push(body);
        return {};
      },
      remove: async () => {},
    };
    return { kube, put };
  }

  function withEnv<T>(env: Record<string, string | undefined>, fn: () => Promise<T>): Promise<T> {
    const before = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
    Object.assign(process.env, env);
    for (const [k, v] of Object.entries(env)) if (v === undefined) delete process.env[k];
    return fn().finally(() => {
      for (const [k, v] of Object.entries(before)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    });
  }

  it("writes only the slice's endpoints, as this pod's address, keeping its ports and version", async () => {
    const { kube, put } = aKube(slice);
    await withEnv({ AFK_LEADER_SLICE: "afk-hub-leader", POD_IP: "10.244.0.9", POD_NAME: "afk-hub-x", AFK_CELLS_CERT_NAMESPACE: "afk" }, () => publishLeader(kube));
    expect(put).toEqual([{ ...slice, endpoints: leaderEndpoints("10.244.0.9", "afk-hub-x", "afk") }]);
  });

  it("leaves a slice that already points here alone", async () => {
    const { kube, put } = aKube({ ...slice, endpoints: leaderEndpoints("10.244.0.9", null, "afk") });
    await withEnv({ AFK_LEADER_SLICE: "afk-hub-leader", POD_IP: "10.244.0.9" }, () => publishLeader(kube));
    expect(put).toEqual([]);
    expect(pointsAt({ endpoints: leaderEndpoints("10.244.0.8", null, "afk") }, "10.244.0.9")).toBe(false);
  });

  it("names its own pod where the slice names its address alone, or another pod there, as a handover leaves it (AFK-8527)", async () => {
    for (const pod of [null, "afk-hub-old"]) {
      const { kube, put } = aKube({ ...slice, endpoints: leaderEndpoints("10.244.0.9", pod, "afk") });
      await withEnv({ AFK_LEADER_SLICE: "afk-hub-leader", POD_IP: "10.244.0.9", POD_NAME: "afk-hub-x", AFK_CELLS_CERT_NAMESPACE: "afk" }, () => publishLeader(kube));
      expect(put).toEqual([{ ...slice, endpoints: leaderEndpoints("10.244.0.9", "afk-hub-x", "afk") }]);
    }
  });

  it("does nothing off a hub's cluster", async () => {
    const { kube, put } = aKube(slice);
    await withEnv({ AFK_LEADER_SLICE: undefined, POD_IP: undefined }, () => publishLeader(kube));
    expect(put).toEqual([]);
  });
});

describe("a warm standby's hold (AFK-8527)", () => {
  /** A standby whose lease reads fail until `free`, past its pre-warm, with its row written. */
  async function aStandby(lead = idle) {
    let free = false;
    const w = aWorld({ takes: () => free });
    const rows: string[] = [];
    w.world.preWarm = async () => {};
    w.world.standBy = async () => void rows.push("stand");
    w.world.sitDown = async () => void rows.push("sit");
    w.world.flush = async () => void w.calls.push("flush");
    const me = standForLeader(w.world, lead, "me");
    await w.flush();
    await w.advance(STANDBY_MS);
    return { w, me, rows, free: () => (free = true) };
  }

  it("holds nothing until its row is written, as a server still booting answers at once", async () => {
    const w = aWorld({ takes: () => false });
    // The row's write never answers.
    w.world.standBy = () => new Promise<void>(() => {});
    const me = standForLeader(w.world, idle, "me");
    await w.flush();
    expect(me.hold!()).toBeNull();
    // With no row to write at all, it never holds.
    const bare = aWorld({ takes: () => false });
    const plain = standForLeader(bare.world, idle, "me");
    await bare.flush();
    await bare.advance(STANDBY_MS * 3);
    expect(plain.hold!()).toBeNull();
  });

  it("serves what it held once it leads, reading the lease every 250 ms meanwhile, and sits down", async () => {
    const { w, me, rows, free } = await aStandby();
    expect(new Set(rows)).toEqual(new Set(["stand"]));
    const reads = () => w.calls.filter((c) => c.startsWith("take ")).length;
    const held = me.hold!()!;
    let served: boolean | null = null;
    void held.then((v) => (served = v));
    const before = reads();
    await w.advance(HOLD_POLL_MS * 4);
    expect(reads() - before).toBe(4);
    expect(served).toBeNull();
    free();
    await w.advance(HOLD_POLL_MS);
    await w.flush();
    expect(served).toBe(true);
    expect(me.serving()).toBe(true);
    expect(rows).toContain("sit");
    expect(w.log.find((l) => l.startsWith("serving, having held"))).toMatch(/held 1 request for the handover, the longest for \d+ ms/);
  });

  /** A takeover warm-up that never ends, holding the gate as `warmBeforeServing` does where `holds`. */
  function aWarmUp(w: ReturnType<typeof aWorld>) {
    const seen: boolean[] = [];
    const ends: (() => void)[] = [];
    w.world.warm = (until, holds) => {
      seen.push(holds);
      if (holds) ends.push(holdForWarmUp(Date.now() + 60_000).end);
      return new Promise<void>(() => {});
    };
    return { seen, end: () => ends.forEach((e) => e()) };
  }

  it("answers what it held once serving is logged, its own warm-up holding nobody, where its pre-warm ended (AFK-10628)", async () => {
    const { w, me, free } = await aStandby();
    const warm = aWarmUp(w);
    try {
      const held = me.hold!()!;
      let served: boolean | null = null;
      void held.then((v) => (served = v));
      free();
      await w.advance(HOLD_POLL_MS);
      await w.flush();
      // Served at serving, while the takeover warm-up still runs: the gate waits on nothing.
      expect(w.log.some((l) => l.startsWith("serving, having held 1 request"))).toBe(true);
      expect(served).toBe(true);
      expect(warm.seen).toEqual([false]);
      expect(waitForWarmUp()).toBeNull();
      expect(w.calls).not.toContain("publish");
    } finally {
      warm.end();
    }
  });

  it("holds the gate through its own warm-up where its pre-warm failed or hadn't ended (AFK-10628)", async () => {
    for (const preWarm of [async () => Promise.reject(new Error("refused")), () => new Promise<void>(() => {})]) {
      let free = false;
      const w = aWorld({ takes: () => free });
      w.world.preWarm = preWarm;
      const warm = aWarmUp(w);
      try {
        standForLeader(w.world, idle, "me");
        await w.flush();
        free = true;
        await w.advance(STANDBY_MS);
        expect(warm.seen).toEqual([true]);
        expect(waitForWarmUp()).not.toBeNull();
      } finally {
        warm.end();
      }
    }
  });

  it("turns a request away once it has held it `HOLD_MS`, and past `HOLD_MAX` at once", async () => {
    const { w, me } = await aStandby();
    const held = me.hold!()!;
    let served: boolean | null = null;
    void held.then((v) => (served = v));
    await w.advance(HOLD_MS);
    expect(served).toBe(false);
    const many = Array.from({ length: HOLD_MAX }, () => me.hold!());
    expect(many.every((p) => p !== null)).toBe(true);
    expect(me.hold!()).toBeNull();
  });

  it("reads the lease, takes over and leads outside the request it held, on the server's own timers", async () => {
    const seen: { at: string; note: RequestNote | undefined }[] = [];
    const { w, me, free } = await aStandby({
      takeOver: async () => void seen.push({ at: "takeOver", note: requestNote() }),
      lead: async () => void seen.push({ at: "lead", note: requestNote() }),
    });
    // A standby built as the server's is: what it starts from here runs on real timers.
    const timeouts: ReturnType<typeof setTimeout>[] = [];
    const intervals: { stop: () => void }[] = [];
    w.world.after = (ms, fn) => void timeouts.push(afterOutside(ms, fn));
    w.world.every = (ms, fn) => {
      const t = everyOutside(ms, fn);
      intervals.push(t);
      return t;
    };
    const take = w.world.take;
    w.world.take = (holder, ttl) => (seen.push({ at: "take", note: requestNote() }), take(holder, ttl));
    free();
    const note: RequestNote = { statements: 0, bytes: null, source: "person" };
    try {
      const served = await withRequestNote(note, () => me.hold!()!);
      expect(served).toBe(true);
      await new Promise((r) => setTimeout(r, 50));
      expect(seen.map((s) => s.at)).toEqual(expect.arrayContaining(["take", "takeOver", "lead"]));
      expect(seen.filter((s) => s.note !== undefined)).toEqual([]);
    } finally {
      timeouts.forEach(clearTimeout);
      intervals.forEach((t) => t.stop());
    }
  });

  it("at its own SIGTERM turns away what it holds, sits down, flushes its tallies and exits", async () => {
    const { w, me, rows } = await aStandby();
    const held = me.hold!()!;
    let served: boolean | null = null;
    void held.then((v) => (served = v));
    await w.term();
    await w.flush();
    expect(served).toBe(false);
    expect(rows).toContain("sit");
    expect(w.calls).toContain("flush");
    expect(w.exits).toEqual([0]);
  });
});


describe("why a server exits, noted for the next process in its pod (AFK-13589)", () => {
  /**
   * A world whose store answers nothing it needn't: the stop mark, the
   * release and the tallies never settle unless a case says so. Each note
   * and exit goes on `seen` in order, an exit saying whether a microtask
   * has run since the note, so a case reads the write and the exit in one
   * tick, with nothing awaited between them.
   */
  function noting(opts: Parameters<typeof aWorld>[0] = {}) {
    const w = aWorld(opts);
    const seen: string[] = [];
    let ticked = true;
    w.world.stopping = () => new Promise<void>(() => {});
    w.world.flush = () => new Promise<void>(() => {});
    w.world.exiting = (cause, reason) => {
      seen.push(`note ${cause}: ${reason}`);
      ticked = false;
      queueMicrotask(() => (ticked = true));
    };
    w.world.exit = (code) => {
      seen.push(`exit ${code}${ticked ? " a tick later" : ""}`);
      w.exits.push(code);
    };
    return { ...w, seen };
  }

  it("notes a renewal refused, then exits in the same tick", async () => {
    let mine = true;
    const w = noting({ takes: () => mine });
    standForLeader(w.world, idle, "me");
    await w.flush();
    mine = false;
    await w.advance(RENEW_MS);
    expect(w.seen).toEqual(["note refused: another server holds the lease now", "exit 1"]);
  });

  it("notes the hold's deadline passed with a renewal waiting on the store, then exits in the same tick", async () => {
    let hung = false;
    const w = noting({ takes: () => (hung ? "hang" : true) });
    standForLeader(w.world, idle, "me");
    await w.flush();
    await w.advance(RENEW_MS);
    hung = true;
    await w.advance(TTL_MS - RENEW_MS);
    expect(w.seen).toEqual(["note unrenewed: the lease has not been renewed for 10 s", "exit 1"]);
  });

  it("notes a pool that answered nothing past the hold, though the lease's own connection renewed it", async () => {
    const w = noting();
    // The pool last answered at the takeover, and never since.
    w.world.answeredAt = async () => 0;
    standForLeader(w.world, idle, "me");
    await w.flush();
    await w.advance(TTL_MS);
    expect(w.seen).toEqual(["note unrenewed: the store's pool has answered nothing for 10 s, though the lease's own connection renewed it", "exit 1"]);
  });

  it("notes a renewal that failed past the deadline, sent late by a hold of the thread, then exits in the same tick", async () => {
    let n = 0;
    const w = noting({ takes: () => (++n <= 2 ? true : new Error("CONNECT_TIMEOUT")) });
    standForLeader(w.world, idle, "me");
    await w.flush();
    await w.advance(RENEW_MS); // renewed at 5 s: the deadline is 15 s
    await w.advance(RENEW_MS - 1_000);
    // Held from 9 s to 16 s: the renewal due at 10 s goes out late and fails once the deadline has passed.
    await w.hold(7_000);
    expect(w.seen).toEqual(["note renewal-failed: the lease could not be renewed for 11 s (CONNECT_TIMEOUT)", "exit 1"]);
  });

  it("notes the door left unpointed for a hold, then exits in the same tick", async () => {
    let reachable = true;
    const w = noting({ publishes: () => reachable });
    standForLeader(w.world, idle, "me");
    await w.flush();
    reachable = false;
    await w.advance(TTL_MS);
    expect(w.seen).toEqual(["note unpointed: the door could not be pointed here for 15 s", "exit 1"]);
  });

  it("notes a stop whose mark and release never settle at the hold's deadline, then exits in the same tick", async () => {
    const w = noting();
    w.world.release = () => new Promise<void>(() => {});
    standForLeader(w.world, idle, "me");
    await w.flush();
    await w.term();
    await w.advance(TTL_MS - RENEW_MS);
    expect(w.seen).toEqual(["note stop-deadline: the lease was not given up within its hold, so the standby waits out the rest of it", "exit 143"]);
  });

  it("notes a stop whose release the store refused, before its mark settled, then exits in the same tick", async () => {
    const w = noting();
    w.world.stopping = async () => {};
    w.world.release = async () => {
      throw new Error("connection refused");
    };
    standForLeader(w.world, idle, "me");
    await w.flush();
    await w.term();
    expect(w.seen).toEqual(["note release-failed: giving the lease up failed, so the standby waits out its hold: connection refused", "exit 143"]);
  });

  it("notes a handover whose hand and release both failed, then exits in the same tick", async () => {
    const w = noting();
    w.world.stopping = async () => {};
    w.world.successor = async () => ({ holder: "pod-b/1/b", ip: "10.0.0.2" });
    w.world.pointAt = async () => {};
    w.world.hand = async () => false;
    w.world.release = async () => {
      throw new Error("connection refused");
    };
    standForLeader(w.world, idle, "me");
    await w.flush();
    await w.flush();
    await w.term();
    await w.advance(DRAIN_CAP_MS);
    expect(w.seen).toEqual(["note release-failed: giving the lease up failed, so the standby waits out its hold: connection refused", "exit 143"]);
  });

  it("notes nothing on a clean stop, whether it gave the lease up, handed it on, or stood by", async () => {
    const gave = noting();
    gave.world.stopping = async () => {};
    gave.world.flush = async () => {};
    standForLeader(gave.world, idle, "me");
    await gave.flush();
    await gave.term();
    expect(gave.seen).toEqual(["exit 0 a tick later"]);

    const standby = noting({ takes: () => false });
    standby.world.stopping = async () => {};
    standby.world.flush = async () => {};
    standForLeader(standby.world, idle, "me");
    await standby.flush();
    await standby.term();
    expect(standby.seen).toEqual(["exit 0 a tick later"]);
  });

  it("exits all the same where the note can't be written, saying so", async () => {
    let mine = true;
    const w = noting({ takes: () => mine });
    w.world.exiting = () => {
      throw new Error("EROFS: read-only file system");
    };
    standForLeader(w.world, idle, "me");
    await w.flush();
    mine = false;
    await w.advance(RENEW_MS);
    expect(w.exits).toEqual([1]);
    expect(w.log).toContain("why this server exits could not be noted for the next process in its pod: EROFS: read-only file system");
  });
});
