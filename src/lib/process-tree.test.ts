import { describe, expect, it, afterEach } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { absorb, claimSession, parseTable, reap, tickForTest, watch, watchAgain, watchedForTest } from "./process-tree";
import { scratchEnv } from "./session-scratch";

/**
 * A root that puts a child in a process group of its own and then keeps
 * running. This is the shape the whole module exists for: the grandchild is
 * unreachable through the root's group, and once the root dies it reparents
 * to launchd with nothing linking it to what started it.
 */
const ROOT = `
const { spawn } = require("node:child_process");
const escapee = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
  detached: true,
  stdio: "ignore",
});
escapee.unref();
console.log(escapee.pid);
setInterval(() => {}, 1000);
`;

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const strays: number[] = [];

afterEach(() => {
  for (const pid of strays.splice(0)) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Already gone, which is what the tests are asserting.
    }
  }
});

/**
 * A root with nothing under it, for the cwd tests — never `process.pid`,
 * which would put the test runner's own children in the record.
 */
function idleRoot(): ChildProcess {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  strays.push(child.pid!);
  return child;
}

/** Start the tree above and wait until it has told us its escapee's pid. */
async function startTree(): Promise<{ root: ChildProcess; escapee: number }> {
  const root = spawn(process.execPath, ["-e", ROOT], { stdio: ["ignore", "pipe", "ignore"] });
  strays.push(root.pid!);
  const escapee = await new Promise<number>((resolve, reject) => {
    root.stdout!.once("data", (c: Buffer) => resolve(Number(c.toString().trim())));
    root.once("error", reject);
  });
  strays.push(escapee);
  return { root, escapee };
}

describe("absorb", () => {
  const rows = [
    { pid: 10, ppid: 1, started: "a" },
    { pid: 11, ppid: 10, started: "b" },
    { pid: 12, ppid: 11, started: "c" },
    { pid: 20, ppid: 1, started: "d" },
  ];

  it("records the root and everything under it, and nothing else", () => {
    const w = { label: "t", roots: new Set([10]), seen: new Map<number, string>(), cwdMarkers: new Set<string>() };
    absorb(w, rows);
    expect([...w.seen.keys()].sort()).toEqual([10, 11, 12]);
  });

  it("keeps a pid that has left the tree, because that is the escapee", () => {
    const w = { label: "t", roots: new Set([10]), seen: new Map<number, string>(), cwdMarkers: new Set<string>() };
    absorb(w, rows);
    // 12 reparents to launchd — still running, no longer beneath the root.
    absorb(w, [
      { pid: 10, ppid: 1, started: "a" },
      { pid: 11, ppid: 10, started: "b" },
      { pid: 12, ppid: 1, started: "c" },
    ]);
    expect(w.seen.has(12)).toBe(true);
  });

  it("forgets a pid that is gone, so a long-lived record cannot grow forever", () => {
    const w = { label: "t", roots: new Set([10]), seen: new Map<number, string>(), cwdMarkers: new Set<string>() };
    absorb(w, rows);
    absorb(w, [{ pid: 10, ppid: 1, started: "a" }]);
    expect([...w.seen.keys()]).toEqual([10]);
  });

  it("never takes a session's runner or what it runs, which outlive the server that spawned them (AFK-905)", () => {
    const w = { label: "t", roots: new Set([10]), seen: new Map<number, string>(), cwdMarkers: new Set<string>() };
    absorb(w, [...rows, { pid: 13, ppid: 11, started: "e", runner: true }, { pid: 14, ppid: 13, started: "f" }]);
    expect([...w.seen.keys()].sort()).toEqual([10, 11, 12]);
  });

  it("walks every root, which is how a restarted run keeps the last one's escapees", () => {
    const w = { label: "t", roots: new Set([10, 20]), seen: new Map<number, string>(), cwdMarkers: new Set<string>() };
    absorb(w, rows);
    expect([...w.seen.keys()].sort()).toEqual([10, 11, 12, 20]);
  });
});

describe("readings (AFK-739)", () => {
  it("reads rss and cumulative CPU time, lstart last", () => {
    expect(parseTable("  141     1 166976 620:25.50 Fri  9 Oct 14:32:19 2026    \n")).toEqual([
      { pid: 141, ppid: 1, rssKb: 166976, cpuS: 37225.5, started: "Fri  9 Oct 14:32:19 2026" },
    ]);
  });

  it("knows a runner by its command, which it does not keep", () => {
    const [plain, runner] = parseTable(
      "  200   141  9000 0:01.00 Tue 13 Oct 22:44:11 2026 node /opt/x/next-server --port 2351\n" +
        "  201   200  9000 0:01.00 Tue 13 Oct 22:44:12 2026 /usr/local/bin/node --disable-warning=MODULE_TYPELESS_PACKAGE_JSON /a/b/runner/runner.mts\n",
    );
    expect(plain).toEqual({ pid: 200, ppid: 141, rssKb: 9000, cpuS: 1, started: "Tue 13 Oct 22:44:11 2026" });
    expect(runner).toEqual({ pid: 201, ppid: 200, rssKb: 9000, cpuS: 1, started: "Tue 13 Oct 22:44:12 2026", runner: true });
  });

  it("holds what each recorded process holds now, escapees included, under its start", () => {
    const w = { label: "t", roots: new Set([10]), seen: new Map<number, string>(), cwdMarkers: new Set<string>() } as Parameters<typeof absorb>[0];
    absorb(w, [
      { pid: 10, ppid: 1, started: "a", rssKb: 100, cpuS: 1 },
      { pid: 11, ppid: 10, started: "b", rssKb: 200, cpuS: 2 },
      { pid: 20, ppid: 1, started: "d", rssKb: 999, cpuS: 9 },
    ]);
    // 11 reparents, and keeps counting; 20 was never ours.
    absorb(w, [
      { pid: 10, ppid: 1, started: "a", rssKb: 100, cpuS: 1.5 },
      { pid: 11, ppid: 1, started: "b", rssKb: 300, cpuS: 4 },
      { pid: 20, ppid: 1, started: "d", rssKb: 999, cpuS: 9 },
    ]);
    expect(w.readings?.sort((x, y) => x.key.localeCompare(y.key))).toEqual([
      { key: "10@a", cpuS: 1.5, rssBytes: 100 * 1024 },
      { key: "11@b", cpuS: 4, rssBytes: 300 * 1024 },
    ]);
  });
});

describe("reap", () => {
  it("takes down a process that escaped the tree before the root died", async () => {
    const { root, escapee } = await startTree();
    const tracked = watch(root.pid!, "test");
    await tickForTest();
    expect(watchedForTest(tracked)!.seen).toContain(escapee);

    // The root goes, and the escapee is now parented to launchd with nothing
    // on the machine linking it back — which is the state AFK-113 found.
    root.kill("SIGKILL");
    await new Promise((resolve) => root.once("exit", resolve));
    expect(alive(escapee)).toBe(true);

    const reaped = await reap(tracked);
    expect(alive(escapee)).toBe(false);
    expect(reaped.join(" ")).toContain(String(escapee));
  }, 20_000);

  it("says nothing when there was nothing to say", async () => {
    const { root, escapee } = await startTree();
    const tracked = watch(root.pid!, "test");
    await tickForTest();
    root.kill("SIGKILL");
    process.kill(escapee, "SIGKILL");
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(await reap(tracked)).toEqual([]);
  }, 20_000);

  it("stops watching, so the same handle cannot reap twice", async () => {
    const { root } = await startTree();
    const tracked = watch(root.pid!, "test");
    await reap(tracked);
    expect(watchedForTest(tracked)).toBeNull();
    expect(await reap(tracked)).toEqual([]);
  }, 20_000);

  it("reaps a second root added to the same record", async () => {
    const first = await startTree();
    const tracked = watch(first.root.pid!, "test");
    await tickForTest();
    first.root.kill("SIGKILL");

    const second = await startTree();
    watchAgain(tracked, second.root.pid!);
    await tickForTest();

    await reap(tracked);
    expect(alive(first.escapee)).toBe(false);
    expect(alive(second.escapee)).toBe(false);
  }, 30_000);
});

describe("the claimed working directory", () => {
  it("reaps a process that was never a descendant, on its cwd alone", async () => {
    // No root worth walking and no tick: the only thing connecting this
    // process to the watch is where it is working — which is the case a
    // `nohup … &` leaves behind, and the one lineage cannot reach.
    const marker = `afk113-${process.pid}-${Date.now()}`;
    const dir = mkdtempSync(join(tmpdir(), "afk113-")) + `/${marker}/work`;
    mkdirSync(dir, { recursive: true });
    const detached = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      cwd: dir,
      detached: true,
      stdio: "ignore",
    });
    detached.unref();
    strays.push(detached.pid!);

    const tracked = watch(idleRoot().pid!, "test");
    claimSession(tracked, { cliSessionId: marker });
    const reaped = await reap(tracked);
    expect(alive(detached.pid!)).toBe(false);
    expect(reaped.join(" ")).toContain(String(detached.pid));
  }, 20_000);

  it("leaves everything outside it alone", async () => {
    const outside = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      cwd: tmpdir(),
      detached: true,
      stdio: "ignore",
    });
    outside.unref();
    strays.push(outside.pid!);
    const tracked = watch(idleRoot().pid!, "test");
    claimSession(tracked, { sessionId: `afk113-nothing-is-here-${process.pid}`, cliSessionId: `afk2769-nor-here-${process.pid}` });
    await reap(tracked);
    expect(alive(outside.pid!)).toBe(true);
  }, 20_000);

  it("reaps what a session left running with `&` in its $AFK_SCRATCH, named by afk's id and not the CLI's (AFK-2769)", async () => {
    // A Bash call's shell, as the CLI runs it: it starts a server with `&`
    // in the session's scratch and exits at once, so no walk sees the server
    // beneath anything. Only afk's session id is in the path.
    const sessionId = randomUUID();
    const { AFK_SCRATCH } = scratchEnv(sessionId);
    const shell = spawn("/bin/sh", ["-c", 'cd "$AFK_SCRATCH" && sleep 300 >/dev/null 2>&1 & echo $!'], {
      cwd: tmpdir(),
      env: { ...process.env, AFK_SCRATCH },
      detached: true,
      stdio: ["ignore", "pipe", "ignore"],
    });
    const server = await new Promise<number>((resolve, reject) => {
      shell.stdout!.once("data", (c: Buffer) => resolve(Number(c.toString().trim())));
      shell.once("error", reject);
    });
    strays.push(server);
    await new Promise((resolve) => (shell.exitCode !== null ? resolve(null) : shell.once("exit", resolve)));
    expect(alive(server)).toBe(true);

    const tracked = watch(idleRoot().pid!, "test");
    claimSession(tracked, { sessionId, cliSessionId: randomUUID() });
    const reaped = await reap(tracked);
    expect(alive(server)).toBe(false);
    expect(reaped.join(" ")).toContain(String(server));
  }, 20_000);
});
