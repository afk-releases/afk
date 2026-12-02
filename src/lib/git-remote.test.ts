import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  afkRemoteUrl,
  BARE_CONFIG,
  boundConfig,
  bareRepoPath,
  gitIncludeEnv,
  httpBackend,
  keepCompact,
  MOST_PACKS,
  packCount,
  parseGitPath,
  PINNED_ATTRIBUTES,
  prepareBare,
  boundedGit,
  REPACK_BOUND_KEY,
  REPACK_HELD,
  REPACK_LOCK_STALE_MS,
  REPACK_MEMORY_KB,
  REPACK_FLOOR_KB,
  repackBoundKey,
  repackMemoryKb,
  repackHeld,
  repackStates,
  Slots,
  splitCgi,
  UPLOAD_PACK_WAIT_MS,
  UPLOAD_PACKS_AT_ONCE,
  uploadPacksAtOnce,
} from "./git-remote";
import { gitChildren } from "./git-children";
import { cwdStub, onPath, tmpdirSeen } from "./child-cwd.fixture";

const scratch = mkdtempSync(path.join(tmpdir(), "afk-git-remote-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

/** Whether this git keeps refs in a reftable (2.45 on): the lander's image may be older. */
const reftable = (() => {
  const probe = path.join(scratch, "reftable-probe");
  return spawnSync("git", ["init", "-q", "--bare", "--ref-format=reftable", probe]).status === 0;
})();

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

describe("addresses", () => {
  it("names a repo by product slug and directory", () => {
    expect(afkRemoteUrl("http://127.0.0.1:2350/", "afk", "afk")).toBe("http://127.0.0.1:2350/git/afk/afk.git");
    expect(parseGitPath(["afk", "afk.git", "info", "refs"])).toEqual({ slug: "afk", repo: "afk", rest: "info/refs" });
    expect(parseGitPath(["afk", "afk.git", "git-receive-pack"])?.rest).toBe("git-receive-pack");
  });

  it("refuses an address that is not one", () => {
    expect(parseGitPath(["afk", "afk.git"])).toBeNull();
    expect(parseGitPath(["afk", "afk", "info", "refs"])).toBeNull();
    expect(parseGitPath(["..", "afk.git", "info", "refs"])).toBeNull();
    expect(parseGitPath(["afk", "Bad Name.git", "info", "refs"])).toBeNull();
  });
});

describe("gitIncludeEnv", () => {
  it("names the token's file, never the token, after any config already there", () => {
    expect(gitIncludeEnv("/s/runner-1.gitconfig", { GIT_CONFIG_COUNT: "1" })).toEqual({
      GIT_CONFIG_COUNT: "2",
      GIT_CONFIG_KEY_1: "include.path",
      GIT_CONFIG_VALUE_1: "/s/runner-1.gitconfig",
    });
    expect(gitIncludeEnv("/s/runner-1.gitconfig", {}).GIT_CONFIG_KEY_0).toBe("include.path");
  });
});

describe("splitCgi", () => {
  it("reads the status and headers http-backend writes", () => {
    expect(splitCgi("Status: 403 Forbidden\r\nContent-Type: text/plain\r\n\r\n")).toEqual({
      status: 403,
      headers: [["Content-Type", "text/plain"]],
    });
    expect(splitCgi("Content-Type: application/x-git-upload-pack-advertisement\r\n\r\n").status).toBe(200);
  });
});

describe("prepareBare", () => {
  it("creates the bare repo with its hook and mirrors the checkout's branch, as it moves", async () => {
    const checkout = path.join(scratch, "checkout");
    execFileSync("git", ["init", "-q", "-b", "main", checkout]);
    git(checkout, "-c", "user.email=a@b", "-c", "user.name=a", "commit", "-q", "--allow-empty", "-m", "one");
    const bare = path.join(scratch, "git", "p", "checkout.git");

    await prepareBare(bare, checkout);
    expect(git(bare, "rev-parse", "main")).toBe(git(checkout, "rev-parse", "main"));
    expect(git(bare, "symbolic-ref", "HEAD")).toBe("refs/heads/main");
    expect(spawnSync("test", ["-x", path.join(bare, "hooks", "pre-receive")]).status).toBe(0);

    git(checkout, "-c", "user.email=a@b", "-c", "user.name=a", "commit", "-q", "--allow-empty", "-m", "two");
    await Promise.all([prepareBare(bare, checkout), prepareBare(bare, checkout)]);
    expect(git(bare, "rev-parse", "main")).toBe(git(checkout, "rev-parse", "main"));
  });

  it("spawns no fetch where the bare repo already holds the checkout's branch at its tip, packed or loose (AFK-3419)", async () => {
    const checkout = path.join(scratch, "still");
    execFileSync("git", ["init", "-q", "-b", "main", checkout]);
    git(checkout, "-c", "user.email=a@b", "-c", "user.name=a", "commit", "-q", "--allow-empty", "-m", "one");
    const bare = path.join(scratch, "git", "p", "still.git");
    const fetchHead = path.join(bare, "FETCH_HEAD");

    await prepareBare(bare, checkout);
    expect(existsSync(fetchHead)).toBe(true);
    rmSync(fetchHead);
    await prepareBare(bare, checkout);
    expect(existsSync(fetchHead)).toBe(false);

    git(checkout, "pack-refs", "--all");
    git(bare, "pack-refs", "--all");
    await prepareBare(bare, checkout);
    expect(existsSync(fetchHead)).toBe(false);

    rmSync(path.join(bare, "hooks", "pre-receive"));
    await prepareBare(bare, checkout);
    expect(spawnSync("test", ["-x", path.join(bare, "hooks", "pre-receive")]).status).toBe(0);
    expect(existsSync(fetchHead)).toBe(false);

    // A checkout off main moves nothing, and fetches nothing while its main stands (AFK-9926).
    git(checkout, "checkout", "-q", "-b", "other");
    git(checkout, "-c", "user.email=a@b", "-c", "user.name=a", "commit", "-q", "--allow-empty", "-m", "two");
    await prepareBare(bare, checkout);
    expect(git(bare, "symbolic-ref", "HEAD")).toBe("refs/heads/main");
    expect(existsSync(fetchHead)).toBe(false);
  });

  for (const main of ["main", "master"]) {
    it(`keeps ${main} as main where the checkout is left on another branch, and says so once a departure (AFK-9926)`, async () => {
      const checkout = path.join(scratch, `off-${main}`);
      const as = ["-c", "user.email=a@b", "-c", "user.name=a"];
      execFileSync("git", ["init", "-q", "-b", main, checkout]);
      git(checkout, ...as, "commit", "-q", "--allow-empty", "-m", "one");
      const bare = path.join(scratch, "git", "p", `off-${main}.git`);
      await prepareBare(bare, checkout);
      expect(git(bare, "symbolic-ref", "HEAD")).toBe(`refs/heads/${main}`);

      const said = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
      const offs = () => said.mock.calls.map(([line]) => String(line)).filter((line) => line.includes("the workspace checkout is on side,"));
      try {
        // Main moves in the checkout, then the checkout is left on side.
        git(checkout, ...as, "commit", "-q", "--allow-empty", "-m", "two");
        git(checkout, "checkout", "-q", "-b", "side");
        git(checkout, ...as, "commit", "-q", "--allow-empty", "-m", "side");
        await prepareBare(bare, checkout);
        await prepareBare(bare, checkout);
        expect(git(bare, "symbolic-ref", "HEAD")).toBe(`refs/heads/${main}`);
        expect(git(bare, "rev-parse", main)).toBe(git(checkout, "rev-parse", main));
        expect(spawnSync("git", ["rev-parse", "--verify", "--quiet", "side"], { cwd: bare }).status).not.toBe(0);
        expect(offs()).toHaveLength(1);
        expect(offs()[0]).toContain(`the workspace checkout is on side, not ${main}, so ${main} stays main on afk's remote`);

        // Main moves again while the checkout is off it: the mirror follows.
        git(checkout, "branch", "-f", main, "side");
        await prepareBare(bare, checkout);
        expect(git(bare, "rev-parse", main)).toBe(git(checkout, "rev-parse", "side"));

        // Back on main the mark clears, so a second departure is said again.
        git(checkout, "checkout", "-q", main);
        await prepareBare(bare, checkout);
        git(checkout, "checkout", "-q", "side");
        await prepareBare(bare, checkout);
        expect(offs()).toHaveLength(2);

        // A checkout that holds no main leaves the mirror as it was.
        const kept = git(bare, "rev-parse", main);
        git(checkout, "branch", "-q", "-D", main);
        await prepareBare(bare, checkout);
        expect(git(bare, "symbolic-ref", "HEAD")).toBe(`refs/heads/${main}`);
        expect(git(bare, "rev-parse", main)).toBe(kept);
      } finally {
        said.mockRestore();
      }
    });
  }

  for (const branch of ["master", "side"]) {
    it(`gives a new bare repo the checkout's branch, ${branch}, as its HEAD (AFK-9926)`, async () => {
      const checkout = path.join(scratch, `new-${branch}`);
      execFileSync("git", ["init", "-q", "-b", branch, checkout]);
      git(checkout, "-c", "user.email=a@b", "-c", "user.name=a", "commit", "-q", "--allow-empty", "-m", "one");
      const bare = path.join(scratch, "git", "p", `new-${branch}.git`);
      await prepareBare(bare, checkout);
      expect(git(bare, "symbolic-ref", "HEAD")).toBe(`refs/heads/${branch}`);
      expect(git(bare, "rev-parse", branch)).toBe(git(checkout, "rev-parse", branch));
    });
  }

  it.skipIf(!reftable)("asks git where a reftable bare repo's files say nothing, and keeps its main (AFK-9926)", async () => {
    const checkout = path.join(scratch, "reftable");
    const as = ["-c", "user.email=a@b", "-c", "user.name=a"];
    execFileSync("git", ["init", "-q", "-b", "main", checkout]);
    git(checkout, ...as, "commit", "-q", "--allow-empty", "-m", "one");
    const bare = path.join(scratch, "git", "p", "reftable.git");
    execFileSync("git", ["init", "-q", "--bare", "--ref-format=reftable", "-b", "main", bare]);
    git(checkout, "push", "-q", bare, "main");
    expect(readFileSync(path.join(bare, "HEAD"), "utf8")).toContain("refs/heads/.invalid");

    git(checkout, ...as, "commit", "-q", "--allow-empty", "-m", "two");
    git(checkout, "checkout", "-q", "-b", "side");
    const said = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      await prepareBare(bare, checkout);
    } finally {
      said.mockRestore();
    }
    expect(git(bare, "symbolic-ref", "HEAD")).toBe("refs/heads/main");
    expect(git(bare, "rev-parse", "main")).toBe(git(checkout, "rev-parse", "main"));
  });

  it("serves a checkout whose main is unborn rather than throwing, and mirrors it once born (AFK-1208)", async () => {
    const checkout = path.join(scratch, "unborn");
    execFileSync("git", ["init", "-q", "-b", "main", checkout]);
    const bare = path.join(scratch, "git", "p", "unborn.git");

    await prepareBare(bare, checkout);
    expect(git(bare, "symbolic-ref", "HEAD")).toBe("refs/heads/main");
    expect(spawnSync("git", ["rev-parse", "--verify", "--quiet", "main"], { cwd: bare }).status).not.toBe(0);

    git(checkout, "-c", "user.email=a@b", "-c", "user.name=a", "commit", "-q", "--allow-empty", "-m", "one");
    await prepareBare(bare, checkout);
    expect(git(bare, "rev-parse", "main")).toBe(git(checkout, "rev-parse", "main"));
  });
});

/**
 * A checkout of `commits` commits, and a bare repo that took them one fetch
 * at a time, a pack each, under a root of the call's own: a case's retry, or
 * a first attempt that timed out and runs on, never meets the other's
 * directories (AFK-5183). `git` is the root's bare repos, as repackStates reads them.
 */
function fragmented(name: string, commits: number): { checkout: string; bare: string; git: string } {
  const root = mkdtempSync(path.join(scratch, `${name}-`));
  const checkout = path.join(root, "checkout");
  execFileSync("git", ["init", "-q", "-b", "main", checkout]);
  const bare = path.join(root, "git", "p", `${name}.git`);
  execFileSync("git", ["init", "-q", "--bare", bare]);
  git(bare, "config", "transfer.unpackLimit", "1");
  git(bare, "config", "gc.auto", "0");
  for (let i = 0; i < commits; i++) {
    writeFileSync(path.join(checkout, `f${i}`), `${i}\n`);
    git(checkout, "add", ".");
    git(checkout, "-c", "user.email=a@b", "-c", "user.name=a", "commit", "-q", "-m", `c${i}`);
    git(bare, "fetch", "-q", checkout, "+main:main");
  }
  git(bare, "symbolic-ref", "HEAD", "refs/heads/main");
  return { checkout, bare, git: path.join(root, "git") };
}

describe("a bare repo's pinned attributes (AFK-6753)", () => {
  it("holds a merge in the bare to git's own conflict marker, whatever size a pushed branch's .gitattributes asks for", async () => {
    const checkout = path.join(scratch, "pinned");
    execFileSync("git", ["init", "-q", "-b", "main", checkout]);
    const as = ["-c", "user.email=a@b", "-c", "user.name=a"];
    writeFileSync(path.join(checkout, "f"), "a\nb\nc\n");
    git(checkout, "add", "f");
    git(checkout, ...as, "commit", "-qm", "base");
    git(checkout, "checkout", "-qb", "big");
    writeFileSync(path.join(checkout, ".gitattributes"), "* conflict-marker-size=4096\n");
    writeFileSync(path.join(checkout, "f"), "a\nX\nc\n");
    git(checkout, "add", ".gitattributes", "f");
    git(checkout, ...as, "commit", "-qm", "big markers");
    git(checkout, "checkout", "-q", "main");
    writeFileSync(path.join(checkout, "f"), "a\nY\nc\n");
    git(checkout, ...as, "commit", "-qam", "theirs");
    const bare = path.join(scratch, "git", "p", "pinned.git");
    await prepareBare(bare, checkout);
    git(bare, "fetch", "-q", checkout, "+big:refs/heads/s/AFK-1/big");
    // Read from the branch's own tree too, as a bare that took attr.tree would.
    const marker = (...pre: string[]) => {
      const r = spawnSync("git", [...pre, "merge-tree", "--write-tree", "main", "s/AFK-1/big"], { cwd: bare, encoding: "utf8" });
      return git(bare, "cat-file", "-p", `${r.stdout.split("\n")[0]}:f`).split("\n")[1];
    };
    expect(git(bare, "-c", "attr.tree=s/AFK-1/big", "check-attr", "conflict-marker-size", "--", "f")).toBe("f: conflict-marker-size: 7");
    expect(marker("-c", "attr.tree=s/AFK-1/big")).toBe("<<<<<<< main");
    expect(marker()).toBe("<<<<<<< main");

    // Without the pin, the branch's size is what git merges with.
    rmSync(path.join(bare, "info", "attributes"));
    expect(marker("-c", "attr.tree=s/AFK-1/big")).toBe(`${"<".repeat(4096)} main`);

    // Written again, once, beside whatever info/attributes already held.
    writeFileSync(path.join(bare, "info", "attributes"), "*.png binary");
    await prepareBare(bare, checkout);
    await prepareBare(bare, checkout);
    expect(readFileSync(path.join(bare, "info", "attributes"), "utf8")).toBe(`*.png binary\n${PINNED_ATTRIBUTES}\n`);
  });
});

describe("a bare repo's bounds (AFK-4244)", () => {
  // keepCompact runs one repack at a time across the process, so a case that
  // timed out with its repack still running would hold the next case's
  // repack behind it (AFK-5183): each case starts once the queue has drained.
  afterEach(async () => {
    await (globalThis as unknown as { __afkRepacking?: { queue: Promise<void> } }).__afkRepacking?.queue;
  });

  it("makes each fragmented repo afresh, so a case's retry builds it again (AFK-5183)", () => {
    const first = fragmented("twice", 2);
    const second = fragmented("twice", 2);
    expect(second.bare).not.toBe(first.bare);
    expect(packCount(second.bare)).toBe(2);
    expect(git(second.bare, "rev-parse", "main")).toBe(git(second.checkout, "rev-parse", "main"));
  });

  it("writes the bounded config into a bare repo once", async () => {
    const checkout = path.join(scratch, "bounded");
    execFileSync("git", ["init", "-q", "-b", "main", checkout]);
    const bare = path.join(scratch, "git", "p", "bounded.git");
    await prepareBare(bare, checkout);
    for (const [key, value] of BARE_CONFIG) expect(git(bare, "config", "--get", key)).toBe(value);
    git(bare, "config", "pack.threads", "4");
    await prepareBare(bare, checkout);
    // Read as written already: nothing spawned to write it again.
    expect(git(bare, "config", "--get", "pack.threads")).toBe("4");
  });

  it("writes the bounded config in one write where the config holds none of it, and by git config where it holds some (AFK-4701)", async () => {
    const fresh = path.join(scratch, "git", "p", "bounded-fresh.git");
    execFileSync("git", ["init", "-q", "--bare", fresh]);
    const held = path.join(scratch, "git", "p", "bounded-held.git");
    execFileSync("git", ["init", "-q", "--bare", held]);
    git(held, "config", "Pack.Threads", "4");
    for (const bare of [fresh, held]) {
      await boundConfig(bare);
      // One value a key, so a later `git config <key> <value>` replaces it rather than exiting 5.
      for (const [key, value] of BARE_CONFIG) expect(git(bare, "config", "--get-all", key)).toBe(value);
      git(bare, "config", "pack.threads", "2");
      expect(git(bare, "config", "--get", "pack.threads")).toBe("2");
    }
  });

  it("repacks past MOST_PACKS into one pack with a bitmap, and keeps a pack no ref names yet in a cruft pack", async () => {
    const { checkout, bare } = fragmented("piled", MOST_PACKS + 2);
    // A push's pack in the store before its ref moves (receive-pack's order).
    git(checkout, "checkout", "-q", "-b", "pushing");
    writeFileSync(path.join(checkout, "pushed"), "pushed\n");
    git(checkout, "add", ".");
    git(checkout, "-c", "user.email=a@b", "-c", "user.name=a", "commit", "-q", "-m", "pushed");
    const pushed = git(checkout, "rev-parse", "HEAD");
    execFileSync("git", ["pack-objects", "--revs", "-q", path.join(bare, "objects", "pack", "pack")], {
      cwd: checkout,
      input: `${pushed}\n^main\n`,
    });
    expect(packCount(bare)).toBe(MOST_PACKS + 3);

    await keepCompact(bare, new Slots(1));
    const files = readdirSync(path.join(bare, "objects", "pack"));
    // One pack of what main reaches, with its bitmap, and one cruft pack of the rest (AFK-4453).
    expect(files.filter((f) => f.endsWith(".pack"))).toHaveLength(2);
    expect(files.filter((f) => f.endsWith(".mtimes"))).toHaveLength(1);
    expect(files.some((f) => f.endsWith(".bitmap"))).toBe(true);
    expect(git(bare, "cat-file", "-t", pushed)).toBe("commit");
    expect(git(bare, "rev-parse", "main")).toBe(git(checkout, "rev-parse", "main"));
    expect(existsSync(path.join(bare, "afk-repack.lock"))).toBe(false);
  });

  it("repacks nothing on a standby", async () => {
    const { bare } = fragmented("standby", MOST_PACKS + 1);
    const g = globalThis as unknown as { __afkLeadership?: { leading(): boolean; since(): number | null } };
    g.__afkLeadership = { leading: () => false, since: () => null };
    try {
      await keepCompact(bare, new Slots(1));
    } finally {
      delete g.__afkLeadership;
    }
    expect(packCount(bare)).toBe(MOST_PACKS + 1);
  });

  it("leaves a repo at MOST_PACKS or fewer alone", async () => {
    const { bare } = fragmented("few", MOST_PACKS);
    await keepCompact(bare, new Slots(1));
    expect(packCount(bare)).toBe(MOST_PACKS);
  });

  it("doesn't repack a repo another process holds the lock on", async () => {
    const { bare } = fragmented("locked", MOST_PACKS + 1);
    writeFileSync(path.join(bare, "afk-repack.lock"), "another/1/abc\n");
    await keepCompact(bare, new Slots(1));
    expect(packCount(bare)).toBe(MOST_PACKS + 1);
    expect(repackHeld(bare)).toBeNull();
  });

  it("holds a repo whose repack's server ended mid-repack, and never retries it on a loop (AFK-4407)", async () => {
    const { bare, git: root } = fragmented("killed", MOST_PACKS + 1);
    const lock = path.join(bare, "afk-repack.lock");
    writeFileSync(lock, "afk-hub-x/1/dead0001\n");
    const stale = (Date.now() - REPACK_LOCK_STALE_MS - 60_000) / 1000;
    utimesSync(lock, stale, stale);

    // The next server finds the lock gone stale: it holds the repo rather than repack it again.
    await keepCompact(bare, new Slots(1), REPACK_MEMORY_KB);
    expect(packCount(bare)).toBe(MOST_PACKS + 1);
    expect(existsSync(lock)).toBe(false);
    expect(repackHeld(bare)).toMatchObject({ why: "killed", holder: "afk-hub-x/1/dead0001", bound: REPACK_BOUND_KEY });

    // Every request after it, and every server after that, leaves it held.
    for (let i = 0; i < 3; i++) await keepCompact(bare, new Slots(1), REPACK_MEMORY_KB);
    expect(packCount(bare)).toBe(MOST_PACKS + 1);
    expect(await repackStates(root)).toContainEqual(
      expect.objectContaining({ repo: "p/killed.git", packs: MOST_PACKS + 1, lock: null, held: expect.objectContaining({ why: "killed" }) }),
    );

    // Only a repack under another bound tries it again.
    const held = repackHeld(bare)!;
    writeFileSync(path.join(bare, REPACK_HELD), JSON.stringify({ ...held, bound: "an older bound" }));
    await keepCompact(bare, new Slots(1), REPACK_MEMORY_KB);
    expect(packCount(bare)).toBe(1);
    expect(repackHeld(bare)).toBeNull();
  });

  it("bounds a repack at a quarter of the server's memory limit, never under what afk's needed, and tries a held repo again under a new limit (AFK-8998)", async () => {
    expect(repackMemoryKb(4 * 1024 ** 3)).toBe(REPACK_MEMORY_KB);
    expect(repackMemoryKb(8 * 1024 ** 3)).toBe(2 * 1024 * 1024);
    expect(repackMemoryKb(512 * 1024 ** 2)).toBe(REPACK_FLOOR_KB);
    expect(repackMemoryKb(null)).toBe(REPACK_MEMORY_KB);

    const { bare } = fragmented("limit", MOST_PACKS + 1);
    const at4 = repackMemoryKb(4 * 1024 ** 3);
    writeFileSync(path.join(bare, REPACK_HELD), JSON.stringify({ why: "killed", holder: "h", since: "s", at: "a", bound: repackBoundKey(at4) }));
    await keepCompact(bare, new Slots(1), at4);
    expect(packCount(bare)).toBe(MOST_PACKS + 1);
    // The hub's server given 8Gi: the bound moves with it, and the held repo is tried once more.
    await keepCompact(bare, new Slots(1), repackMemoryKb(8 * 1024 ** 3));
    expect(packCount(bare)).toBe(1);
    expect(repackHeld(bare)).toBeNull();
  });

  it.runIf(process.platform === "linux")("runs a repack inside its bound, and holds the repo where it outgrows it (AFK-4407)", async () => {
    // The child's own limit, as git's shell alias reads it.
    const { stdout } = await boundedGit(["-c", "alias.limit=!ulimit -d", "limit"], scratch);
    expect(stdout.trim()).toBe(String(REPACK_MEMORY_KB));
    const { stdout: threads } = await boundedGit(["config", "--get", "core.bigFileThreshold"], scratch);
    expect(threads.trim()).toBe("64m");

    // 1 MiB of heap is too little for the repack: it fails, the server and the repo's packs are untouched.
    const { bare } = fragmented("outgrown", MOST_PACKS + 1);
    await keepCompact(bare, new Slots(1), 1024);
    expect(packCount(bare)).toBe(MOST_PACKS + 1);
    expect(existsSync(path.join(bare, "afk-repack.lock"))).toBe(false);
    expect(repackHeld(bare)?.why).toMatch(/^failed: repack: /);
    git(bare, "fsck", "--no-progress");
    await keepCompact(bare, new Slots(1), 1024);
    expect(packCount(bare)).toBe(MOST_PACKS + 1);
  });

  it.runIf(process.platform === "linux")("repacks inside its bound a repo whose packs hold an unreachable object bigger than the bound (AFK-4453)", async () => {
    // A core pushed and then force-pushed out: its pack is in the store, and no ref reaches it.
    const { checkout, bare } = fragmented("cored", MOST_PACKS + 1);
    git(checkout, "checkout", "-q", "-b", "crashed");
    const core = path.join(checkout, "core");
    // Each object outsizes the bound below, so the repack before AFK-4453
    // fails reading the packed one whole, and REPACK_BOUND's
    // core.bigFileThreshold=64m, so the repack now streams both rather than
    // reading them in for a delta. Smaller than that threshold, git reads an
    // object whole and the repack fails at malloc. 80 MiB, not the 320 MiB
    // this case first wrote, which took it to 12.8 s of its 15 s (AFK-5183).
    const size = 80 * 1024 * 1024;
    writeFileSync(core, Buffer.alloc(size));
    git(checkout, "add", "core");
    git(checkout, "-c", "user.email=a@b", "-c", "user.name=a", "commit", "-q", "-m", "core");
    const blob = git(checkout, "rev-parse", "HEAD:core");
    git(bare, "fetch", "-q", checkout, "+crashed:crashed");
    git(bare, "update-ref", "-d", "refs/heads/crashed");
    git(checkout, "checkout", "-q", "main");
    rmSync(core, { force: true });
    expect(packCount(bare)).toBe(MOST_PACKS + 2);

    // And one loose, as a repo from before BARE_CONFIG holds its cores. A
    // loose object's file is mapped whole, so it fits the bound only as
    // compressed as a core is: zeros here; an 806 MB node core took 70 MB.
    const loose = execFileSync("git", ["hash-object", "-w", "--stdin"], { cwd: bare, input: Buffer.alloc(size, 7), encoding: "utf8" }).trim();
    expect(git(bare, "count-objects")).toMatch(/^1 objects/);

    // A bound smaller than either object: the repack before AFK-4453 reads the packed one whole to write it out loose, and fails there.
    const kb = 64 * 1024;
    await expect(boundedGit(["repack", "-A", "-d", "-b", "-q", "--unpack-unreachable=2.weeks.ago"], bare, kb)).rejects.toThrow(/unable to force loose object/);
    expect(packCount(bare)).toBe(MOST_PACKS + 2);

    await keepCompact(bare, new Slots(1), kb);
    expect(repackHeld(bare)).toBeNull();
    expect(packCount(bare)).toBe(2);
    expect(git(bare, "cat-file", "-s", blob)).toBe(String(size));
    expect(git(bare, "cat-file", "-s", loose)).toBe(String(size));
    expect(git(bare, "count-objects")).toMatch(/^0 objects/);
    git(bare, "fsck", "--no-progress");
  });

  it.runIf(process.platform === "linux")("prunes inside its bound a loose object past its grace whose file is bigger than the bound (AFK-7670)", async () => {
    // A core as afk.git held two from Oct 2026: loose, unreachable, and its
    // file bigger than the bound, as incompressible bytes keep it.
    const { bare } = fragmented("loose-core", MOST_PACKS + 1);
    const size = 72 * 1024 * 1024;
    const core = execFileSync("git", ["-c", "core.bigFileThreshold=1g", "hash-object", "-w", "--stdin"], { cwd: bare, input: randomBytes(size), encoding: "utf8" }).trim();
    const file = path.join(bare, "objects", core.slice(0, 2), core.slice(2));
    // A fixed instant long past, not one read from Date.now(): git's prune reads the real clock, which a moved test clock doesn't reach.
    const aged = Date.UTC(2020, 0, 1) / 1000;
    utimesSync(file, aged, aged);

    // Under an address space of the bound, the prune maps the file whole and fails, however old the object.
    const kb = 64 * 1024;
    const addressBound = spawnSync("/bin/sh", ["-c", `ulimit -v ${kb}; exec git prune --expire=2.weeks.ago`], { cwd: bare, encoding: "utf8" });
    expect(addressBound.stderr).toMatch(/mmap failed/);

    await keepCompact(bare, new Slots(1), kb);
    expect(repackHeld(bare)).toBeNull();
    expect(existsSync(file)).toBe(false);
    expect(packCount(bare)).toBe(1);
    git(bare, "fsck", "--no-progress");
  });

  it("counts no killed repack's .tmp- pack as a pack, and reports it", async () => {
    const { bare, git: root } = fragmented("tmp", MOST_PACKS);
    writeFileSync(path.join(bare, "objects", "pack", ".tmp-123-pack-abc.pack"), "");
    expect(packCount(bare)).toBe(MOST_PACKS);
    expect((await repackStates(root)).find((s) => s.repo === "p/tmp.git")).toMatchObject({ packs: MOST_PACKS, tmpPacks: 1 });
  });

  it("waits for a slot to repack, so a repack counts inside the clones' bound", async () => {
    const { bare } = fragmented("slotted", MOST_PACKS + 1);
    const slots = new Slots(1);
    const clone = await slots.take(0);
    let done = false;
    const repack = keepCompact(bare, slots).then(() => (done = true));
    await vi.waitFor(() => expect(slots.load()).toEqual({ busy: 1, waiting: 1 }));
    expect(done).toBe(false);
    clone!();
    await repack;
    expect(packCount(bare)).toBe(1);
    expect(slots.load()).toEqual({ busy: 0, waiting: 0 });
  });
});

describe("Slots (AFK-4244)", () => {
  afterEach(() => vi.useRealTimers());

  it("hands slots out in the order they were asked for, and each release once", async () => {
    const slots = new Slots(2);
    const a = await slots.take(1_000);
    const b = await slots.take(1_000);
    const order: string[] = [];
    const c = slots.take(1_000).then((f) => (order.push("c"), f));
    const d = slots.take(1_000).then((f) => (order.push("d"), f));
    expect(slots.load()).toEqual({ busy: 2, waiting: 2 });
    a!();
    a!();
    await c;
    expect(order).toEqual(["c"]);
    expect(slots.load()).toEqual({ busy: 2, waiting: 1 });
    b!();
    (await d)!();
    (await c)!();
    expect(order).toEqual(["c", "d"]);
    expect(slots.load()).toEqual({ busy: 0, waiting: 0 });
  });

  it("answers null at the deadline and drops the waiter from the queue", async () => {
    vi.useFakeTimers();
    const slots = new Slots(1);
    const held = await slots.take(1_000);
    const late = slots.take(UPLOAD_PACK_WAIT_MS);
    const next = slots.take(UPLOAD_PACK_WAIT_MS * 2);
    await vi.advanceTimersByTimeAsync(UPLOAD_PACK_WAIT_MS);
    expect(await late).toBeNull();
    expect(slots.load()).toEqual({ busy: 1, waiting: 1 });
    held!();
    expect(await next).toBeTypeOf("function");
  });

  it("keeps a v2 fetch's two waits and the slowest clone read inside the shortest client's 2 minute cut (AFK-8989)", () => {
    expect(2 * UPLOAD_PACK_WAIT_MS + 48_000).toBeLessThanOrEqual(120_000);
  });

  it("keeps the installation's own count where AFK_UPLOAD_PACKS names one, and six otherwise (AFK-8989)", () => {
    expect(uploadPacksAtOnce({ AFK_UPLOAD_PACKS: "10" })).toBe(10);
    expect(uploadPacksAtOnce({})).toBe(UPLOAD_PACKS_AT_ONCE);
    expect(uploadPacksAtOnce({ AFK_UPLOAD_PACKS: "0" })).toBe(UPLOAD_PACKS_AT_ONCE);
    expect(uploadPacksAtOnce({ AFK_UPLOAD_PACKS: "lots" })).toBe(UPLOAD_PACKS_AT_ONCE);
  });
});

describe("git started outside afk's checkout (AFK-12661)", () => {
  const realGit = onPath("git");
  const repo = process.cwd();
  afterEach(() => vi.unstubAllEnvs());

  it("inits a new bare repo from inside it", async () => {
    const stub = cwdStub("git", `exec '${realGit}' "$@"`);
    const bare = path.join(scratch, "git", "p", "started.git");
    vi.stubEnv("PATH", stub.path);
    await prepareBare(bare, path.join(scratch, "no-checkout"));
    expect(existsSync(path.join(bare, "HEAD"))).toBe(true);
    expect(stub.started().length).toBeGreaterThan(0);
    expect(stub.started()).not.toContain(repo);
    expect(stub.started()[0]).toBe(realpathSync(bare));
  });

  it("serves http-backend from the system's temporary directory, and a clone still reads the refs", async () => {
    const { bare } = fragmented("started", 1);
    const served = bareRepoPath("p", "started-served");
    rmSync(served, { recursive: true, force: true });
    execFileSync("git", ["clone", "-q", "--bare", bare, served]);
    const stub = cwdStub("git", `exec '${realGit}' "$@"`);
    vi.stubEnv("PATH", stub.path);
    const refs = await httpBackend(new Request("http://afk/git/p/started-served.git/info/refs?service=git-upload-pack"), "/p/started-served.git/info/refs", null, new Slots(1));
    expect(refs.status).toBe(200);
    expect(await refs.text()).toContain("refs/heads/main");
    expect(stub.started()).toEqual([tmpdirSeen()]);
  });
});

describe("httpBackend's queue (AFK-4244)", () => {
  afterEach(() => vi.useRealTimers());

  it("turns a fetch away with 503 once it has waited out the deadline, and never holds a ref listing", async () => {
    const { bare } = fragmented("served", 1);
    const served = bareRepoPath("p", "served");
    rmSync(served, { recursive: true, force: true });
    execFileSync("git", ["clone", "-q", "--bare", bare, served]);
    const slots = new Slots(1);
    const held = await slots.take(0);

    const refs = await httpBackend(new Request("http://afk/git/p/served.git/info/refs?service=git-upload-pack"), "/p/served.git/info/refs", null, slots);
    expect(refs.status).toBe(200);
    expect(await refs.text()).toContain("refs/heads/main");

    vi.useFakeTimers({ toFake: ["setTimeout"] });
    const fetch = httpBackend(
      new Request("http://afk/git/p/served.git/git-upload-pack", { method: "POST", body: "0000", headers: { "content-type": "application/x-git-upload-pack-request" } }),
      "/p/served.git/git-upload-pack",
      null,
      slots,
    );
    await vi.advanceTimersByTimeAsync(UPLOAD_PACK_WAIT_MS);
    const busy = await fetch;
    expect(busy.status).toBe(503);
    expect(await busy.text()).toMatch(/afk's git remote is busy/);
    held!();
  });

  it("gives a fetch's slot back when http-backend exits", async () => {
    const { bare } = fragmented("given", 1);
    const served = bareRepoPath("p", "given");
    rmSync(served, { recursive: true, force: true });
    execFileSync("git", ["clone", "-q", "--bare", bare, served]);
    const slots = new Slots(1);
    const res = await httpBackend(
      new Request("http://afk/git/p/given.git/git-upload-pack", { method: "POST", body: "0000", headers: { "content-type": "application/x-git-upload-pack-request" } }),
      "/p/given.git/git-upload-pack",
      null,
      slots,
    );
    await res.arrayBuffer();
    await vi.waitFor(() => expect(slots.load()).toEqual({ busy: 0, waiting: 0 }));
  });
});

describe("httpBackend cut off mid-answer (AFK-4557)", () => {
  // A pack far past BODY_BUFFER_BYTES and the pipe's buffer, of random bytes so it won't compress.
  const big = (() => {
    const checkout = path.join(scratch, "big-checkout");
    execFileSync("git", ["init", "-q", "-b", "main", checkout]);
    writeFileSync(path.join(checkout, "blob"), randomBytes(12 << 20));
    git(checkout, "add", ".");
    git(checkout, "-c", "user.email=a@b", "-c", "user.name=a", "commit", "-q", "-m", "big");
    const served = bareRepoPath("p", "big");
    rmSync(served, { recursive: true, force: true });
    execFileSync("git", ["clone", "-q", "--bare", checkout, served]);
    return { sha: git(checkout, "rev-parse", "main") };
  })();
  const want = () => {
    const line = `want ${big.sha}\n`;
    return `${(line.length + 4).toString(16).padStart(4, "0")}${line}00000009done\n`;
  };
  const fetch = (slots: Slots) =>
    httpBackend(
      new Request("http://afk/git/p/big.git/git-upload-pack", { method: "POST", body: want(), headers: { "content-type": "application/x-git-upload-pack-request" } }),
      "/p/big.git/git-upload-pack",
      null,
      slots,
    );

  const thrown: unknown[] = [];
  const onThrow = (e: unknown) => thrown.push(e);
  beforeEach(() => {
    thrown.length = 0;
    process.on("uncaughtException", onThrow);
  });
  afterEach(() => {
    process.off("uncaughtException", onThrow);
  });

  async function settled(slots: Slots, children: number) {
    await vi.waitFor(() => expect(slots.load()).toEqual({ busy: 0, waiting: 0 }), { timeout: 5_000 });
    await vi.waitFor(() => expect(gitChildren()).toBe(children), { timeout: 5_000 });
    await new Promise((r) => setTimeout(r, 300));
    expect(thrown).toEqual([]);
  }

  it("gives the slot and the child back when the client goes away while the answer flows", async () => {
    const children = gitChildren();
    const slots = new Slots(1);
    const res = await fetch(slots);
    expect(res.status).toBe(200);
    const reader = res.body!.getReader();
    let read = 0;
    while (read < 2 << 20) read += (await reader.read()).value?.byteLength ?? 0;
    await reader.cancel();
    await settled(slots, children);
  });

  it("gives the slot and the child back when the client goes away while git is paused for it", async () => {
    const children = gitChildren();
    const slots = new Slots(1);
    const res = await fetch(slots);
    const reader = res.body!.getReader();
    await reader.read();
    // Long enough for the queue to pass its mark and pause git.
    await new Promise((r) => setTimeout(r, 500));
    await reader.cancel();
    await settled(slots, children);
  });

  it("still streams a whole answer read to the end, and gives the slot back", async () => {
    const children = gitChildren();
    const slots = new Slots(1);
    const res = await fetch(slots);
    const body = Buffer.from(await res.arrayBuffer());
    expect(body.length).toBeGreaterThan(12 << 20);
    expect(body.subarray(0, 8).toString()).toBe("0008NAK\n");
    expect(body.indexOf("PACK")).toBe(8);
    await settled(slots, children);
  });
});
