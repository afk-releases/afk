import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import setup, { alive, sweepRunDirs } from "./test-global-tmp";

const before = process.env.TMPDIR;
const made: string[] = [];
afterEach(() => {
  if (before === undefined) delete process.env.TMPDIR;
  else process.env.TMPDIR = before;
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function base(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "run-dirs-"));
  made.push(dir);
  return dir;
}

/** A pid that was a process and has been reaped: a child that ran and exited. */
const deadPid = (): number => Number(spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], { encoding: "utf8" }).stdout);

describe("the suite's run directory (AFK-9069)", () => {
  it("counts this process live, a reaped child dead, and a pid it may not signal live", () => {
    expect(alive(process.pid)).toBe(true);
    expect(alive(deadPid())).toBe(false);
    // pid 1 is another user's in a container run as non-root, and ours as root: live either way.
    expect(alive(1)).toBe(true);
  });

  it("removes a dead run's directory, keeps its own, a live run's and every other name", () => {
    const dir = base();
    const dead = deadPid();
    for (const name of [`afk-vt-${dead}-AbC123`, `afk-vt-${process.pid}-own000`, "afk-vt-1-live00", `afk-vt-${dead}-toolong1`, "afk-pglite-xyz", "tsx-1000", "afk-test-git"]) mkdirSync(path.join(dir, name));
    expect(sweepRunDirs(dir)).toEqual([`afk-vt-${dead}-AbC123`]);
    expect(readdirSync(dir).sort()).toEqual(["afk-pglite-xyz", "afk-test-git", `afk-vt-${dead}-toolong1`, "afk-vt-1-live00", `afk-vt-${process.pid}-own000`, "tsx-1000"].sort());
  });

  it("points TMPDIR at a directory of the run's own, then removes it and puts TMPDIR back", () => {
    const dir = base();
    process.env.TMPDIR = dir;
    const done = setup();
    const own = process.env.TMPDIR!;
    expect(path.dirname(own)).toBe(dir);
    expect(path.basename(own)).toMatch(new RegExp(`^afk-vt-${process.pid}-[A-Za-z0-9]{6}$`));
    expect(tmpdir()).toBe(own);
    // Open to every user, as a tmpdir is: a suite run as root drops some children to nobody.
    expect(statSync(own).mode & 0o7777).toBe(0o1777);
    mkdirSync(path.join(tmpdir(), "left-by-a-test"));
    done();
    expect(existsSync(own)).toBe(false);
    expect(process.env.TMPDIR).toBe(dir);
  });

  it("serves every project of a run from the one directory, which only the first project's teardown removes", () => {
    const dir = base();
    process.env.TMPDIR = dir;
    const first = setup();
    const own = process.env.TMPDIR!;
    const second = setup();
    expect(process.env.TMPDIR).toBe(own);
    second();
    expect(existsSync(own)).toBe(true);
    first();
    expect(existsSync(own)).toBe(false);
    expect(readdirSync(dir)).toEqual([]);
  });

  it("removes a killed run's directory at the next run's setup", () => {
    const dir = base();
    process.env.TMPDIR = dir;
    const killed = path.join(dir, `afk-vt-${deadPid()}-Kill3d`);
    mkdirSync(path.join(killed, "afk-pglite-abc"), { recursive: true });
    const done = setup();
    expect(existsSync(killed)).toBe(false);
    done();
    expect(readdirSync(dir)).toEqual([]);
  });
});
