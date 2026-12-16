import { describe, expect, it, vi } from "vitest";

type Call = "access" | "readFile" | "writeFile" | "stat" | "rename" | "lstat";

/**
 * One fs/promises call a test holds, as a new leader's cold shared volume
 * would (AFK-14252): the first call of that name whose path matches, held
 * before it runs, or once it has run where `after` says so. The rest pass.
 */
const slow = vi.hoisted(() => ({
  hold: null as null | { call: Call; match: (file: string) => boolean; after: boolean; entered: () => void; release: Promise<void> },
  /** A call that fails, as a full or broken volume would. */
  fail: null as null | { call: Call; match: (file: string) => boolean },
}));
vi.mock("node:fs/promises", async (actual) => {
  const real = await actual<typeof import("node:fs/promises")>();
  const wrap = <F extends (...args: never[]) => Promise<unknown>>(call: Call, fn: F): F =>
    (async (...args: Parameters<F>) => {
      if (slow.fail?.call === call && slow.fail.match(String(args[0]))) throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
      const hold = slow.hold?.call === call ? slow.hold : null;
      if (!hold?.match(String(args[0]))) return await fn(...args);
      slow.hold = null;
      const done = hold.after ? await fn(...args) : undefined;
      hold.entered();
      await hold.release;
      return hold.after ? done : await fn(...args);
    }) as F;
  const held = {
    access: wrap("access", real.access),
    readFile: wrap("readFile", real.readFile),
    writeFile: wrap("writeFile", real.writeFile),
    stat: wrap("stat", real.stat),
    rename: wrap("rename", real.rename),
    lstat: wrap("lstat", real.lstat),
  };
  return { ...real, ...held, default: { ...real, ...held } };
});

const { execFileSync } = await import("node:child_process");
const { existsSync, mkdtempSync, readdirSync, writeFileSync } = await import("node:fs");
const { tmpdir } = await import("node:os");
const path = await import("node:path");
const { keepCompact, MOST_PACKS, moveBare, packCount, prepareBare, Slots } = await import("./git-remote");
const { bareRepoPath } = await import("./git-remote");
const { fetchMirror, giveUpMirrorMarks, readMirrorState } = await import("./mirror");
const { gitUpstream } = await import("./git-upstream");
const { SECRETS_DIR } = await import("./repo-path");

const scratch = mkdtempSync(path.join(tmpdir(), "afk-bare-slow-"));
const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.email=a@b", "-c", "user.name=a", ...args], { cwd, encoding: "utf8" }).trim();

/** Holds one call until `release`; `entered` settles once it is held. */
function holdVolume(call: Call, match: (file: string) => boolean = () => true, after = false) {
  let release!: () => void;
  let inside = 0;
  const entered = new Promise<void>((resolve) => {
    slow.hold = { call, match, after, entered: () => (inside++, resolve()), release: new Promise<void>((r) => (release = r)) };
  });
  return { entered, inside: () => inside, release: () => ((slow.hold = null), release()) };
}

/** Whether a timer set now fires before `settled` turns true: the thread is free while the call waits. */
const timerFires = (settled: () => boolean) => new Promise<boolean>((resolve) => setTimeout(() => resolve(!settled()), 0));

/** A fresh directory for a case, so a retry builds its world again. */
const caseDir = (name: string) => mkdtempSync(path.join(scratch, `${name}-`));

function checkoutOf(root: string, commits = 1): string {
  const checkout = path.join(root, "checkout");
  execFileSync("git", ["init", "-q", "-b", "main", checkout], { cwd: scratch });
  for (let i = 0; i < commits; i++) git(checkout, "commit", "-q", "--allow-empty", "-m", `c${i}`);
  return checkout;
}

/** A bare holding `packs` packs, one a fetch. */
function fragmented(name: string, packs: number): { bare: string; checkout: string } {
  const root = caseDir(name);
  const checkout = checkoutOf(root, 0);
  const bare = path.join(root, "git", "p", `${name}.git`);
  execFileSync("git", ["init", "-q", "--bare", bare], { cwd: scratch });
  git(bare, "config", "transfer.unpackLimit", "1");
  git(bare, "config", "gc.auto", "0");
  for (let i = 0; i < packs; i++) {
    writeFileSync(path.join(checkout, `f${i}`), `${i}\n`);
    git(checkout, "add", ".");
    git(checkout, "commit", "-q", "-m", `c${i}`);
    git(bare, "fetch", "-q", checkout, "+main:main");
  }
  git(bare, "symbolic-ref", "HEAD", "refs/heads/main");
  return { bare, checkout };
}

describe("prepareBare on a slow volume (AFK-14252)", () => {
  it("parks on a held look for the bare's HEAD, leaving the thread free, and makes the bare once it answers", async () => {
    const root = caseDir("fresh");
    const checkout = checkoutOf(root);
    const bare = path.join(root, "git", "p", "fresh.git");
    const volume = holdVolume("access", (f) => f === path.join(bare, "HEAD"));
    let settled = false;
    const call = prepareBare(bare, checkout).then(() => (settled = true));
    await Promise.race([volume.entered, call]);
    expect(volume.inside()).toBe(1);
    expect(await timerFires(() => settled)).toBe(true);
    volume.release();
    await call;
    expect(git(bare, "rev-parse", "main")).toBe(git(checkout, "rev-parse", "main"));
  });

  it("parks on a held read of a made bare's config, and on a held look at its hook", async () => {
    const root = caseDir("made");
    const checkout = checkoutOf(root);
    const bare = path.join(root, "git", "p", "made.git");
    await prepareBare(bare, checkout);
    for (const [call, file] of [
      ["readFile", path.join(bare, "config")],
      ["lstat", path.join(bare, "hooks", "pre-receive")],
    ] as const) {
      const volume = holdVolume(call, (f) => f === file);
      let settled = false;
      const again = prepareBare(bare, checkout).then(() => (settled = true));
      await Promise.race([volume.entered, again]);
      expect(volume.inside()).toBe(1);
      expect(await timerFires(() => settled)).toBe(true);
      volume.release();
      await again;
    }
  });
});

describe("fetchMirror on a slow volume (AFK-14252)", () => {
  const refused = { ctx: { tool: "github" as const, place: "acme/app", reach: "acme", credential: {} }, code: { readRepo: async (): Promise<never> => Promise.reject(new Error("no such repo")) } };

  it("parks on a held read of the mirror's state, leaving the thread free, and saves the fetch's outcome once it answers", async () => {
    const product = { slug: `slow-${path.basename(scratch).slice(-6).toLowerCase()}` };
    const spec = { name: "app", upstream: "acme/app" };
    const volume = holdVolume("readFile", (f) => f.endsWith("app.mirror.json"));
    let settled = false;
    const call = fetchMirror(product, spec, refused).then((s) => ((settled = true), s));
    await Promise.race([volume.entered, call]);
    expect(volume.inside()).toBe(1);
    expect(await timerFires(() => settled)).toBe(true);
    volume.release();
    expect((await call).error).toBe("no such repo");
    expect((await readMirrorState(product.slug, spec.name))?.failures).toBe(1);
  });

  it("leaves no mark where the server exits once the mark's write has landed but before the fetch goes on", async () => {
    const product = { slug: `exit-${path.basename(scratch).slice(-6).toLowerCase()}` };
    const spec = { name: "app", upstream: "acme/app" };
    const mark = path.join(path.dirname(bareRepoPath(product.slug, spec.name)), "app.mirror.fetching");
    const volume = holdVolume("writeFile", (f) => f === mark, true);
    const call = fetchMirror(product, spec, refused);
    await Promise.race([volume.entered, call]);
    expect(volume.inside()).toBe(1);
    expect(existsSync(mark)).toBe(true);
    // What the server's exit runs, with the write landed and its continuation still to run.
    giveUpMirrorMarks();
    expect(existsSync(mark)).toBe(false);
    volume.release();
    await call;
  });
});

describe("keepCompact's gate off the thread (AFK-14252)", () => {
  it("queues one repack for two calls made while the first's pack count is out", async () => {
    const { bare } = fragmented("twice", MOST_PACKS + 2);
    const volume = holdVolume("stat", (f) => f === path.join(bare, "objects", "pack"));
    let firstDone = false;
    const first = keepCompact(bare, new Slots(1), 256 * 1024).then(() => (firstDone = true));
    await Promise.race([volume.entered, first]);
    expect(volume.inside()).toBe(1);
    let secondDone = false;
    const second = keepCompact(bare, new Slots(1), 256 * 1024).then(() => (secondDone = true));
    await second;
    // The second queued nothing: it answered before the first, and no repack ran for it.
    expect(secondDone && !firstDone).toBe(true);
    expect(await packCount(bare)).toBe(MOST_PACKS + 2);
    volume.release();
    await first;
    expect(await packCount(bare)).toBe(1);
  });

  it("never rejects where the bare isn't there", async () => {
    await expect(keepCompact(path.join(scratch, "git", "p", "none.git"), new Slots(1))).resolves.toBeUndefined();
  });
});

describe("moveBare off the thread (AFK-14252)", () => {
  it("refuses a prepareBare of the old address while the move is out, and leaves no bare there", async () => {
    const root = caseDir("moving");
    const checkout = checkoutOf(root);
    const from = path.join(root, "git", "p", "moving.git");
    const to = path.join(root, "git", "q", "moving.git");
    await prepareBare(from, checkout);
    const volume = holdVolume("rename", (f) => f === from);
    const move = moveBare(from, to);
    await Promise.race([volume.entered, move]);
    expect(volume.inside()).toBe(1);
    const during = prepareBare(from, checkout);
    await expect(during).rejects.toThrow(/is moving/);
    volume.release();
    expect(await move).toBe(true);
    expect(existsSync(from)).toBe(false);
    expect(readdirSync(to)).toContain("HEAD");
  });
});

describe("gitUpstream's secret files off the thread (AFK-14252)", () => {
  it("removes the files it wrote where a later write fails, and runs no git", async () => {
    const dir = path.join(SECRETS_DIR, "mirror");
    const before = existsSync(dir) ? readdirSync(dir) : [];
    slow.fail = { call: "writeFile", match: (f) => f.endsWith(".known_hosts") };
    try {
      const read = { url: "ssh://git@127.0.0.1:2222/acme/app", ssh: { privateKey: "-----BEGIN KEY-----\n", knownHosts: "[127.0.0.1]:2222 ssh-ed25519 AAAA\n", type: "ed25519", host: "127.0.0.1", address: null } };
      await expect(gitUpstream(["ls-remote", read.url], scratch, read, 5_000)).rejects.toThrow(/ENOSPC/);
    } finally {
      slow.fail = null;
    }
    expect(readdirSync(dir)).toEqual(before);
  });
});
