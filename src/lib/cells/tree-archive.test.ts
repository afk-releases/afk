import type { ChildProcess } from "node:child_process";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { gunzipSync } from "node:zlib";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/** Each child treeArchive spawns, so a test can see how many ran and whether one is gone. */
const children: ChildProcess[] = [];
/** A shell script git's archive is swapped for while set, to fail or stall it part way. */
const stand: { in: string | null } = { in: null };
vi.mock("node:child_process", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:child_process")>();
  return {
    ...real,
    spawn: (...args: Parameters<typeof real.spawn>) => {
      const child = stand.in ? real.spawn("sh", ["-c", stand.in], args[2] as never) : real.spawn(...args);
      children.push(child);
      return child;
    },
  };
});

const { offerTree, startTreeArchive, treeArchive, withArchives, withdrawTree } = await import("./checks");
const { gitChildren } = await import("../git-children");
const { log } = await import("../log");

const whole = (s: ReadableStream<Uint8Array>) => new Response(s).arrayBuffer().then((b) => Buffer.from(b));
const gone = (child: ChildProcess) => vi.waitFor(() => expect(child.exitCode !== null || child.signalCode !== null).toBe(true), { timeout: 5_000 });
/** This process's directory of archives, once its first archive has made it. */
const dir = () => (globalThis as unknown as { __afkCellArchiveDir: string }).__afkCellArchiveDir;

/** A commit's tree streamed to cell agents (AFK-4446), from a repo far past a pipe's buffer, archived once for every ask (AFK-9651). */
describe("a tree archive", () => {
  const repo = mkdtempSync(path.join(tmpdir(), "tree-archive-"));
  const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { cwd: repo, encoding: "utf8" }).trim();
  execFileSync("git", ["init", "-q", "-b", "main", repo], { cwd: repo });
  writeFileSync(path.join(repo, "blob"), randomBytes(8 << 20));
  writeFileSync(path.join(repo, "small"), "hello\n");
  git("add", ".");
  git("-c", "user.email=a@b", "-c", "user.name=a", "commit", "-q", "-m", "big");
  const sha = git("rev-parse", "main");
  afterAll(() => rmSync(repo, { recursive: true, force: true }));

  const thrown: unknown[] = [];
  const onThrow = (e: unknown) => thrown.push(e);
  const tokens: string[] = [];
  const offer = () => {
    const t = offerTree("cell-1", repo, sha);
    tokens.push(t);
    return t;
  };
  beforeEach(() => {
    thrown.length = 0;
    children.length = 0;
    stand.in = null;
    process.on("uncaughtException", onThrow);
  });
  afterEach(async () => {
    process.off("uncaughtException", onThrow);
    for (const t of tokens.splice(0)) withdrawTree(t);
    await Promise.all(children.map(gone));
    expect(gitChildren()).toBe(0);
  });

  const listed = (tar: Buffer) => execFileSync("tar", ["-t"], { cwd: tmpdir(), input: tar, encoding: "utf8" }).trim().split("\n").sort();
  /**
   * Two archives of the tree hold the same files, byte for byte, though not
   * the same tar: git stamps a tree's archive with the second it starts, so
   * two started a second apart differ in every entry's mtime (AFK-13529).
   */
  const sameFiles = (a: Buffer, b: Buffer) => {
    expect(listed(a)).toEqual(listed(b));
    for (const name of listed(a)) {
      const file = (tar: Buffer) => execFileSync("tar", ["-xO", name], { cwd: tmpdir(), input: tar, maxBuffer: 16 << 20 });
      expect(file(a).equals(file(b)), name).toBe(true);
    }
  };

  it("streams whole when nobody cancels it", async () => {
    offer();
    const tar = await whole(treeArchive(repo, sha));
    expect(listed(tar)).toEqual(["blob", "small"]);
    const blob = execFileSync("tar", ["-xO", "blob"], { cwd: tmpdir(), input: tar, maxBuffer: 16 << 20 });
    expect(blob.length).toBe(8 << 20);
  });

  it("asked by many pods at once, runs one git, counted while it runs, and gives each the whole tar", async () => {
    offer();
    offer();
    const asks = Array.from({ length: 12 }, () => treeArchive(repo, sha));
    expect(children).toHaveLength(1);
    expect(gitChildren()).toBe(1);
    const tars = await Promise.all(asks.map(whole));
    // A pod that asks once the archive is whole reads the same file.
    tars.push(await whole(treeArchive(repo, sha)));
    expect(children).toHaveLength(1);
    const first = tars[0];
    expect(listed(first)).toEqual(["blob", "small"]);
    for (const t of tars) expect(t.equals(first)).toBe(true);
    await gone(children[0]);
    expect(gitChildren()).toBe(0);
  });

  it("errors where git can't archive the commit, rather than read as an empty tar, naming git's reason and logging it (AFK-4722), and the next ask archives afresh", async () => {
    const warned = vi.spyOn(log, "warn").mockImplementation(() => {});
    const bad = "0".repeat(40);
    const t = offerTree("cell-1", repo, bad);
    tokens.push(t);
    try {
      await expect(whole(treeArchive(repo, bad))).rejects.toThrow(/^git archive exited 128: fatal: not a valid object name: 0{40}/);
      expect(warned).toHaveBeenCalledWith("cells", expect.stringMatching(/^the tree of 000000000000 was cut: git archive exited 128: fatal: /));
      await expect(whole(treeArchive(repo, bad))).rejects.toThrow(/^git archive exited 128/);
      expect(children).toHaveLength(2);
    } finally {
      warned.mockRestore();
    }
  });

  it("failed by git mid-archive, errors every reader still following with git's reason, and the next ask spawns afresh", async () => {
    offer();
    stand.in = "head -c 3000000 /dev/zero; sleep 0.3; echo 'fatal: disk gone' >&2; exit 3";
    const readers = [treeArchive(repo, sha).getReader(), treeArchive(repo, sha).getReader()];
    expect((await readers[0].read()).done).toBe(false);
    const drain = async (r: ReadableStreamDefaultReader<Uint8Array>) => {
      for (;;) if ((await r.read()).done) return;
    };
    for (const r of readers) await expect(drain(r)).rejects.toThrow("git archive exited 3: fatal: disk gone");
    stand.in = null;
    expect(listed(await whole(treeArchive(repo, sha)))).toEqual(["blob", "small"]);
    expect(children).toHaveLength(2);
  });

  it("cancelled by one reader mid-file, flowing or paused, ends only that read: git runs on and the others get the whole tar", async () => {
    offer();
    const flowing = treeArchive(repo, sha).getReader();
    const paused = treeArchive(repo, sha).getReader();
    const others = [treeArchive(repo, sha), treeArchive(repo, sha)];
    expect((await flowing.read()).done).toBe(false);
    expect((await paused.read()).done).toBe(false);
    await flowing.cancel();
    const tars = await Promise.all(others.map(whole));
    await paused.cancel();
    expect(children).toHaveLength(1);
    expect(children[0].signalCode).toBeNull();
    for (const t of tars) expect(listed(t)).toEqual(["blob", "small"]);
    await new Promise((r) => setTimeout(r, 300));
    expect(thrown).toEqual([]);
  });

  it("stops git and removes its file only at the last withdraw of the tree's tokens", async () => {
    const [a, b] = [offer(), offer()];
    stand.in = "head -c 2000000 /dev/zero; exec sleep 30";
    const reader = treeArchive(repo, sha).getReader();
    expect((await reader.read()).done).toBe(false);
    const [child] = children;
    expect(readdirSync(dir())).toHaveLength(1);
    withdrawTree(a);
    await new Promise((r) => setTimeout(r, 100));
    expect(child.exitCode === null && child.signalCode === null).toBe(true);
    withdrawTree(b);
    await gone(child);
    expect(readdirSync(dir())).toEqual([]);
    const drain = async () => {
      for (;;) if ((await reader.read()).done) return;
    };
    await expect(drain()).rejects.toThrow("the tree's offer ended before its archive did");
    expect(thrown).toEqual([]);
  });

  it("removes a whole archive's file once no offer names its tree, while a reader already on it reads on", async () => {
    const t = offer();
    const tar = await whole(treeArchive(repo, sha));
    const reader = treeArchive(repo, sha);
    const files = readdirSync(dir());
    expect(files).toHaveLength(1);
    withdrawTree(t);
    expect(existsSync(path.join(dir(), files[0]))).toBe(false);
    expect((await whole(reader)).equals(tar)).toBe(true);
  });

  it("asked gzipped (AFK-13362), gives the same files gzipped from an archive of its own, started only by the first gzip ask", async () => {
    offer();
    const tar = await whole(treeArchive(repo, sha));
    expect(children).toHaveLength(1);
    const asks = Array.from({ length: 3 }, () => treeArchive(repo, sha, "gzip"));
    expect(children).toHaveLength(2);
    const gzips = await Promise.all(asks.map(whole));
    for (const g of gzips) {
      expect(g.subarray(0, 2).toString("hex")).toBe("1f8b");
      sameFiles(gunzipSync(g), tar);
    }
    expect((await whole(treeArchive(repo, sha))).equals(tar)).toBe(true);
    expect(children).toHaveLength(2);
    expect(readdirSync(dir()).map((f) => f.replace(/^[0-9a-f]+/, "")).sort()).toEqual([".tar", ".tar.gz"]);
  });

  it("says when git started and ended each archive of a run's trees, and its bytes, only while an offer keeps it (AFK-14220)", async () => {
    const t = offer();
    const times = { podAt: "2026-11-01T10:00:00Z", steps: [] };
    const read = () => withArchives(times, "cell-1", t, [{ name: "other", tree: "not-offered" }]);
    // Nothing asked yet: no archive, so the times as they were.
    expect(read()).toBe(times);
    const before = Date.now();
    const reading = treeArchive(repo, sha, "gzip");
    const running = read().archives!;
    expect(running).toEqual([{ of: "tree", packing: "gzip", startedAt: expect.any(String), endedAt: null, bytes: expect.any(Number) }]);
    const gz = await whole(reading);
    const after = Date.now();
    const [done] = read().archives!;
    expect(done).toEqual({ of: "tree", packing: "gzip", startedAt: running[0].startedAt, endedAt: expect.any(String), bytes: gz.length });
    expect(Date.parse(done.startedAt)).toBeGreaterThanOrEqual(before);
    expect(Date.parse(done.startedAt)).toBeLessThanOrEqual(Date.parse(done.endedAt!));
    expect(Date.parse(done.endedAt!)).toBeLessThanOrEqual(after);
    // The plain tar beside it, once asked, is its own; a repo mounted from the same tree is named for its mount.
    const tar = await whole(treeArchive(repo, sha));
    expect(read().archives!.map((a) => [a.of, a.packing, a.bytes])).toEqual([["tree", "gzip", gz.length], ["tree", "tar", tar.length]]);
    expect(withArchives(times, "cell-1", t, [{ name: "same", tree: t }]).archives!.map((a) => a.of)).toEqual(["tree", "tree", "repos/same", "repos/same"]);
    // Another cell is offered none of it, and once its offer goes, its archives go with it.
    expect(withArchives(times, "cell-2", t, [])).toBe(times);
    withdrawTree(t);
    expect(read()).toBe(times);
  });

  it("started at the offer (AFK-14359), runs one git before any ask, which every later ask and start reads rather than archiving again", async () => {
    const t = offer();
    const before = Date.now();
    startTreeArchive(repo, sha, "gzip");
    expect(children).toHaveLength(1);
    expect(withArchives({ podAt: "2026-11-01T10:00:00Z", steps: [] }, "cell-1", t, []).archives).toEqual([{ of: "tree", packing: "gzip", startedAt: expect.any(String), endedAt: null, bytes: expect.any(Number) }]);
    startTreeArchive(repo, sha, "gzip");
    const gzips = await Promise.all([whole(treeArchive(repo, sha, "gzip")), whole(treeArchive(repo, sha, "gzip"))]);
    startTreeArchive(repo, sha, "gzip");
    expect(children).toHaveLength(1);
    expect(gzips[1].equals(gzips[0])).toBe(true);
    sameFiles(gunzipSync(gzips[0]), await whole(treeArchive(repo, sha)));
    const [a] = withArchives({ podAt: "2026-11-01T10:00:00Z", steps: [] }, "cell-1", t, []).archives!;
    expect(Date.parse(a.startedAt)).toBeGreaterThanOrEqual(before);
    expect(a.bytes).toBe(gzips[0].length);
  });

  it("started at the offer where git fails, logs it and throws nothing, and the pod's ask archives afresh", async () => {
    offer();
    // The hub's log, where the reason is kept.
    const lines: string[] = [];
    const warned = vi.spyOn(log, "warn").mockImplementation((_tag, line) => void lines.push(String(line)));
    stand.in = "echo 'fatal: disk gone' >&2; exit 3";
    try {
      expect(() => startTreeArchive(repo, sha, "gzip")).not.toThrow();
      await vi.waitFor(() => expect(lines).toEqual(["the tree of " + sha.slice(0, 12) + " was cut: git archive exited 3: fatal: disk gone"]));
    } finally {
      warned.mockRestore();
      stand.in = null;
    }
    sameFiles(gunzipSync(await whole(treeArchive(repo, sha, "gzip"))), await whole(treeArchive(repo, sha)));
    expect(children).toHaveLength(3);
  });

  it("started at the offer where its file can't be made, logs why, throws nothing and keeps no archive, so the pod's ask starts one", async () => {
    const t = offer();
    const g = globalThis as unknown as { __afkCellArchiveDir: string };
    // The directory made by an earlier archive, swapped for one that doesn't exist.
    await whole(treeArchive(repo, sha));
    const real = g.__afkCellArchiveDir;
    g.__afkCellArchiveDir = path.join(real, "gone", "deeper");
    const lines: string[] = [];
    const warned = vi.spyOn(log, "warn").mockImplementation((_tag, line) => void lines.push(String(line)));
    try {
      expect(() => startTreeArchive(repo, sha, "gzip")).not.toThrow();
      expect(lines).toEqual([expect.stringMatching(new RegExp("^the tree of " + sha.slice(0, 12) + " could not be archived ahead of its pods: ENOENT"))]);
    } finally {
      warned.mockRestore();
      g.__afkCellArchiveDir = real;
    }
    expect(children).toHaveLength(1);
    expect(withArchives({ podAt: "2026-11-01T10:00:00Z", steps: [] }, "cell-1", t, []).archives!.map((a) => a.packing)).toEqual(["tar"]);
    sameFiles(gunzipSync(await whole(treeArchive(repo, sha, "gzip"))), await whole(treeArchive(repo, sha)));
    expect(children).toHaveLength(2);
  });

  it("failed by git while gzipping, errors only the gzip's readers, and only the last withdraw removes both archives", async () => {
    const [t, other] = [offer(), offer()];
    const plain = treeArchive(repo, sha);
    stand.in = "head -c 100 /dev/zero; echo 'fatal: gzip gone' >&2; exit 3";
    const warned = vi.spyOn(log, "warn").mockImplementation(() => {});
    try {
      await expect(whole(treeArchive(repo, sha, "gzip"))).rejects.toThrow("git archive exited 3: fatal: gzip gone");
    } finally {
      warned.mockRestore();
    }
    stand.in = null;
    expect(listed(await whole(plain))).toEqual(["blob", "small"]);
    sameFiles(gunzipSync(await whole(treeArchive(repo, sha, "gzip"))), await whole(treeArchive(repo, sha)));
    expect(readdirSync(dir())).toHaveLength(2);
    withdrawTree(other);
    expect(readdirSync(dir())).toHaveLength(2);
    withdrawTree(t);
    expect(readdirSync(dir())).toEqual([]);
  });
});

/**
 * The tree route and the lander load checks.ts in separate bundles (2.15):
 * a second copy finds the first's archive, and its first use clears no file
 * the first is serving.
 */
describe("two copies of the archives", () => {
  const repo = mkdtempSync(path.join(tmpdir(), "tree-archive-two-"));
  execFileSync("git", ["init", "-q", "-b", "main", repo], { cwd: repo });
  writeFileSync(path.join(repo, "small"), "hello\n");
  execFileSync("git", ["-C", repo, "add", "."], { cwd: repo });
  execFileSync("git", ["-C", repo, "-c", "user.email=a@b", "-c", "user.name=a", "commit", "-q", "-m", "one"], { cwd: repo });
  const sha = execFileSync("git", ["-C", repo, "rev-parse", "main"], { cwd: repo, encoding: "utf8" }).trim();
  afterAll(() => rmSync(repo, { recursive: true, force: true }));

  it("are one map and one directory, whichever copy asks", async () => {
    children.length = 0;
    vi.resetModules();
    const route = await import("./checks");
    vi.resetModules();
    const lander = await import("./checks");
    expect(lander.treeArchive).not.toBe(route.treeArchive);
    const t = lander.offerTree("cell-1", repo, sha);
    const first = await whole(route.treeArchive(repo, sha));
    const second = await whole(lander.treeArchive(repo, sha));
    expect(second.equals(first)).toBe(true);
    expect(children).toHaveLength(1);
    expect(readdirSync(dir())).toHaveLength(1);
    route.withdrawTree(t);
    expect(readdirSync(dir())).toEqual([]);
  });
});
