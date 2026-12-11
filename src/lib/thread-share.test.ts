// AFK-9105. In a spell of short holds the stall log names nothing, so three
// of a person's looks held for half their time within a minute open a
// window that times each resume by the read, clock or route it is for, and
// one line names what held the thread, collections apart.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { log } from "./log";
import { apartFromStarter } from "./apart-from-starter";
import { calledByCommand, viaCommand } from "./call-via";
import { markTool, requestNote, sharedRead, withRequestNote } from "./request-note";
import { countStatements, inCountedCall } from "./store/connection";
import { busyHold } from "./stall-log";
import { startGcWatch } from "./stall-gc";
import { forgetClocks, startClock } from "./clock";
import { markContainer } from "./container-cpu";
import { EVERY_MS, SPELL_MS, UNASKED_EVERY_MS, WINDOW_MS, closeWindow, forgetThreadShare, holderNow, noteHeldLook, noteRunnerPost, sharing, threadPartNow, threadShareLine } from "./thread-share";
import { threadPart } from "./thread-part";

/** Three held looks of a person's, the spell that opens a window, ending at `at`. */
const spell = (at: number) => [at - 2_000, at - 1_000, at].forEach((t) => noteHeldLook(t, 1_500, 1_000));

/** Spin until the thread has had `ms` of CPU, however busy the machine: a wall-clock hold gets less CPU under load. */
function holdCpu(ms: number): void {
  const cpu = () => {
    const u = (process as NodeJS.Process & { threadCpuUsage(): NodeJS.CpuUsage }).threadCpuUsage();
    return (u.user + u.system) / 1000;
  };
  const from = cpu();
  while (cpu() - from < ms) {
    // spin
  }
}

/** Work that resumes after an await and then holds the thread `ms`. */
async function resumeAndHold(ms: number): Promise<void> {
  await Promise.resolve();
  busyHold(ms);
}

beforeEach(() => {
  forgetThreadShare();
  startGcWatch();
});

afterEach(() => {
  forgetThreadShare();
  forgetClocks();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("a spell of held looks", () => {
  it("opens a window at its third look held for half its time, and not for looks the thread let be", async () => {
    const at = Date.now();
    noteHeldLook(at - 3_000, 1_500, 400);
    noteHeldLook(at - 2_000, 1_500, 1_000);
    noteHeldLook(at - 1_000, 1_500, 1_000);
    expect(sharing()).toBe(false);
    noteHeldLook(at, 1_200, 600);
    expect(sharing()).toBe(true);
  });

  it("needs its looks within a minute", () => {
    const at = Date.now();
    noteHeldLook(at - SPELL_MS - 1, 1_500, 1_000);
    noteHeldLook(at - 1_000, 1_500, 1_000);
    noteHeldLook(at, 1_500, 1_000);
    expect(sharing()).toBe(false);
  });

  it("opens at most one window in ten minutes", async () => {
    vi.spyOn(log, "info").mockImplementation(() => {});
    const at = Date.now();
    spell(at);
    await closeWindow();
    spell(at + EVERY_MS - 1);
    expect(sharing()).toBe(false);
    spell(at + EVERY_MS);
    expect(sharing()).toBe(true);
  });
});

describe("the window", () => {
  it("names each read and route by its share of the thread, with collections, the hooks and the untimed rest apart", async () => {
    const info = vi.spyOn(log, "info").mockImplementation(() => {});
    spell(Date.now());
    await sharedRead(() => resumeAndHold(60), "inbox").done;
    await withRequestNote({ source: "person", route: "GET /api/status", statements: 0, bytes: null }, () => resumeAndHold(30));
    // A timer's callback is no resume: busy time no name holds.
    await new Promise<void>((resolve) =>
      setTimeout(() => {
        busyHold(40);
        resolve();
      }, 0),
    );
    const share = await closeWindow();
    expect(share).not.toBeNull();
    const byName = new Map(share!.names.map((n) => [n.name, n.ms]));
    // A hold's wall time never bounds its name: shareOf takes each collection
    // inside a name's resumes of SPAN_MS or more out of that name, and every
    // collection in the window out of the untimed rest, and busyHold's
    // Date.now() loop allocates, so a scavenge, longer on a loaded runner,
    // can land inside any hold here (AFK-9345). Each floor allows for the
    // window's collections; the busy time counts them, so it needs none,
    // but busyHold ends at a whole millisecond of Date.now(), so each of its
    // three holds may end up to 1 ms short of what it was asked.
    const gc = share!.gcMs;
    expect(byName.get("read inbox")! + gc).toBeGreaterThanOrEqual(55);
    expect(byName.get("GET /api/status")! + gc).toBeGreaterThanOrEqual(25);
    expect(byName.get("read inbox")! + gc).toBeGreaterThan(byName.get("GET /api/status")!);
    expect(share!.untimedMs + gc).toBeGreaterThanOrEqual(30);
    expect(share!.busyMs).toBeGreaterThanOrEqual(127);
    // The names come most first, and the line gives them in that order, whichever a collection put first.
    const ms = share!.names.map((n) => n.ms);
    expect(ms).toEqual([...ms].sort((a, b) => b - a));
    const line = threadShareLine(share!);
    expect(info).toHaveBeenLastCalledWith("thread-share", line);
    const at = share!.names.slice(0, 2).map((n) => line.indexOf(`${n.name} `));
    expect(at[0]).toBeGreaterThan(-1);
    expect(at[1]).toBeGreaterThan(at[0]);
    expect(line).toMatch(/thread busy [\d,]+ ms \(\d+%\), [\d,]+ ms on CPU: (?=.*read inbox [\d,]+ ms \(\d+%\))(?=.*GET \/api\/status [\d,]+ ms \(\d+%\)).*collections [\d,]+ ms \(\d+%\), untimed callbacks [\d,]+ ms \(\d+%\), the hooks [\d,]+ ms \(\d+%\)(;|$)/);
  });

  // AFK-11714: a resume's wall time counts the time the kernel kept the
  // thread off its CPU, so a starved server reads as slow code. The thread's
  // own CPU time over the window tells the two apart.
  it("gives the thread's own CPU time beside its busy time, so a wait off the CPU reads as one", async () => {
    vi.spyOn(log, "info").mockImplementation(() => {});
    spell(Date.now());
    await withRequestNote({ source: "line", route: "POST /api/runner/[id]/events", statements: 0, bytes: null }, async () => {
      await Promise.resolve();
      // The thread blocked off its CPU for 80 ms, as a starved process is.
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 80);
    });
    await withRequestNote({ source: "line", route: "POST /api/runner/[id]/hello", statements: 0, bytes: null }, async () => {
      await Promise.resolve();
      holdCpu(40);
    });
    const share = await closeWindow();
    const byName = new Map(share!.names.map((n) => [n.name, n.ms]));
    expect(byName.get("POST /api/runner/[id]/events")! + share!.gcMs).toBeGreaterThanOrEqual(75);
    expect(share!.busyMs).toBeGreaterThanOrEqual(115);
    // The CPU time holds the hold of 40 ms of CPU, and not the blocked wait.
    expect(share!.cpuMs).toBeGreaterThanOrEqual(35);
    expect(share!.cpuMs).toBeLessThan(share!.busyMs - 60);
    expect(threadShareLine(share!)).toContain(`), ${Math.round(share!.cpuMs).toLocaleString("en-GB")} ms on CPU: `);
  });

  it("ends with what the server's container and its node waited for CPU, each only where read", () => {
    const base = { from: Date.parse("2026-11-29T08:19:35Z"), to: Date.parse("2026-11-29T08:20:35Z"), busyMs: 52_781, cpuMs: 20_100, names: [{ name: "POST /api/runner/[id]/events", ms: 7_740 }], gcMs: 2_510, hooksMs: 900, untimedMs: 15_118 };
    expect(threadShareLine({ ...base, waits: { someMs: 31_250, fullMs: 30_900, throttledMs: 0, nodeSomeMs: 44_002.5 } })).toBe(
      "2026-11-29T08:19:35.000Z for 60 s, thread busy 52,781 ms (88%), 20,100 ms on CPU: POST /api/runner/[id]/events 7,740 ms (15%), collections 2,510 ms (5%), untimed callbacks 15,118 ms (29%), the hooks 900 ms (2%); " +
        "the server's container waited for CPU 31,250 ms with some of it waiting, 30,900 ms with all of it waiting, 0 ms throttled; the node's tasks waited for CPU 44,003 ms",
    );
    expect(threadShareLine({ ...base, waits: {} })).toMatch(/the hooks 900 ms \(2%\)$/);
    expect(threadShareLine({ ...base, waits: { nodeSomeMs: 10 } })).toMatch(/the hooks 900 ms \(2%\); the node's tasks waited for CPU 10 ms$/);
  });

  it("ends with what the whole container spent over the window, by part, where its /proc read (AFK-13692)", () => {
    const base = { from: 0, to: 60_000, busyMs: 30_000, cpuMs: 18_000, names: [], gcMs: 0, hooksMs: 0, untimedMs: 30_000, waits: {} };
    const cpu = { spanMs: 60_000, totalMs: 150_000, mainWaitMs: null, parts: [{ name: "git pack-objects by POST /git/[...path]", ms: 96_000 }, { name: "main thread", ms: 18_000 }] };
    expect(threadShareLine({ ...base, cpu })).toMatch(/the hooks 0 ms \(0%\); over 60 s the container spent 2\.50 cores: git pack-objects by POST \/git\/\[\.\.\.path\] 1\.60, main thread 0\.30, unseen 0\.60$/);
    expect(threadShareLine({ ...base, cpu: null })).toMatch(/the hooks 0 ms \(0%\)$/);
  });

  it("closes itself after a minute, its hooks off, and times nothing after", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const info = vi.spyOn(log, "info").mockImplementation(() => {});
    spell(Date.now());
    expect(sharing()).toBe(true);
    vi.advanceTimersByTime(WINDOW_MS);
    expect(sharing()).toBe(false);
    await new Promise((resolve) => setImmediate(resolve));
    // The line waits on the container's reading as the window closes (AFK-13692), which this joins.
    await markContainer();
    const lines = info.mock.calls.filter(([tag, text]) => tag === "thread-share" && String(text).includes("thread busy"));
    expect(lines).toHaveLength(1);
    await sharedRead(() => resumeAndHold(5), "after").done;
    expect(await closeWindow()).toBeNull();
  });

  it("names the innermost of a memoised read, a clock and a request", async () => {
    const route = { source: "person" as const, route: "GET /api/inbox", statements: 0, bytes: null };
    expect(holderNow()).toBe("other resumes");
    await withRequestNote(route, async () => {
      expect(holderNow()).toBe("GET /api/inbox");
      await sharedRead(async () => expect(holderNow()).toBe("read inbox"), "inbox").done;
    });
  });

  it("names a runner's tool call by its tool beside the route, and a name it can't print by the route alone", async () => {
    const mcp = () => ({ source: "line" as const, route: "POST /api/runner/[id]/mcp/[name]", statements: 0, bytes: null });
    await withRequestNote(mcp(), async () => {
      markTool({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "query_history", arguments: {} } });
      await Promise.resolve();
      expect(holderNow()).toBe("POST /api/runner/[id]/mcp/[name] query_history");
    });
    await withRequestNote(mcp(), () => {
      markTool({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "a name\nwith a line" } });
      markTool({ jsonrpc: "2.0", id: 3, method: "tools/list" });
      expect(holderNow()).toBe("POST /api/runner/[id]/mcp/[name]");
    });
  });
});

describe("a clock's tick in the window", () => {
  it("is named for the clock, a read inside it for the read, and work it left behind for neither (2.21)", async () => {
    vi.spyOn(log, "info").mockImplementation(() => {});
    spell(Date.now());
    const names: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let behind!: Promise<void>;
    const ticked = new Promise<void>((done) =>
      startClock({
        name: "a sweep",
        everyMs: 3_600_000,
        first: "now",
        tick: async () => {
          await resumeAndHold(40);
          names.push(holderNow());
          await sharedRead(async () => {
            await Promise.resolve();
            names.push(holderNow());
          }, "inbox").done;
          // Work the tick starts and leaves running past its end.
          behind = (async () => {
            await gate;
            names.push(holderNow());
          })();
          done();
        },
      }),
    );
    await ticked;
    await new Promise((r) => setTimeout(r, 10));
    release();
    await behind;
    expect(names).toEqual(["clock a sweep", "read inbox", "other resumes"]);
    const share = await closeWindow();
    // A collection inside the tick's hold is taken out of the clock's name, as in the window's test above.
    expect(new Map(share!.names.map((n) => [n.name, n.ms])).get("clock a sweep")! + share!.gcMs).toBeGreaterThanOrEqual(35);
  });
});

// AFK-12766. A resume's context is the one its await was written in, so a
// session's pump read as the runner's hello that adopted it, the press that
// started it or the clock whose tick did, for as long as it ran.
describe("a session's pump in the window", () => {
  /** A pump-like loop: each message handed in wakes it, as a runner's delivery wakes `SessionRunner.pump`. */
  function pumpLike() {
    const seen: { name: string; note: boolean; counted: boolean; called: boolean }[] = [];
    let wake!: (more: boolean) => void;
    const next = () => new Promise<boolean>((r) => (wake = r));
    let woken = next();
    const loop = async () => {
      while (await woken) {
        woken = next();
        busyHold(30);
        seen.push({ name: holderNow(), note: requestNote() !== undefined, counted: inCountedCall(), called: calledByCommand() });
      }
    };
    return { seen, loop, hand: (more = true) => wake(more) };
  }

  const hello = () => ({ source: "line" as const, route: "POST /api/runner/[id]/hello", statements: 0, bytes: null });
  const events = () => ({ source: "line" as const, route: "POST /api/runner/[id]/events", statements: 0, bytes: null });

  it("is named for its session, never the hello that adopted it, and runs outside the hello's note, count and call", async () => {
    vi.spyOn(log, "info").mockImplementation(() => {});
    spell(Date.now());
    const pump = pumpLike();
    let pumped!: Promise<void>;
    // The hello adopts the session, counted and marked as a call, and answers.
    await viaCommand(() => countStatements(() => withRequestNote(hello(), async () => {
      pumped = apartFromStarter("do", pump.loop);
    })));
    // The runner's events, a request of their own, wake it.
    await withRequestNote(events(), async () => pump.hand());
    await new Promise((r) => setTimeout(r, 0));
    await withRequestNote(events(), async () => pump.hand(false));
    await pumped;
    expect(pump.seen).toEqual([{ name: "session do", note: false, counted: false, called: false }]);
    const byName = new Map((await closeWindow())!.names.map((n) => [n.name, n.ms]));
    expect(byName.get("POST /api/runner/[id]/hello") ?? 0).toBeLessThan(10);
    expect(byName.get("session do")).toBeGreaterThan(0);
  });

  it("is named for its session while the tick that started it is live, and a read inside it for the read", async () => {
    const pump = pumpLike();
    let pumped!: Promise<void>;
    let read!: string;
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const ticked = new Promise<void>((done) =>
      startClock({
        name: "the ready sweep",
        everyMs: 3_600_000,
        first: "now",
        tick: async () => {
          pumped = apartFromStarter(null, async () => {
            await pump.loop();
            await sharedRead(async () => {
              await Promise.resolve();
              read = holderNow();
            }, "inbox").done;
          });
          pump.hand();
          await Promise.resolve();
          await new Promise((r) => setTimeout(r, 0));
          pump.hand(false);
          await held;
          done();
        },
      }),
    );
    await new Promise((r) => setTimeout(r, 20));
    await pumped;
    release();
    await ticked;
    expect(pump.seen.map((s) => s.name)).toEqual(["session pump"]);
    expect(read).toBe("read inbox");
  });
});

// AFK-13770. A runner's outbox post cost the hub's leader about 12 ms of
// thread under one name, on a container starved of CPU, so nothing said
// which of its work that was, or whether it was its own.
describe("a request's parts in the window", () => {
  const events = () => ({ source: "line" as const, route: "POST /api/runner/[id]/events", statements: 0, bytes: null });
  const partsOf = (share: Awaited<ReturnType<typeof closeWindow>>) => {
    const route = share!.routeParts!.find((p) => p.route === "POST /api/runner/[id]/events")!;
    return { route, byPart: new Map(route.parts.map((p) => [p.name, p])) };
  };

  it("times each part's resumes with its own CPU time, counts the requests, and gives the line a clause for them", async () => {
    vi.spyOn(log, "info").mockImplementation(() => {});
    spell(Date.now());
    for (let i = 0; i < 2; i++) {
      await withRequestNote(events(), async () => {
        await threadPart("store", async () => {
          await Promise.resolve();
          holdCpu(20);
        });
        await threadPart("taken", async () => {
          await Promise.resolve();
          // Off its CPU, as a starved thread is.
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30);
        });
      });
    }
    const share = await closeWindow();
    const { route, byPart } = partsOf(share);
    expect(route.requests).toBe(2);
    const gc = share!.gcMs;
    expect(byPart.get("store")!.ms + gc).toBeGreaterThanOrEqual(38);
    expect(byPart.get("store")!.cpuMs).toBeGreaterThanOrEqual(38);
    expect(byPart.get("taken")!.ms + gc).toBeGreaterThanOrEqual(55);
    expect(byPart.get("taken")!.cpuMs).toBeLessThan(20);
    // The parts and the rest make up the route's own figure.
    const routeMs = share!.names.find((n) => n.name === "POST /api/runner/[id]/events")!.ms;
    expect(route.parts.reduce((sum, p) => sum + p.ms, 0) + route.restMs).toBeCloseTo(routeMs, 6);
    const line = threadShareLine(share!);
    expect(line).toMatch(/; POST \/api\/runner\/\[id\]\/events by part, over 2 requests [\d.]+ ms each, [\d.]+ ms of it on CPU: (?=.*store [\d,]+ ms \([\d,]+ ms on CPU\))(?=.*taken [\d,]+ ms \([\d,]+ ms on CPU\)).*the rest [\d,]+ ms(;|$)/);
    expect(line.indexOf("by part")).toBeGreaterThan(line.indexOf("the hooks"));
  });

  it("takes synchronous work timed in place out of the part around it, and names work it started apart once it settled", async () => {
    vi.spyOn(log, "info").mockImplementation(() => {});
    spell(Date.now());
    let woken!: Promise<void>;
    await withRequestNote(events(), async () => {
      await threadPart("store", async () => {
        await Promise.resolve();
        holdCpu(10);
        threadPartNow("fan-out", () => {
          holdCpu(30);
          // A listener's work, which resumes once the fan-out is over.
          woken = (async () => {
            await new Promise((r) => setTimeout(r, 5));
            holdCpu(25);
          })();
        });
        holdCpu(10);
      });
      await woken;
    });
    const share = await closeWindow();
    const { route, byPart } = partsOf(share);
    expect(route.requests).toBe(1);
    expect(byPart.get("fan-out")!.cpuMs).toBeGreaterThanOrEqual(28);
    expect(byPart.get("fan-out")!.cpuMs).toBeLessThan(45);
    expect(byPart.get("store")!.cpuMs).toBeGreaterThanOrEqual(18);
    expect(byPart.get("store")!.cpuMs).toBeLessThan(28);
    expect(byPart.get("fan-out later")!.cpuMs).toBeGreaterThanOrEqual(23);
  });

  it("marks nothing outside a request, or outside a window", async () => {
    expect(await threadPart("store", async () => 1)).toBe(1);
    expect(threadPartNow("fan-out", () => 2)).toBe(2);
    vi.spyOn(log, "info").mockImplementation(() => {});
    spell(Date.now());
    await threadPart("store", async () => {
      await Promise.resolve();
      holdCpu(5);
    });
    expect((await closeWindow())!.routeParts).toBeUndefined();
  });
});

describe("a runner's outbox post", () => {
  it("opens a window once the process has gone six hours without one, and not while one is open or sooner", async () => {
    vi.spyOn(log, "info").mockImplementation(() => {});
    // The state was made in beforeEach, a few ms at most before this.
    const born = Date.now();
    noteRunnerPost(born + UNASKED_EVERY_MS - 1_000);
    expect(sharing()).toBe(false);
    const opened = born + UNASKED_EVERY_MS + 1_000;
    noteRunnerPost(opened);
    expect(sharing()).toBe(true);
    await closeWindow();
    noteRunnerPost(opened + UNASKED_EVERY_MS - 1);
    expect(sharing()).toBe(false);
    noteRunnerPost(opened + UNASKED_EVERY_MS);
    expect(sharing()).toBe(true);
  });
});

describe("the thread's shares across two copies of their module", () => {
  it("are one state: a window one copy opens, the other closes", async () => {
    vi.spyOn(log, "info").mockImplementation(() => {});
    vi.resetModules();
    const copy = await import("./thread-share");
    spell(Date.now());
    expect(copy.sharing()).toBe(true);
    expect(await copy.closeWindow()).not.toBeNull();
    expect(sharing()).toBe(false);
  });

  // AFK-13770: the runner link marks its parts through one bundle's copy of
  // thread-part.ts, and the window counts and times them through another's.
  it("share one request's part between two copies of thread-part.ts, and its count", async () => {
    vi.spyOn(log, "info").mockImplementation(() => {});
    vi.resetModules();
    const first = await import("./thread-part");
    vi.resetModules();
    const second = await import("./thread-part");
    spell(Date.now());
    await withRequestNote({ source: "line", route: "POST /api/runner/[id]/events", statements: 0, bytes: null }, () =>
      first.threadPart("store", async () => {
        expect(second.parts.getStore()?.name).toBe("store");
        await Promise.resolve();
        holdCpu(5);
      }),
    );
    const parts = (await closeWindow())!.routeParts![0];
    expect(parts.requests).toBe(1);
    expect(parts.parts.map((p) => p.name)).toContain("store");
  });
});
