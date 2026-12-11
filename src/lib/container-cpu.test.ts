import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { forgetContainerCpu, markAtOrBefore, markContainer } from "./container-cpu";
import { commandOfArgs, parseStat, readContainer, TICK_MS, type ProcStat, type Reading } from "./container-reading";
import { containerSpent, containerWords, ContainerTracker, RELAY, RELAY_ENDED, SERVER_ENDED, UNNAMED, type Mark } from "./container-tracker";
import { countSpawnHolds, spawnsAs } from "./spawn-holds";

/** A `/proc/<pid>/stat` line with the fields a reading takes, the rest zero. */
function statLine(p: ProcStat): string {
  const f = Array.from({ length: 50 }, () => "0");
  f[0] = "S";
  f[1] = String(p.ppid);
  f[11] = String(p.ticks);
  f[13] = String(p.reaped);
  f[16] = "0";
  f[19] = String(p.start);
  return `${p.pid} (${p.comm}) ${f.join(" ")}`;
}

const proc = (pid: number, ppid: number, start: number, ticks: number): ProcStat => ({ pid, comm: "x", ppid, ticks, reaped: 0, start });

const SELF = 100;
const RELAY_PID = 101;

/** A reading at `at` seconds: the server's threads by name, its other processes, and its reaped ticks, the cgroup's figure and new commands. */
function reading(at: number, threads: Record<string, number>, procs: ProcStat[], more: { reaped?: number; usageUs?: number; commands?: Record<number, string>; mainWaitNs?: number } = {}): Reading {
  const tids: Record<string, number> = { MainThread: SELF, V8Worker: 102, "libuv-worker": 103, "wiki-attach": 104 };
  return {
    at: at * 1000,
    self: { ...proc(SELF, 1, 10, 0), reaped: more.reaped ?? 0, comm: "next-server" },
    mainWaitNs: more.mainWaitNs ?? null,
    threads: Object.entries(threads).map(([name, ticks]) => ({ tid: tids[name], name, ticks, start: 10 })),
    procs,
    commands: new Map(Object.entries(more.commands ?? {}).map(([pid, c]) => [Number(pid), c])),
    usageUs: more.usageUs ?? null,
  };
}

const byName = (from: Mark, to: Mark) => Object.fromEntries(containerSpent(from, to).parts.map((p) => [p.name, p.ms]));

describe("the container's CPU, by part (AFK-13692)", () => {
  afterAll(() => forgetContainerCpu());

  it("reads a stat line whose command holds spaces and brackets", () => {
    expect(parseStat("4242 (git (pack) x) S 7 1 1 0 -1 0 0 0 0 0 150 50 20 5 20 0 1 0 9876 0 0")).toEqual({ pid: 4242, comm: "git (pack) x", ppid: 7, ticks: 200, reaped: 25, start: 9876 });
    expect(parseStat("")).toBeNull();
    expect(parseStat("garbage")).toBeNull();
  });

  it("names a command by its file and a bare-word first argument, never a path's directories, an option or a token", () => {
    expect(commandOfArgs("/usr/lib/git-core/git\0upload-pack\0--stateless-rpc\0/home/afk/git/afk/afk.git\0", "git")).toBe("git upload-pack");
    expect(commandOfArgs("/usr/local/bin/node\0/opt/claude/cli.js\0-p\0", "node")).toBe("node cli.js");
    expect(commandOfArgs("git\0https://x-access-token:s3cret@github.com/acme/app.git\0", "git")).toBe("git");
    expect(commandOfArgs("/bin/sh\0-c\0echo s3cret\0", "sh")).toBe("sh");
    expect(commandOfArgs("", "kworker")).toBe("kworker");
  });

  it("credits each thread, each child by its command and starter, a grandchild by its ancestor's, and the rest to the cgroup's unseen", () => {
    const t = new ContainerTracker(SELF, () => RELAY_PID);
    t.noteStarter(200, "POST /git/[...path]");
    t.take(
      reading(0, { MainThread: 1_000, V8Worker: 500, "libuv-worker": 0, "wiki-attach": 0 }, [{ ...proc(1, 0, 1, 3), comm: "tini" }, proc(RELAY_PID, SELF, 11, 10), proc(200, SELF, 50, 40)], {
        usageUs: 1_000_000,
        commands: { 1: "tini", [RELAY_PID]: "node", 200: "git http-backend" },
      }),
    );
    const from = t.mark()!;
    // The baseline credits nothing.
    expect(containerSpent(from, from).parts).toEqual([]);
    t.noteStarter(300, "clock promote sweep");
    t.take(
      reading(
        5,
        { MainThread: 1_150, V8Worker: 530, "libuv-worker": 20, "wiki-attach": 7 },
        [{ ...proc(1, 0, 1, 3), comm: "tini" }, proc(RELAY_PID, SELF, 11, 11), { ...proc(200, SELF, 50, 45), reaped: 120 }, proc(201, 200, 60, 300), proc(300, RELAY_PID, 70, 60)],
        // 7.4 s of the cgroup's: 6.97 s the parts name, and 0.43 s nobody's.
        { reaped: 4, usageUs: 8_400_000, commands: { 201: "git upload-pack", 300: "git" } },
      ),
    );
    const to = t.mark()!;
    expect(byName(from, to)).toEqual({
      "main thread": 150 * TICK_MS,
      "V8 workers": 30 * TICK_MS,
      "libuv pool": 20 * TICK_MS,
      "thread wiki-attach": 7 * TICK_MS,
      [SERVER_ENDED]: 4 * TICK_MS,
      [RELAY]: 1 * TICK_MS,
      "git http-backend by POST /git/[...path]": 5 * TICK_MS,
      "git http-backend's children by POST /git/[...path]": 120 * TICK_MS,
      "git upload-pack by POST /git/[...path]": 300 * TICK_MS,
      "git by clock promote sweep": 60 * TICK_MS,
    });
    const spent = containerSpent(from, to);
    expect(spent.totalMs).toBe(7_400);
    expect(containerWords(spent, 3)).toBe(
      "over 5 s the container spent 1.48 cores: git upload-pack by POST /git/[...path] 0.60, main thread 0.30, git http-backend's children by POST /git/[...path] 0.24, 7 more 0.25, unseen 0.09",
    );
  });

  it("gives back what a process that ended took, so only its unseen tail stays with whoever reaped it", () => {
    const t = new ContainerTracker(SELF, () => RELAY_PID);
    t.noteStarter(200, "GET /git/[...path]");
    t.take(reading(0, { MainThread: 0 }, [proc(200, SELF, 50, 0), proc(201, 200, 60, 0)], { commands: { 200: "git http-backend", 201: "git upload-pack" } }));
    const from = t.mark()!;
    t.take(reading(5, { MainThread: 0 }, [proc(200, SELF, 50, 0), proc(201, 200, 60, 80)]));
    // upload-pack ended at 95 ticks, reaped by http-backend; then http-backend ended at 10 ticks of its own, reaped by the server.
    t.take(reading(10, { MainThread: 0 }, [], { reaped: 105 }));
    const to = t.mark()!;
    expect(byName(from, to)).toEqual({
      "git upload-pack by GET /git/[...path]": 80 * TICK_MS,
      // The 15 ticks upload-pack spent after it was last seen, and http-backend's own 10, reaped with it.
      [SERVER_ENDED]: 25 * TICK_MS,
    });
    expect(containerSpent(from, to).totalMs).toBeNull();
  });

  it("meets a child reaped while a reading reads in the next reading, so no span reads its whole life as ended unseen", () => {
    const t = new ContainerTracker(SELF);
    t.noteStarter(200, "clock promote sweep");
    t.take(reading(0, { MainThread: 0 }, [proc(200, SELF, 50, 0)], { commands: { 200: "git grep" } }));
    const first = t.mark()!;
    t.take(reading(5, { MainThread: 0 }, [proc(200, SELF, 50, 3000)]));
    const lived = t.mark()!;
    // The server's stat was read before the grep was reaped, and the grep's after: gone here, in the server's count next.
    t.take(reading(10, { MainThread: 0 }, []));
    const gone = t.mark()!;
    t.take(reading(15, { MainThread: 0 }, [], { reaped: 3040 }));
    const reaped = t.mark()!;
    expect(byName(lived, gone)).toEqual({});
    expect(byName(gone, reaped)).toEqual({ [SERVER_ENDED]: 40 * TICK_MS });
    expect(byName(first, reaped)).toEqual({ "git grep by clock promote sweep": 3000 * TICK_MS, [SERVER_ENDED]: 40 * TICK_MS });
    // A give-back no rise meets in the next reading is forgotten after it, so it takes nothing from a later child's.
    t.take(reading(20, { MainThread: 0 }, [proc(201, SELF, 90, 10)], { reaped: 3040 }));
    t.take(reading(25, { MainThread: 0 }, [], { reaped: 3040 }));
    const late = t.mark()!;
    t.take(reading(30, { MainThread: 0 }, [], { reaped: 3040 }));
    t.take(reading(35, { MainThread: 0 }, [], { reaped: 3070 }));
    expect(byName(late, t.mark()!)).toEqual({ [SERVER_ENDED]: 30 * TICK_MS });
  });

  it("says how long the main thread waited for a CPU, where its schedstat reads", () => {
    const t = new ContainerTracker(SELF);
    t.take(reading(0, { MainThread: 0 }, [], { usageUs: 0, mainWaitNs: 5e9 }));
    const from = t.mark()!;
    t.take(reading(4, { MainThread: 160 }, [], { usageUs: 4_000_000, mainWaitNs: 7.4e9 }));
    const spent = containerSpent(from, t.mark()!);
    expect(spent.mainWaitMs).toBe(2400);
    expect(containerWords(spent)).toBe("over 4 s the container spent 1.00 cores and its main thread waited 2.4 s for a CPU: main thread 0.40, unseen 0.60");
    t.take(reading(8, { MainThread: 160 }, [], { usageUs: 4_000_000 }));
    expect(containerSpent(from, t.mark()!).mainWaitMs).toBeNull();
  });

  it("names a relayed command by its relay's caller, and never gives a reused pid an old starter", () => {
    const t = new ContainerTracker(SELF, () => RELAY_PID);
    t.take(reading(0, { MainThread: 0 }, [proc(RELAY_PID, SELF, 11, 0)]));
    const from = t.mark()!;
    const forget = t.noteStarter(300, "lander");
    t.take(reading(5, { MainThread: 0 }, [proc(RELAY_PID, SELF, 11, 0), proc(300, RELAY_PID, 70, 30)], { commands: { 300: "git" } }));
    forget();
    // 300 ended (40 ticks in all), and a new 300 that nothing noted runs under the relay.
    const late = t.noteStarter(301, "clock ready sweep");
    late();
    t.take(reading(10, { MainThread: 0 }, [{ ...proc(RELAY_PID, SELF, 11, 0), reaped: 40 }, proc(300, RELAY_PID, 90, 20), proc(301, RELAY_PID, 91, 5)], { commands: { 300: "git", 301: "bash" } }));
    expect(byName(from, t.mark()!)).toEqual({
      "git by lander": 30 * TICK_MS,
      [RELAY_ENDED]: 10 * TICK_MS,
      [`git by ${UNNAMED}`]: 20 * TICK_MS,
      [`bash by ${UNNAMED}`]: 5 * TICK_MS,
    });
  });

  it("names a process outside the server's tree as not the server's", () => {
    const t = new ContainerTracker(SELF);
    t.take(reading(0, { MainThread: 0 }, []));
    const from = t.mark()!;
    t.take(reading(1, { MainThread: 0 }, [proc(500, 1, 80, 30)], { commands: { 500: "sh" } }));
    expect(byName(from, t.mark()!)).toEqual({ "sh, not the server's": 30 * TICK_MS });
  });

  it("says nothing it can't read, and leaves out a part under half a hundredth of a core", () => {
    expect(containerWords({ spanMs: 0, totalMs: null, mainWaitMs: null, parts: [] })).toBe("");
    expect(containerWords({ spanMs: 10_000, totalMs: null, mainWaitMs: null, parts: [{ name: "main thread", ms: 3_000 }, { name: "libuv pool", ms: 20 }] })).toBe(
      "over 10 s the container's threads and children spent: main thread 0.30",
    );
  });

  it("reads a /proc tree a file at a time: the server's threads, each process, a new one's command, and the cgroup", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "afk-container-cpu-"));
    try {
      const put = (rel: string, text: string) => {
        mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
        writeFileSync(path.join(root, rel), text);
      };
      put("proc/100/stat", statLine({ ...proc(100, 1, 10, 900), reaped: 40, comm: "next-server" }));
      put("proc/100/task/100/stat", statLine({ ...proc(100, 1, 10, 700), comm: "MainThread" }));
      put("proc/100/task/100/schedstat", "7000000000 2500000000 9000\n");
      put("proc/100/task/102/stat", statLine({ ...proc(102, 1, 11, 200), comm: "V8Worker" }));
      put("proc/200/stat", statLine({ ...proc(200, 100, 50, 30), comm: "git" }));
      put("proc/200/cmdline", "git\0upload-pack\0/srv/afk.git\0");
      put("proc/201/stat", statLine({ ...proc(201, 100, 51, 5), comm: "sh" }));
      put("proc/self", "not a pid");
      put("cgroup/cpu.stat", "usage_usec 4242\nuser_usec 4000\n");
      const r = await readContainer((pid) => pid === 201, { proc: path.join(root, "proc"), cgroup: path.join(root, "cgroup"), selfPid: 100 });
      expect(r).toMatchObject({
        self: { pid: 100, reaped: 40 },
        mainWaitNs: 2_500_000_000,
        threads: expect.arrayContaining([expect.objectContaining({ tid: 100, name: "MainThread", ticks: 700 }), expect.objectContaining({ tid: 102, name: "V8Worker", ticks: 200 })]),
        procs: expect.arrayContaining([expect.objectContaining({ pid: 200, ticks: 30 }), expect.objectContaining({ pid: 201 })]),
        usageUs: 4242,
      });
      // A process a reading already named has its cmdline read no more.
      expect([...r!.commands]).toEqual([[200, "git upload-pack"]]);
      expect(await readContainer(() => false, { proc: path.join(root, "nowhere"), cgroup: root, selfPid: 100 })).toBeNull();
      // The server's own stat is read first, so a reading without it is none.
      expect(await readContainer(() => false, { proc: path.join(root, "proc"), cgroup: root, selfPid: 999 })).toBeNull();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("is one state however many copies of the module load, as the stall log's and a route's bundles do (rule 2.15)", async () => {
    forgetContainerCpu();
    vi.resetModules();
    const again = await import("./container-cpu");
    // A reading one copy takes is the other's mark.
    const mark = await again.markContainer();
    expect(markAtOrBefore(Date.now())).toEqual(mark);
  });

  it.runIf(process.platform === "linux")("names a real child's CPU by its command and the work that spawned it", async () => {
    countSpawnHolds();
    expect(await markContainer()).not.toBeNull();
    const from = await markContainer();
    // Busy for 150 ms of its own CPU, however long its nice 10 takes beside other test files, then says so and idles.
    const busy = "const t = process.cpuUsage(); while (process.cpuUsage(t).user < 150_000) {} console.log('busy'); setTimeout(() => {}, 5000)";
    const child = spawnsAs("lander", () => spawn(process.execPath, ["-e", busy], { stdio: ["ignore", "pipe", "ignore"] }));
    // Seen while it runs, then once its busy part is done.
    await new Promise((r) => setTimeout(r, 100));
    await markContainer();
    await new Promise((r) => child.stdout!.once("data", r));
    const to = await markContainer();
    const parts = byName(from!, to!);
    expect(parts["node by lander"]).toBeGreaterThanOrEqual(150);
    child.kill();
  });
});
