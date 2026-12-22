import * as real from "node:child_process";
import { spawn } from "node:child_process";
import { promisify } from "node:util";
import { afterAll, describe, expect, it } from "vitest";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { CHILD_NICE, CHRT, idleCommand, lowerChild, niceDeps, type NiceDeps } from "./child-nice";
import { relayingExecFile, relayStatus, startRelay, stopRelay } from "./exec-relay";
import { countSpawnHolds } from "./spawn-holds";

/**
 * A node child that starts libuv's pool, then prints the nice of each of its
 * threads, read from its own /proc, as a JSON list.
 */
const SCRIPT = String.raw`
const fs = require("node:fs");
const nices = () => fs.readdirSync("/proc/self/task").map((t) => { const l = fs.readFileSync("/proc/self/task/" + t + "/stat", "utf8"); return Number(l.slice(l.lastIndexOf(")") + 2).split(" ")[16]); });
require("node:crypto").pbkdf2("a", "b", 1e4, 32, "sha256", () => setTimeout(() => {
  process.stdout.write(JSON.stringify(nices()));
}, 200));
`;

const out = (child: real.ChildProcess) =>
  new Promise<string>((resolve, reject) => {
    let text = "";
    child.stdout!.setEncoding("utf8").on("data", (c: string) => (text += c));
    child.on("error", reject);
    child.on("close", () => resolve(text));
  });

describe("a child of the server's runs below its thread (AFK-13692)", () => {
  afterAll(() => stopRelay());

  it.runIf(process.platform === "linux")("lowers every thread of a spawned node child, those it started before and after", async () => {
    countSpawnHolds();
    const nices: number[] = JSON.parse(await out(spawn(process.execPath, ["-e", SCRIPT], { stdio: ["ignore", "pipe", "inherit"] })));
    // The main thread, V8's workers, libuv's pool and the rest: a node child is never one thread.
    expect(nices.length).toBeGreaterThan(4);
    expect(nices.every((n) => n === CHILD_NICE)).toBe(true);
  });

  it.runIf(process.platform === "linux")("lowers every thread of a command the exec relay runs, which inherits the relay's", async () => {
    const relayed = relayingExecFile(real);
    startRelay();
    const by = Date.now() + 5_000;
    while (!relayStatus().ready && Date.now() < by) await new Promise((r) => setTimeout(r, 10));
    expect(relayStatus().ready).toBe(true);
    const { stdout } = await promisify(relayed)(process.execPath, ["-e", SCRIPT]);
    const nices: number[] = JSON.parse(stdout);
    expect(nices.length).toBeGreaterThan(4);
    expect(nices.every((n) => n === CHILD_NICE)).toBe(true);
  });

  it.runIf(process.platform === "linux" && existsSync(CHRT))("runs an idle command at SCHED_IDLE, which its children inherit", async () => {
    // Field 41 of a stat line is the scheduling policy: 5 is SCHED_IDLE, 0 the ordinary one.
    const policy = "awk '{print $41}' /proc/self/stat; sh -c \"awk '{print \\$41}' /proc/self/stat\"";
    const idle = idleCommand("sh", ["-c", policy]);
    expect(await out(spawn(idle.command, idle.args, { cwd: tmpdir(), stdio: ["ignore", "pipe", "inherit"] }))).toBe("5\n5\n");
    expect(await out(spawn("sh", ["-c", policy], { cwd: tmpdir(), stdio: ["ignore", "pipe", "inherit"] }))).toBe("0\n0\n");
  });

  it("leaves an idle command as it is off Linux, or where the image has no chrt", () => {
    expect(idleCommand("git", ["grep", "-e", "x"], { platform: "linux", exists: () => true })).toEqual({ command: CHRT, args: ["--idle", "0", "git", "grep", "-e", "x"] });
    expect(idleCommand("git", ["grep"], { platform: "linux", exists: () => false })).toEqual({ command: "git", args: ["grep"] });
    expect(idleCommand("git", ["grep"], { platform: "darwin", exists: () => true })).toEqual({ command: "git", args: ["grep"] });
  });

  it("lowers the main thread first, reads the threads again until none is new, and never throws", () => {
    const set: number[] = [];
    const reads = [[7, 8], [7, 8, 9], [7, 8, 9], [7, 8, 9, 10]];
    const deps: NiceDeps = {
      platform: "linux",
      setPriority: (tid, priority) => {
        expect(priority).toBe(CHILD_NICE);
        if (tid === 8) throw Object.assign(new Error("gone"), { code: "ESRCH" });
        set.push(tid);
      },
      threads: () => reads.shift() ?? [],
    };
    expect(lowerChild(7, deps)).toBe(2);
    expect(set).toEqual([7, 9]);
    expect(reads).toHaveLength(1);
  });

  it("does nothing on macOS, where the clamp is taskpolicy's, or for a child with no pid", () => {
    const deps: NiceDeps = { platform: "darwin", setPriority: () => expect.unreachable(), threads: () => expect.unreachable() };
    expect(lowerChild(7, deps)).toBe(0);
    expect(lowerChild(undefined, niceDeps)).toBe(0);
  });
});
