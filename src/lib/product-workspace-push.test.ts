import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import type { Product, ProductRepo } from "./domain/products";
import type { HostRoute } from "./git-hosts";
import type { Installation } from "./git-of-record";

/* Real checkouts in a sandbox, with GitHub and the host stood in for by the
   routes pushRepo takes (AFK-7571). */
const home = vi.hoisted(() => {
  const dir = `${process.env.TMPDIR ?? "/tmp"}/afk-push-test-${process.pid}-${Date.now()}`;
  process.env.AFK_HOME = dir;
  return dir;
});

const { cloneRepo, pushRepo, unpushedByRepo } = await import("@/lib/product-workspace");
const { unpushedShasByRepo } = await import("@/lib/unpushed-shas");
const { RECORD_READ } = await import("@/lib/record-deadline");
type PushRoutes = import("@/lib/product-workspace").PushRoutes;

const GITHUB = "https://github.com/acme/site.git";
const ID = (...args: string[]) => ["-c", "user.name=t", "-c", "user.email=t@t", ...args];

let n = 0;
/** A checkout cloned from a bare repo of its own, holding one unpushed commit that touches `file`. */
function checkout(file = "README.md"): { dir: string; bare: string } {
  const root = path.join(home, `r${++n}`);
  const bare = path.join(root, "origin.git");
  const dir = path.join(root, "work");
  mkdirSync(root, { recursive: true });
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", bare], { cwd: tmpdir() });
  execFileSync("git", ["clone", "-q", bare, dir], { cwd: tmpdir(), stdio: "pipe" });
  const git = (...args: string[]) => execFileSync("git", ID(...args), { cwd: dir, stdio: "pipe" });
  git("checkout", "-q", "-b", "main");
  git("commit", "-q", "--allow-empty", "-m", "seed");
  git("push", "-q", "-u", "origin", "main");
  mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
  writeFileSync(path.join(dir, file), "held\n");
  git("add", "-A");
  git("commit", "-q", "-m", "held");
  return { dir, bare };
}

function productOf(dir: string, remoteUrl: string | null = GITHUB, pushBranch: string | null = null): Product {
  const repo = { name: "site", localPath: dir, cloned: true, remoteUrl, autoPush: false, releaseBranch: null, pushBranch } as unknown as ProductRepo;
  return { name: "Acme", clientId: "acme", repos: [repo] } as unknown as Product;
}

const head = (dir: string, ref = "HEAD") => execFileSync("git", ["rev-parse", ref], { cwd: dir, encoding: "utf8" }).trim();

const install = (permissions: Record<string, string> = { contents: "write" }): Installation => ({ id: 7, owner: "acme", selection: "selected", repos: ["site"], permissions });
const host: HostRoute = {
  id: "h1",
  connectionId: "k1",
  clientId: "acme",
  clientName: "Acme",
  name: "git.example.com",
  purpose: "land",
  productId: null,
  host: "git.example.com",
  repos: ["acme/site"],
  kind: "token",
  credentialRef: "unused",
  credential: { kind: "token", user: null, token: "t" },
  pin: null,
};

function routes(over: Partial<PushRoutes> = {}): PushRoutes & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    installs: async () => [],
    // Acme holds the installation (AFK-9812), unless a test says otherwise.
    held: async () => [7],
    hosts: async () => [],
    products: async () => [],
    clientName: async () => "Acme",
    // GitHub as the checkout last saw it, unless a test says otherwise.
    recordHead: async (repo) => head(repo.localPath, "origin/main"),
    asApp: async (repo) => {
      calls.push(`app:${repo.name}`);
      return { repo: "acme/site", branch: "main", pushed: head(repo.localPath), upToDate: false };
    },
    toHost: async (repo) => {
      calls.push(`host:${repo.name}`);
      return { repo: "git.example.com/acme/site", branch: "main", pushed: head(repo.localPath), upToDate: false };
    },
    ...over,
  };
}

const PATH = process.env.PATH;
beforeAll(() => {
  // A remote helper for `fake::` URLs that fails as git does with no credential and prompts off.
  const bin = path.join(home, "bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(path.join(bin, "git-remote-fake"), "#!/bin/sh\necho \"fatal: could not read Username for 'https://github.com': No such device or address\" >&2\nexit 128\n");
  chmodSync(path.join(bin, "git-remote-fake"), 0o755);
  process.env.PATH = `${bin}${path.delimiter}${PATH}`;
});
afterAll(() => {
  process.env.PATH = PATH;
  rmSync(home, { recursive: true, force: true });
});

describe("the Push button on a held repo (AFK-7571)", () => {
  it("pushes as afk's App only through an installation the product's client holds (AFK-9812)", async () => {
    const { dir } = checkout();
    execFileSync("git", ["remote", "set-url", "origin", "fake::github"], { cwd: dir });
    // The installation reaches the repo, but another client holds it: the App moves nothing.
    const r = routes({ installs: async () => [install()], held: async () => [] });
    const out = await pushRepo(productOf(dir), "site", r);
    expect(r.calls).toEqual([]);
    expect(!out.ok && out.error).toMatch(/^afk has no way of its own to push site: no connection of Acme's lands https:\/\/github\.com\/acme\/site\.git/);
  });

  it("pushes as afk's App where an installation reaches the repo, never with the checkout's own remote", async () => {
    const { dir, bare } = checkout();
    const before = head(bare, "main");
    const r = routes({ installs: async () => [install()] });
    const out = await pushRepo(productOf(dir), "site", r);
    expect(out).toEqual({ ok: true, pushed: `acme/site main → ${head(dir).slice(0, 7)} as afk's App` });
    expect(r.calls).toEqual(["app:site"]);
    expect(head(bare, "main")).toBe(before);
  });

  it("never pushes as afk where another client's product names the same GitHub owner", async () => {
    const { dir, bare } = checkout();
    const other = { name: "Theirs", clientId: "other", repos: [{ name: "x", remoteUrl: "https://github.com/ACME/other.git" }] } as unknown as Product;
    const mine = { name: "Mine too", clientId: "acme", repos: [{ name: "y", remoteUrl: GITHUB }] } as unknown as Product;
    const before = head(bare, "main");
    const r = routes({ installs: async () => [install()], products: async () => [mine, other] });
    const out = await pushRepo(productOf(dir), "site", r);
    expect(!out.ok && out.error).toMatch(/^afk won't push site through Acme's connections: another client's product names the GitHub owner acme, and afk writes one client's repos only for that client\. Push it from the repo's Terminal instead/);
    expect(r.calls).toEqual([]);
    expect(head(bare, "main")).toBe(before);
  });

  it("pushes as afk's App under an owner another client shares where this client named it first (AFK-7629)", async () => {
    const { dir } = checkout();
    const other = { name: "Theirs", clientId: "other", repos: [{ name: "x", remoteUrl: "https://github.com/acme/other.git", createdAt: "2026-02-01T00:00:00.000Z" }] } as unknown as Product;
    const mine = { name: "Mine too", clientId: "acme", repos: [{ name: "y", remoteUrl: "https://github.com/acme/docs.git", cloned: true, createdAt: "2026-01-01T00:00:00.000Z" }] } as unknown as Product;
    const r = routes({ installs: async () => [install()], products: async () => [mine, other] });
    const out = await pushRepo(productOf(dir), "site", r);
    expect(out.ok).toBe(true);
    expect(r.calls).toEqual(["app:site"]);
  });

  it("counts another client's archived repos in the fence", async () => {
    const { dir, bare } = checkout();
    const other = { name: "Theirs", clientId: "other", repos: [], archivedRepos: [{ name: "x", remoteUrl: "https://github.com/acme/old.git" }] } as unknown as Product;
    const before = head(bare, "main");
    const r = routes({ installs: async () => [install()], products: async () => [other] });
    const out = await pushRepo(productOf(dir), "site", r);
    expect(!out.ok && out.error).toMatch(/^afk won't push site through Acme's connections: another client's product names the GitHub owner acme/);
    expect(r.calls).toEqual([]);
    expect(head(bare, "main")).toBe(before);
  });

  it("never pushes through a connection where another client's product names the same repo", async () => {
    const { dir } = checkout();
    const url = "https://git.example.com/acme/site.git";
    const other = { name: "Theirs", clientId: "other", repos: [{ name: "x", remoteUrl: "https://git.example.com/Acme/Site" }] } as unknown as Product;
    const r = routes({ hosts: async () => [host], products: async () => [other] });
    const out = await pushRepo(productOf(dir, url), "site", r);
    expect(!out.ok && out.error).toMatch(/^afk won't push site through Acme's connections: another client's product names https:\/\/git\.example\.com\/acme\/site\.git/);
    expect(r.calls).toEqual([]);
  });

  it("says in words that the App can't push workflow files, and pushes nothing", async () => {
    const { dir } = checkout(".github/workflows/ci.yml");
    const r = routes({ installs: async () => [install()] });
    const out = await pushRepo(productOf(dir), "site", r);
    expect(out.ok).toBe(false);
    expect(!out.ok && out.error).toMatch(/can't push site: its commits change a workflow file \(\.github\/workflows\/ci\.yml\)/);
    expect(!out.ok && out.error).toMatch(/Terminal instead: sign in with `gh auth login` and `gh auth setup-git`, then run `git push https:\/\/github\.com\/acme\/site\.git HEAD:refs\/heads\/main`/);
    expect(r.calls).toEqual([]);
  });

  it("lets the App push workflow files where its installation holds the workflows permission", async () => {
    const { dir } = checkout(".github/workflows/ci.yml");
    const r = routes({ installs: async () => [install({ contents: "write", workflows: "write" })] });
    expect((await pushRepo(productOf(dir), "site", r)).ok).toBe(true);
    expect(r.calls).toEqual(["app:site"]);
  });

  it("puts GitHub's workflow refusal in words where the checkout's upstream didn't show it", async () => {
    const { dir } = checkout();
    const r = routes({
      installs: async () => [install()],
      asApp: async () => {
        throw new Error("GitHub refused acme/site main → abc1234: ! refs/heads/main [remote rejected] (refusing to allow a GitHub App to create or update workflow `.github/workflows/x.yml` without `workflows` permission)");
      },
    });
    const out = await pushRepo(productOf(dir), "site", r);
    expect(!out.ok && out.error).toMatch(/^afk's GitHub App can't push site: its commits change a workflow file/);
    expect(!out.ok && out.error).not.toMatch(/remote rejected/);
  });

  it("says GitHub's main moved on rather than forcing over it", async () => {
    const { dir } = checkout();
    const r = routes({
      installs: async () => [install()],
      asApp: async () => {
        throw new Error("GitHub refused acme/site main → abc1234: ! refs/heads/main [rejected] (fetch first)");
      },
    });
    const out = await pushRepo(productOf(dir), "site", r);
    expect(!out.ok && out.error).toBe(
      "GitHub's main for acme/site has commits site's checkout lacks, a release commit say, so the push wouldn't be a fast-forward, and afk never forces one. afk's main must take them first: ask a session on Acme to bring afk's main up to the git of record's; then press Push again.",
    );
  });

  it("lets the App push where only a stale upstream names a workflow commit GitHub already holds (AFK-9150)", async () => {
    const { dir, bare } = checkout(".github/workflows/ci.yml");
    const git = (...args: string[]) => execFileSync("git", ID(...args), { cwd: dir, stdio: "pipe" });
    // A person pushed by hand: GitHub has the workflow commit, but the checkout's upstream never moved.
    const stale = head(dir, "origin/main");
    git("push", "-q", "origin", "main");
    git("update-ref", "refs/remotes/origin/main", stale);
    writeFileSync(path.join(dir, "README.md"), "after\n");
    git("add", "-A");
    git("commit", "-q", "-m", "after");
    const r = routes({ installs: async () => [install()], recordHead: async () => head(bare, "main") });
    const out = await pushRepo(productOf(dir), "site", r);
    expect(out).toEqual({ ok: true, pushed: `acme/site main → ${head(dir).slice(0, 7)} as afk's App` });
    expect(r.calls).toEqual(["app:site"]);
  });

  it("still refuses a workflow commit GitHub lacks, though the upstream reads as if it had it (AFK-9150)", async () => {
    const { dir } = checkout(".github/workflows/ci.yml");
    const git = (...args: string[]) => execFileSync("git", ID(...args), { cwd: dir, stdio: "pipe" });
    const github = head(dir, "origin/main");
    git("update-ref", "refs/remotes/origin/main", head(dir));
    const r = routes({ installs: async () => [install()], recordHead: async () => github });
    const out = await pushRepo(productOf(dir), "site", r);
    expect(!out.ok && out.error).toMatch(/can't push site: its commits change a workflow file \(\.github\/workflows\/ci\.yml\)/);
    expect(r.calls).toEqual([]);
  });

  it("says GitHub's main has commits afk's lacks before naming any route, and pushes nothing (AFK-9150)", async () => {
    const { dir } = checkout(".github/workflows/ci.yml");
    const r = routes({ installs: async () => [install()], recordHead: async () => "0123456789abcdef0123456789abcdef01234567" });
    const out = await pushRepo(productOf(dir), "site", r);
    expect(!out.ok && out.error).toBe(
      "GitHub's main for acme/site has commits site's checkout lacks, a release commit say, so the push wouldn't be a fast-forward, and afk never forces one. afk's main must take them first: ask a session on Acme to bring afk's main up to the git of record's; then press Push again.",
    );
    expect(r.calls).toEqual([]);
  });

  it("goes on to the push where GitHub's head doesn't come within the record read's deadline", async () => {
    const { dir } = checkout();
    const was = RECORD_READ.ms;
    RECORD_READ.ms = 30;
    onTestFinished(() => void (RECORD_READ.ms = was));
    const r = routes({ installs: async () => [install()], recordHead: () => new Promise(() => {}) });
    const began = Date.now();
    const out = await pushRepo(productOf(dir), "site", r);
    expect(Date.now() - began).toBeLessThan(2000);
    expect(out).toEqual({ ok: true, pushed: `acme/site main → ${head(dir).slice(0, 7)} as afk's App` });
    expect(r.calls).toEqual(["app:site"]);
  });

  it("counts every workflow file HEAD holds where GitHub has no such branch yet", async () => {
    const { dir } = checkout(".github/workflows/ci.yml");
    const r = routes({ installs: async () => [install()], recordHead: async () => null });
    const out = await pushRepo(productOf(dir), "site", r);
    expect(!out.ok && out.error).toMatch(/workflow file \(\.github\/workflows\/ci\.yml\)/);
  });

  it("pushes through the client's connection whose land use names the repo, and moves the checkout's upstream", async () => {
    const { dir, bare } = checkout();
    const url = "https://git.example.com/acme/site.git";
    execFileSync("git", ["remote", "set-url", "origin", url], { cwd: dir });
    const r = routes({ hosts: async () => [host] });
    const out = await pushRepo(productOf(dir, url), "site", r);
    expect(out).toEqual({ ok: true, pushed: `git.example.com/acme/site main → ${head(dir).slice(0, 7)} as afk` });
    expect(r.calls).toEqual(["host:site"]);
    expect(head(dir, "origin/main")).toBe(head(dir));
    expect(head(bare, "main")).not.toBe(head(dir));
  });

  it("names the Terminal route, not git's stderr, where nothing of afk's reaches the repo", async () => {
    const { dir } = checkout();
    execFileSync("git", ["remote", "set-url", "origin", "fake::github"], { cwd: dir });
    const out = await pushRepo(productOf(dir), "site", routes());
    expect(!out.ok && out.error).toBe(
      "afk has no way of its own to push site: no connection of Acme's lands https://github.com/acme/site.git, and the checkout's remote holds no credential. Push it from the repo's Terminal instead: sign in with `gh auth login` and `gh auth setup-git`, then run `git push https://github.com/acme/site.git HEAD:refs/heads/main`. If that is refused with `fetch first`, main there has commits afk's main lacks. Ask a session on Acme to bring afk's main up to the git of record's, then open the Terminal again and push.",
    );
  });

  it("says a repo with no remote has nowhere to go, not git's usage text", async () => {
    const { dir } = checkout();
    execFileSync("git", ["remote", "remove", "origin"], { cwd: dir });
    const out = await pushRepo(productOf(dir, null), "site", routes());
    expect(out).toEqual({ ok: false, error: "site has no remote, so there is no git of record to push it to. Give the repo its remote first; then press Push again." });
  });

  it("still pushes with the checkout's own remote where that holds what it needs", async () => {
    const { dir, bare } = checkout();
    const out = await pushRepo(productOf(dir, bare), "site", routes());
    expect(out).toEqual({ ok: true, pushed: "the checkout's own remote" });
    expect(head(bare, "main")).toBe(head(dir));
  });
});

describe("the Push button on a held repo with a push branch (AFK-10294)", () => {
  it("pushes the checkout's own remote to the push branch, leaving main, and the count reads from it once it is there", async () => {
    const { dir, bare } = checkout();
    const product = productOf(dir, bare, "afk/line");
    const before = head(bare, "main");
    // Until the branch is there, the count falls back to the upstream's.
    expect(await unpushedByRepo(product)).toEqual({ site: 1 });
    expect(await unpushedShasByRepo(product)).toEqual({ site: new Set([head(dir)]) });
    const out = await pushRepo(product, "site", routes());
    expect(out).toEqual({ ok: true, pushed: "afk/line on the checkout's own remote" });
    expect(head(bare, "afk/line")).toBe(head(dir));
    expect(head(bare, "main")).toBe(before);
    // The upstream never moved, but the count reads the push branch now.
    expect(head(dir, "origin/main")).toBe(before);
    expect(await unpushedByRepo(product)).toEqual({ site: 0 });
    expect(await unpushedShasByRepo(product)).toEqual({ site: new Set() });
  });

  it("asks GitHub for the push branch's head as the App, and names it where GitHub's has moved on", async () => {
    const { dir } = checkout();
    const asked: string[] = [];
    const r = routes({
      installs: async () => [install()],
      recordHead: async (_repo, branch) => {
        asked.push(branch);
        return "0".repeat(40);
      },
    });
    const out = await pushRepo(productOf(dir, GITHUB, "afk/line"), "site", r);
    expect(asked).toEqual(["afk/line"]);
    expect(!out.ok && out.error).toMatch(/^GitHub's afk\/line for acme\/site has commits site's checkout lacks/);
    expect(r.calls).toEqual([]);
  });

  it("names the push branch in a host's refusal and in the Terminal's command", async () => {
    const { dir } = checkout();
    const url = "https://git.example.com/acme/site.git";
    const r = routes({
      hosts: async () => [host],
      toHost: async () => {
        throw new Error("no connection of this product's client lands site");
      },
    });
    const refused = await pushRepo(productOf(dir, url, "afk/line"), "site", r);
    expect(!refused.ok && refused.error).toBe("no connection of this product's client lands site (afk pushes site to afk/line in place of main)");

    execFileSync("git", ["remote", "set-url", "origin", "fake::github"], { cwd: dir });
    const none = await pushRepo(productOf(dir, GITHUB, "afk/line"), "site", routes());
    expect(!none.ok && none.error).toContain("then run `git push https://github.com/acme/site.git HEAD:refs/heads/afk/line`. If that is refused with `fetch first`, afk/line there has commits");
  });

  it("names the push branch where the repo has no remote", async () => {
    const { dir } = checkout();
    execFileSync("git", ["remote", "remove", "origin"], { cwd: dir });
    const out = await pushRepo(productOf(dir, null, "afk/line"), "site", routes());
    expect(out).toEqual({ ok: false, error: "site has no remote, so there is no git of record to push it to (afk pushes it to afk/line in place of main). Give the repo its remote first; then press Push again." });
  });
});

describe("cloning a repo by URL (AFK-7629)", () => {
  // GitHub's URLs go to the failing `fake::` helper, as a clone without a credential fails.
  const rewrite = { GIT_CONFIG_COUNT: "2", GIT_CONFIG_KEY_0: "url.fake::https://github.com/.insteadOf", GIT_CONFIG_VALUE_0: "https://github.com/", GIT_CONFIG_KEY_1: "url.fake::https://github.com/.insteadOf", GIT_CONFIG_VALUE_1: "git@github.com:" };
  beforeAll(() => void Object.assign(process.env, rewrite));
  afterAll(() => {
    for (const key of Object.keys(rewrite)) delete process.env[key];
  });
  /** This client's rows, typed and uncloned unless named in `cloned`, with the day each was added. */
  const acme = (repos: string[], cloned: Record<string, string> = {}) =>
    ({
      name: "Acme",
      clientId: "acme",
      repos: repos.map((remoteUrl, i) => ({ name: `r${i}`, remoteUrl, cloned: remoteUrl in cloned, createdAt: cloned[remoteUrl] ?? "2026-03-01T00:00:00.000Z" })),
    }) as unknown as Product;
  const theirs = { name: "Theirs", clientId: "other", repos: [{ name: "x", remoteUrl: "https://github.com/globex/api.git", createdAt: "2026-02-01T00:00:00.000Z" }] } as unknown as Product;
  const reads = (products: Product[]) => {
    const calls: string[] = [];
    return { calls, products: async () => products, asApp: async (_p: Product, url: string) => (calls.push(url), true), hosts: async () => [], asHost: async () => {}, clientName: async () => "Acme" };
  };

  it("never clones as afk's App a repo under an owner another client's product names, and says why", async () => {
    const mine = acme(["https://github.com/globex/secrets.git"]);
    const r = reads([mine, theirs]);
    const into = path.join(home, "clone-fenced", "secrets");
    await expect(cloneRepo(mine, "https://github.com/globex/secrets.git", into, r)).rejects.toThrow(
      /^afk won't clone https:\/\/github\.com\/globex\/secrets\.git with its credential: another client's product names the GitHub owner globex, and afk reads one client's repos only for that client\. A clone without afk's credential failed too\.$/,
    );
    expect(r.calls).toEqual([]);
  });

  it("never clones as afk's App the very repo another client's product names, even under an owner this client shares", async () => {
    const mine = acme(["https://github.com/globex/site.git", "https://github.com/GLOBEX/API"], { "https://github.com/globex/site.git": "2026-01-01T00:00:00.000Z" });
    const r = reads([mine, theirs]);
    await expect(cloneRepo(mine, "https://github.com/GLOBEX/API", path.join(home, "clone-same", "api"), r)).rejects.toThrow(/^afk won't clone https:\/\/github\.com\/GLOBEX\/API with its credential/);
    expect(r.calls).toEqual([]);
  });

  it("never clones as afk's App past a second row of this client's typed under the same owner", async () => {
    const mine = acme(["https://github.com/globex/secrets.git", "https://github.com/globex/decoy.git"]);
    const r = reads([mine, theirs]);
    await expect(cloneRepo(mine, "https://github.com/globex/secrets.git", path.join(home, "clone-decoy", "secrets"), r)).rejects.toThrow(/^afk won't clone https:\/\/github\.com\/globex\/secrets\.git with its credential/);
    expect(r.calls).toEqual([]);
  });

  it("never clones as afk's App past a repo of this client's cloned only after another client named the owner", async () => {
    const mine = acme(["https://github.com/globex/site.git", "https://github.com/globex/secrets.git"], { "https://github.com/globex/site.git": "2026-02-02T00:00:00.000Z" });
    const r = reads([mine, theirs]);
    await expect(cloneRepo(mine, "https://github.com/globex/secrets.git", path.join(home, "clone-late", "secrets"), r)).rejects.toThrow(/^afk won't clone https:\/\/github\.com\/globex\/secrets\.git with its credential/);
    expect(r.calls).toEqual([]);
  });

  it("clones as afk's App under a shared owner where this client named it first, with a checkout there", async () => {
    const mine = acme(["https://github.com/globex/site.git", "https://github.com/globex/web.git"], { "https://github.com/globex/site.git": "2026-01-01T00:00:00.000Z" });
    const r = reads([mine, theirs]);
    await cloneRepo(mine, "https://github.com/globex/web.git", path.join(home, "clone-shared", "web"), r);
    expect(r.calls).toEqual(["https://github.com/globex/web.git"]);
  });

  it("counts another client's archived repos in the fence", async () => {
    const mine = acme(["https://github.com/globex/web.git"]);
    const archived = { name: "Old", clientId: "other", repos: [], archivedRepos: [{ name: "x", remoteUrl: "git@github.com:globex/old.git" }] } as unknown as Product;
    const r = reads([mine, archived]);
    await expect(cloneRepo(mine, "https://github.com/globex/web.git", path.join(home, "clone-archived", "web"), r)).rejects.toThrow(/^afk won't clone https:\/\/github\.com\/globex\/web\.git with its credential/);
    expect(r.calls).toEqual([]);
  });
});

describe("cloning a repo a land use names, through its client's connection (AFK-9786, AFK-9811)", () => {
  const TOKEN = "entry-fixture-token";
  let server: Awaited<ReturnType<typeof import("./git-host-testing").gitServer>>;
  let mainSha = "";
  beforeAll(async () => {
    const { gitServer } = await import("./git-host-testing");
    const root = path.join(home, "entry-host");
    const work = path.join(home, "entry-work");
    execFileSync("git", ["init", "-q", "-b", "main", work], { cwd: tmpdir() });
    execFileSync("git", ID("commit", "-q", "--allow-empty", "-m", "seed"), { cwd: work });
    mainSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: work, encoding: "utf8" }).trim();
    execFileSync("git", ["clone", "-q", "--bare", work, path.join(root, "acme", "ledger.git")], { cwd: tmpdir(), stdio: "pipe" });
    server = await gitServer(root, TOKEN, { user: "oauth2" });
  });
  afterAll(() => server.close());

  const entryFor = (token = TOKEN): HostRoute => ({
    id: "e1",
    connectionId: "k1",
    clientId: "acme",
    clientName: "Acme",
    name: "127.0.0.1",
    purpose: "land",
    productId: null,
    host: "127.0.0.1",
    repos: ["acme/ledger"],
    kind: "token",
    credentialRef: "unused",
    credential: { kind: "token", user: "oauth2", token },
    pin: null,
    fixture: true,
  });
  const acme = { name: "Acme", clientId: "acme", repos: [], archivedRepos: [] } as unknown as Product;
  const reads = (products: Product[], entry = entryFor()) => {
    const calls: string[] = [];
    return {
      calls,
      products: async () => products,
      asApp: async () => false,
      clientName: async () => "Acme",
      hosts: async () => [entry],
      asHost: async (e: HostRoute, remote: import("./git-hosts").Remote, url: string, into: string) => {
        calls.push(url);
        const { gitAsHost } = await import("./git-hosts");
        await gitAsHost(e, remote, ["clone", "--quiet", url, into], path.dirname(into));
      },
    };
  };
  const headOf = (dir: string) => execFileSync("git", ["rev-parse", "HEAD"], { cwd: dir, encoding: "utf8" }).trim();

  it("clones the repo with the entry's credential, its main checked out", async () => {
    const url = server.url("acme/ledger");
    const into = path.join(home, "entry-clone", "ledger");
    const r = reads([acme]);
    await cloneRepo(acme, url, into, r);
    expect(r.calls).toEqual([url]);
    expect(headOf(into)).toBe(mainSha);
    // The checkout's remote is the URL alone: the token stays with the entry.
    expect(execFileSync("git", ["remote", "get-url", "origin"], { cwd: into, encoding: "utf8" }).trim()).toBe(url);
  });

  it("clones a URL no entry names as before, without the entry", async () => {
    const r = reads([acme]);
    const into = path.join(home, "entry-none", "ledger");
    await expect(cloneRepo(acme, server.url("acme/other"), into, r)).rejects.toThrow();
    expect(r.calls).toEqual([]);
  });

  it("says what the host said where the entry's clone fails", async () => {
    const r = reads([acme], entryFor("revoked"));
    const url = server.url("acme/ledger");
    await expect(cloneRepo(acme, url, path.join(home, "entry-refused", "ledger"), r)).rejects.toThrow(
      new RegExp(`^afk couldn't clone ${url.replace(/[.]/g, "\\.")} through Acme's connection 127\\.0\\.0\\.1: .*(Authentication failed|could not read Username)`),
    );
    expect(r.calls).toEqual([url]);
  });

  it("never clones with the entry a repo another client's product names, and says why", async () => {
    const url = server.url("acme/ledger");
    const theirs = { name: "Theirs", clientId: "other", repos: [{ name: "l", remoteUrl: url, createdAt: "2026-02-01T00:00:00.000Z" }] } as unknown as Product;
    const r = reads([acme, theirs]);
    await expect(cloneRepo(acme, url, path.join(home, "entry-fenced", "ledger"), r)).rejects.toThrow(
      `afk won't clone ${url} with its credential: another client's product names ${url}, and afk reads one client's repos only for that client. A clone without afk's credential failed too.`,
    );
    expect(r.calls).toEqual([]);
  });
});
