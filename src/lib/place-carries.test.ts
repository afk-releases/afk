import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

/*
 * AFK-8873. `carriesCommit` asks each checkout whether a tier's commit
 * carries an awaited one, fetching where the checkout lacks one. A
 * checkout fetches once a round however many waits name commits it lacks,
 * on real git: a bare origin, a clone of it, and a `git` shim first on PATH
 * that logs each fetch and runs the real git.
 */
const root = mkdtempSync(path.join(tmpdir(), "afk-place-carries-"));
const realGit = execFileSync("sh", ["-c", "command -v git"], { cwd: tmpdir(), encoding: "utf8" }).trim();
const shimDir = path.join(root, "bin");
const fetchLog = path.join(root, "fetches.log");
execFileSync("mkdir", ["-p", shimDir], { cwd: tmpdir() });
writeFileSync(path.join(shimDir, "git"), `#!/bin/sh\ncase " $* " in *" fetch "*) echo "$*" >> "${fetchLog}";; esac\nexec "${realGit}" "$@"\n`);
chmodSync(path.join(shimDir, "git"), 0o755);
const savedPath = process.env.PATH;
process.env.PATH = `${shimDir}:${savedPath}`;
afterAll(() => {
  process.env.PATH = savedPath;
  vi.useRealTimers();
});

const git = (cwd: string, ...args: string[]) => execFileSync(realGit, ["-c", "user.email=a@b", "-c", "user.name=a", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

const origin = path.join(root, "origin.git");
const pusher = path.join(root, "pusher");
const checkout = path.join(root, "checkout");
git(root, "init", "-q", "--bare", "-b", "main", origin);
git(root, "clone", "-q", origin, pusher);
git(pusher, "commit", "-q", "--allow-empty", "-m", "first");
git(pusher, "push", "-q", "origin", "HEAD:main");
git(root, "clone", "-q", origin, checkout);
const running = git(checkout, "rev-parse", "HEAD");

/** A commit pushed to the origin that the checkout has not fetched. */
function pushed(message: string): string {
  git(pusher, "commit", "-q", "--allow-empty", "-m", message);
  git(pusher, "push", "-q", "origin", "HEAD:main");
  return git(pusher, "rev-parse", "HEAD");
}

const fetchCount = () => {
  try {
    return readFileSync(fetchLog, "utf8").split("\n").filter(Boolean).length;
  } catch {
    return 0;
  }
};

/** A full sha no repo holds: the tier stand-in's waits name such commits. */
const unknown = (i: number) => i.toString(16).padStart(40, "e");

async function load() {
  return await import("./place-carries");
}

let now = Date.parse("2026-11-21T20:00:00Z");

beforeEach(() => {
  delete (globalThis as { __afkCheckoutFetches?: unknown }).__afkCheckoutFetches;
  vi.resetModules();
  writeFileSync(fetchLog, "");
  now += 10 * 60_000;
  vi.useFakeTimers({ toFake: ["Date"], now });
});

describe("carriesCommit's fetch", () => {
  it("costs one fetch for a round of 29 waits on commits no checkout holds", async () => {
    const { carriesCommit } = await load();
    for (let i = 1; i <= 29; i++) expect(await carriesCommit(running, unknown(i), [checkout])).toBe(false);
    expect(fetchCount()).toBe(1);
  });

  it("shares one fetch between two asks at once", async () => {
    const { carriesCommit } = await load();
    const a = pushed("asked at once");
    expect(await Promise.all([carriesCommit(a, running, [checkout]), carriesCommit(running, unknown(1), [checkout])])).toEqual([true, false]);
    expect(fetchCount()).toBe(1);
  });

  it("shares the fetch across two copies of the module, as two bundles load it", async () => {
    const first = await load();
    expect(await first.carriesCommit(running, unknown(1), [checkout])).toBe(false);
    vi.resetModules();
    const second = await load();
    expect(second).not.toBe(first);
    expect(await second.carriesCommit(running, unknown(2), [checkout])).toBe(false);
    expect(fetchCount()).toBe(1);
  });

  it("finds a commit pushed after the fetch only once the fetch no longer stands", async () => {
    const { carriesCommit, FETCH_STANDS_MS } = await load();
    expect(await carriesCommit(running, unknown(1), [checkout])).toBe(false);
    const later = pushed("pushed after the fetch");
    vi.setSystemTime(Date.now() + FETCH_STANDS_MS - 1_000);
    expect(await carriesCommit(later, running, [checkout])).toBe(false);
    expect(fetchCount()).toBe(1);
    vi.setSystemTime(Date.now() + 2_000);
    expect(await carriesCommit(later, running, [checkout])).toBe(true);
    expect(fetchCount()).toBe(2);
  });

  it("counts a failed fetch as the round's", async () => {
    const { carriesCommit } = await load();
    const lone = path.join(root, `lone-${now}`);
    git(root, "init", "-q", "-b", "main", lone);
    git(lone, "commit", "-q", "--allow-empty", "-m", "no remote");
    const head = git(lone, "rev-parse", "HEAD");
    for (let i = 1; i <= 3; i++) expect(await carriesCommit(head, unknown(i), [lone])).toBe(false);
    expect(fetchCount()).toBe(1);
  });

  it("leaves a FETCH_HEAD written before it as it stood", async () => {
    const { carriesCommit } = await load();
    const own = path.join(root, `own-${now}`);
    git(root, "clone", "-q", origin, own);
    git(own, "fetch", "-q", "origin", "main");
    const before = readFileSync(path.join(own, ".git", "FETCH_HEAD"), "utf8");
    pushed("pushed after the clone's own fetch");
    expect(await carriesCommit(running, unknown(1), [own])).toBe(false);
    expect(fetchCount()).toBe(1);
    expect(readFileSync(path.join(own, ".git", "FETCH_HEAD"), "utf8")).toBe(before);
  });
});
