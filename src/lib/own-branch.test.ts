import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { ownBranch } from "./own-branch";

/**
 * A Do's branch, given with or without its `s/<ref>/` prefix (AFK-8207):
 * two replays on afk-tool passed `verify.branch` as they had pushed it, and
 * afk read `s/<ref>/s/<ref>/<branch>`.
 */
const sandbox = vi.hoisted(() => {
  const fs = require("node:fs");
  const p = require("node:path");
  const home = fs.mkdtempSync(p.join(require("node:os").tmpdir(), "afk-own-branch-"));
  process.env.AFK_HOME = home;
  return { home };
});

const db = { ...(await import("./store/bound/products")), ...(await import("./store/bound/sessions")), ...(await import("./store/bound/todo-writes")) };
const { BY_HUMAN } = await import("./domain/todos");
const { bareOf } = await import("./delivery/verdicts");
const { restTools } = await import("./tools/rest");

const AUTHOR = ["-c", "user.email=s@afk.invalid", "-c", "user.name=session"];
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

describe("ownBranch (AFK-8207)", () => {
  it("takes the session's own prefix off, and leaves any other name as given", () => {
    expect(ownBranch("AFK-1", "s/AFK-1/fix")).toBe("fix");
    expect(ownBranch("AFK-1", "fix")).toBe("fix");
    expect(ownBranch("AFK-1", "s/AFK-1/nested/fix")).toBe("nested/fix");
    // Another ref's branch stays another ref's, so it is still refused as not this Do's.
    expect(ownBranch("AFK-1", "s/AFK-2/fix")).toBe("s/AFK-2/fix");
    expect(ownBranch("AFK-1", "s/AFK-12/fix")).toBe("s/AFK-12/fix");
    // The prefix alone names no branch.
    expect(ownBranch("AFK-1", "s/AFK-1/")).toBe("s/AFK-1/");
  });
});

/** A product whose repo lands through `land`, a Do's todo, and its branch `a` pushed to afk's remote. */
async function world() {
  const p = await db.createProduct(`own branch ${Math.random().toString(36).slice(2)}`);
  const repo = await db.createProductRepo(p.id, "app");
  await db.updateProductRepo(p.id, "app", { lander: true });
  mkdirSync(repo.localPath, { recursive: true });
  git(repo.localPath, "init", "-q", "-b", "main");
  writeFileSync(path.join(repo.localPath, "README.md"), "hi\n");
  git(repo.localPath, "add", "-A");
  git(repo.localPath, ...AUTHOR, "commit", "-qm", "init");
  const product = (await db.getProduct(p.id))!;
  const bare = await bareOf(product, "app");
  const work = path.join(sandbox.home, `work-${product.slug}`);
  execFileSync("git", ["clone", "-q", bare, work], { cwd: sandbox.home });
  const todo = await db.createTodo(product.id, "Change a", BY_HUMAN);
  const session = await db.createSession("todo", todo.id, "Do", "do");
  writeFileSync(path.join(work, "a.txt"), "a\n");
  git(work, "add", "-A");
  git(work, ...AUTHOR, "commit", "-qm", "Change a");
  git(bare, "fetch", "-q", work, `+HEAD:refs/heads/s/${todo.ref}/a`);
  const hooks = { finish: () => {}, speaker: () => null, holdsCard: true } as never;
  const waitFor = restTools({ productId: product.id, sessionId: session.id, todoId: todo.id } as never, hooks).find((t) => t.name === "wait_for")!;
  return { todo, waitFor };
}

describe("wait_for({ verify }) reads one branch with or without its prefix (AFK-8207)", () => {
  it("asks the same branch's Verify either way", async () => {
    const bare = await world();
    const prefixed = await world();
    const asked = async (w: Awaited<ReturnType<typeof world>>, branch: string) =>
      JSON.parse((await w.waitFor.run({ verify: { repo: "app", branch, proof: "ran the suite" }, why: "its Verify" } as never)) as string).on;
    const plain = await asked(bare, "a");
    const given = await asked(prefixed, `s/${prefixed.todo.ref}/a`);
    expect(plain).toMatchObject({ kind: "verify", repo: "app", branch: "a" });
    expect(given).toMatchObject({ kind: "verify", repo: "app", branch: "a" });
  });

  it("still refuses another ref's branch as one afk's remote doesn't hold for this todo", async () => {
    const w = await world();
    await expect(w.waitFor.run({ verify: { repo: "app", branch: "s/AFK-999999/a", proof: "p" }, why: "its Verify" } as never)).rejects.toThrow();
  });
});
