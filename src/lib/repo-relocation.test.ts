import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { HarnessSession } from "./domain/sessions";

/**
 * Moving and renaming a repo (AFK-18). The directory is half of it, so these
 * run against a sandbox AFK_HOME — set before anything reads it at load — and
 * a stand-in session manager whose live list each test chooses.
 */
const live = vi.hoisted(() => {
  process.env.AFK_HOME = require("node:fs").mkdtempSync(
    require("node:path").join(require("node:os").tmpdir(), "afk-relocate-"),
  );
  return { sessions: [] as Partial<HarnessSession>[] };
});

vi.mock("./live-status", () => ({
  liveStatus: {
    withLiveStatus: () => live.sessions,
  },
}));
vi.mock("./live-sessions", () => ({
  liveSessions: {
    listLive: () => live.sessions.map((s) => ({ id: s.id, status: s.status })),
  },
}));

// A real login-shell probe costs seconds against a five-second test:
// stubbed, with a real PATH so git is found.
vi.mock("./shell-env", () => ({
  shellEnv: async () => ({ PATH: process.env.PATH ?? "/usr/bin:/bin" }),
}));

const db = { ...(await import("./store/bound/products")), ...(await import("./store/bound/sessions")) };
const { productTools } = await import("./harness-mcp");
const { clientDocsTools } = await import("./tools/surfaces");
const { relocateRepo } = await import("./product-workspace");
const { bareRepoPath, prepareBare } = await import("./git-remote");

function tool(tools: { name: string; run: (a: never) => unknown }[], name: string) {
  const t = tools.find((x) => x.name === name);
  if (!t) throw new Error(`no ${name}`);
  return (args: object) => Promise.resolve(t.run(args as never)).then((r) => JSON.parse(r as string));
}

async function product(name: string) {
  const p = await db.createProduct(`${name} ${Math.random().toString(36).slice(2)}`);
  await db.createProductRepo(p.id, "home");
  return p;
}

/** A real checkout with one commit, at the repo's derived path. */
async function checkout(productId: string, name: string) {
  const repo = await db.createProductRepo(productId, name);
  mkdirSync(repo.localPath, { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: repo.localPath });
  writeFileSync(path.join(repo.localPath, "README"), "hi\n");
  execFileSync("git", ["add", "."], { cwd: repo.localPath });
  execFileSync(
    "git",
    ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "init"],
    { cwd: repo.localPath },
  );
  return repo;
}

beforeEach(() => {
  live.sessions = [];
});

describe("move_repo", () => {
  it("moves the row and the checkout into the target", async () => {
    const from = await product("From");
    const to = await product("To");
    const repo = await checkout(from.id, "api");

    const result = await tool(await productTools(from.id, "me"), "move_repo")({
      repo: "api",
      to_product_id: to.id,
    });

    expect(result).toMatchObject({ name: "api", productId: to.id, cloned: true });
    expect(existsSync(repo.localPath)).toBe(false);
    expect(existsSync(path.join(result.localPath, ".git"))).toBe(true);
    expect((await db.getProduct(from.id))!.repos.map((r) => r.name)).toEqual(["home"]);
    const target = (await db.getProduct(to.id))!;
    expect(target.repos.map((r) => r.name)).toEqual(["home", "api"]);
  });

  it("moves a repo with no checkout as a row alone", async () => {
    const from = await product("From");
    const to = await product("To");
    await db.createProductRepo(from.id, "never-cloned");
    const result = await tool(await productTools(from.id, "me"), "move_repo")({
      repo: "never-cloned",
      to_product_id: to.id,
      name: "renamed",
    });
    expect(result).toMatchObject({ name: "renamed", productId: to.id, cloned: false });
  });

  it("is on the client surface, naming the source product", async () => {
    const from = await product("From");
    const to = await product("To");
    await checkout(from.id, "api");
    // A client session reaches its own client's products (AFK-993).
    const session = await db.createSession("client", "personal", "a client session");
    const result = await tool(clientDocsTools("personal", session.id), "move_repo")({
      product_id: from.id,
      repo: "api",
      to_product_id: to.id,
    });
    expect(result).toMatchObject({ name: "api", productId: to.id, cloned: true });
  });

  it("refuses while another session is live on the source, but not for the caller", async () => {
    const from = await product("From");
    const to = await product("To");
    const repo = await checkout(from.id, "api");
    live.sessions = [{ id: "other", ref: "AFK-9", title: "x", status: "running" }];
    await expect(
      tool(await productTools(from.id, "me"), "move_repo")({ repo: "api", to_product_id: to.id }),
    ).rejects.toThrow(/1 live session \(AFK-9\)/);
    expect(existsSync(repo.localPath)).toBe(true);
    expect(await db.getProductRepo(from.id, "api")).not.toBeNull();

    live.sessions = [{ id: "me", ref: null, title: "me", status: "running" }];
    await tool(await productTools(from.id, "me"), "move_repo")({ repo: "api", to_product_id: to.id });
    expect(await db.getProductRepo(to.id, "api")).not.toBeNull();
  });

  it("refuses a name the target already has, and the source's last repo", async () => {
    const from = await product("From");
    const to = await product("To");
    await expect(
      relocateRepo(from.id, "home", { productId: to.id, name: "elsewhere" }, { liveSessions: async () => [] }),
    ).rejects.toThrow(/last repo/);
    await db.createProductRepo(from.id, "api");
    await expect(
      relocateRepo(from.id, "api", { productId: to.id, name: "home" }, { liveSessions: async () => [] }),
    ).rejects.toThrow(/already has a repo named "home"/);
  });

  it("refuses when the destination directory already exists", async () => {
    const from = await product("From");
    const to = await product("To");
    const repo = await checkout(from.id, "api");
    mkdirSync(path.join((await db.getProduct(to.id))!.workspacePath, "api"), { recursive: true });
    await expect(
      relocateRepo(from.id, "api", { productId: to.id }, { liveSessions: async () => [] }),
    ).rejects.toThrow(/already exists/);
    expect((await db.getProductRepo(from.id, "api"))!.localPath).toBe(repo.localPath);
  });

  it("refuses an archived repo", async () => {
    const from = await product("From");
    const to = await product("To");
    await db.createProductRepo(from.id, "old");
    await db.setProductRepoArchived(from.id, "old", true);
    await expect(
      relocateRepo(from.id, "old", { productId: to.id }, { liveSessions: async () => [] }),
    ).rejects.toThrow(/archived/);
  });
});

describe("rename_repo", () => {
  it("renames the row and the directory", async () => {
    const p = await product("Solo");
    const repo = await checkout(p.id, "platform-poc");
    const result = await tool(await productTools(p.id, "me"), "rename_repo")({
      repo: "platform-poc",
      name: "Platform POC mono",
    });
    expect(result).toMatchObject({ name: "platform-poc-mono", cloned: true });
    expect(existsSync(repo.localPath)).toBe(false);
  });

  it("refuses a rename to the name it already has", async () => {
    const p = await product("Solo");
    await expect(
      relocateRepo(p.id, "home", { name: "home" }, { liveSessions: async () => [] }),
    ).rejects.toThrow(/already called that/);
  });

  it("repairs a linked worktree left pointing at the old checkout", async () => {
    const p = await product("Wt");
    const repo = await checkout(p.id, "api");
    const wt = mkdtempSync(path.join(tmpdir(), "afk-wt-"));
    execFileSync("git", ["worktree", "add", "-q", path.join(wt, "w"), "-b", "w"], {
      cwd: repo.localPath,
    });
    const result = await relocateRepo(p.id, "api", { name: "core" }, { liveSessions: async () => [] });
    const status = execFileSync("git", ["status", "--short"], {
      cwd: path.join(wt, "w"),
      encoding: "utf8",
    });
    expect(status).toBe("");
    expect(result.repo.localPath).toMatch(/core$/);
  });
});

describe("a name the target has registered", () => {
  it("is refused in the store's words, not as a stray directory", async () => {
    const p = await product("Clash");
    await checkout(p.id, "site");
    await checkout(p.id, "core");
    await expect(
      relocateRepo(p.id, "site", { name: "core" }, { liveSessions: async () => [] }),
    ).rejects.toThrow(/already has a repo named "core"/);
  });
});

/*
 * AFK-4000: the repo's bare repo on afk's remote moves with its checkout, so
 * a Do's `s/` branch pushed before the move answers at the new address, and
 * the old address holds nothing a later repo of that name could inherit.
 */
describe("the bare repo on afk's remote", () => {
  /** A bare made from the checkout, as a request makes it, with a Do's branch in it. */
  async function served(slug: string, repo: { name: string; localPath: string }) {
    const bare = bareRepoPath(slug, repo.name);
    await prepareBare(bare, repo.localPath);
    // Written as the mirror writes, with a fetch: the push hook wants a session's token.
    execFileSync("git", ["fetch", "-q", repo.localPath, "HEAD:refs/heads/s/AFK-1/work"], { cwd: bare });
    return bare;
  }

  function refs(bare: string): string[] {
    return execFileSync("git", ["for-each-ref", "--format=%(refname)"], { cwd: bare, encoding: "utf8" })
      .split("\n")
      .filter(Boolean)
      .sort();
  }

  it("moves with a rename, main and s/ branches and all", async () => {
    const p = await product("Bare");
    const repo = await checkout(p.id, "api");
    const old = await served(p.slug, repo);
    const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo.localPath, encoding: "utf8" }).trim();

    await relocateRepo(p.id, "api", { name: "core" }, { liveSessions: async () => [] });

    const moved = bareRepoPath(p.slug, "core");
    expect(existsSync(old)).toBe(false);
    expect(refs(moved)).toEqual(expect.arrayContaining(["refs/heads/s/AFK-1/work"]));
    const tip = execFileSync("git", ["rev-parse", "HEAD"], { cwd: moved, encoding: "utf8" }).trim();
    expect(tip).toBe(head);
  });

  it("moves with a move to another product", async () => {
    const from = await product("From");
    const to = await product("To");
    const repo = await checkout(from.id, "api");
    const old = await served(from.slug, repo);

    await relocateRepo(from.id, "api", { productId: to.id }, { liveSessions: async () => [] });

    expect(existsSync(old)).toBe(false);
    expect(refs(bareRepoPath(to.slug, "api"))).toEqual(expect.arrayContaining(["refs/heads/s/AFK-1/work"]));
  });

  it("moves for a repo with no checkout", async () => {
    const p = await product("Rowonly");
    await db.createProductRepo(p.id, "ghost");
    const old = bareRepoPath(p.slug, "ghost");
    execFileSync("git", ["init", "-q", "--bare", old], { cwd: tmpdir() });

    await relocateRepo(p.id, "ghost", { name: "spirit" }, { liveSessions: async () => [] });

    expect(existsSync(old)).toBe(false);
    expect(existsSync(path.join(bareRepoPath(p.slug, "spirit"), "HEAD"))).toBe(true);
  });

  it("refuses a bare already at the new address, and leaves everything where it was", async () => {
    const p = await product("Stale");
    const repo = await checkout(p.id, "api");
    const old = await served(p.slug, repo);
    const stale = bareRepoPath(p.slug, "core");
    execFileSync("git", ["init", "-q", "--bare", stale], { cwd: tmpdir() });

    await expect(
      relocateRepo(p.id, "api", { name: "core" }, { liveSessions: async () => [] }),
    ).rejects.toThrow(/already holds a bare repo/);

    expect(refs(old)).toEqual(expect.arrayContaining(["refs/heads/s/AFK-1/work"]));
    expect(refs(stale)).toEqual([]);
    expect(existsSync(path.join(repo.localPath, ".git"))).toBe(true);
    expect((await db.getProductRepo(p.id, "api"))!.localPath).toBe(repo.localPath);
    expect(await db.getProductRepo(p.id, "core")).toBeNull();
  });

  it("puts the checkout and the row back where the bare cannot move", async () => {
    const from = await product("From");
    const to = await product("To");
    const repo = await checkout(from.id, "api");
    const old = await served(from.slug, repo);
    // A file where the target's directory of bare repos would go.
    writeFileSync(path.dirname(bareRepoPath(to.slug, "api")), "not a directory\n");

    await expect(
      relocateRepo(from.id, "api", { productId: to.id }, { liveSessions: async () => [] }),
    ).rejects.toThrow();

    expect(refs(old)).toEqual(expect.arrayContaining(["refs/heads/s/AFK-1/work"]));
    expect(existsSync(path.join(repo.localPath, ".git"))).toBe(true);
    expect((await db.getProductRepo(from.id, "api"))!.localPath).toBe(repo.localPath);
    expect(await db.getProductRepo(to.id, "api")).toBeNull();
  });
});
