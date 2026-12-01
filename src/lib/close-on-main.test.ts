import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { createLanding, updateLanding } from "@/lib/store/bound/landings";
import { createProduct, createProductRepo, getProduct, getTodo } from "@/lib/store/bound/products";
import { createTodo } from "@/lib/store/bound/todo-writes";
import { BY_HUMAN } from "@/lib/domain/todos";
import { productTools } from "@/lib/harness-mcp";
import { bareRepoPath, prepareBare } from "./git-remote";
import { workOffMain } from "./close-on-main";
import { pushPrefix } from "./push-hook";
import type { DoSessionHooks } from "./session-channels";
import type { HarnessTool } from "./harness-tool";

/*
 * AFK-1557. A Do closes its own todo done only once what it pushed to afk's
 * remote is on main: TODO-4's Do on a hub had its push to main refused,
 * deleted its one branch and closed done with main at its root commit.
 */

const scratch = mkdtempSync(path.join(tmpdir(), "afk-close-on-main-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.email=a@b", "-c", "user.name=a", ...args], { cwd, encoding: "utf8" }).trim();
}

/** A product with one repo on afk's remote, main one commit in, and a Do on a todo. */
async function world() {
  const product = await createProduct(`Close on main ${Math.random().toString(36).slice(2)}`);
  await createProductRepo(product.id, "app");
  const todo = await createTodo(product.id, "Make the change", BY_HUMAN);
  const work = mkdtempSync(path.join(scratch, "work-"));
  git(work, "init", "-q", "-b", "main");
  git(work, "commit", "-q", "--allow-empty", "-m", "root");
  const bare = bareRepoPath(product.slug, "app");
  rmSync(bare, { recursive: true, force: true });
  await prepareBare(bare, work);
  git(work, "commit", "-q", "--allow-empty", "-m", "the work");
  // A push as afk's remote takes it: the hook reads the session's namespace.
  const push = (refspec: string) =>
    spawnSync("git", ["push", "-q", bare, refspec], { cwd: work, env: { ...process.env, AFK_PUSH_PREFIX: pushPrefix(todo.ref) }, encoding: "utf8" });
  const hooks = { finish: vi.fn(), speaker: () => null, holdsCard: true } satisfies DoSessionHooks;
  const tools = await productTools(product.id, "s-do", todo.id, { hooks });
  const close = (outcome?: "done" | "wont_do") =>
    (tools.find((t) => t.name === "close_todo") as HarnessTool).run({ todo_id: todo.ref, ...(outcome ? { outcome } : {}) } as never);
  return { product, todo, work, bare, push, close, hooks };
}

describe("closing a Do's own todo done", () => {
  it("closes as before once its branch is on main", async () => {
    const w = await world();
    expect(w.push(`HEAD:refs/heads/s/${w.todo.ref}/change`).status).toBe(0);
    // Landed: main carries it (here by hand, as a repo off the lander lands).
    git(w.bare, "update-ref", "refs/heads/main", git(w.work, "rev-parse", "HEAD"));
    await w.close();
    expect((await getTodo(w.todo.id))!).toMatchObject({ state: "closed", outcome: "done" });
    expect(w.hooks.finish).toHaveBeenCalledTimes(1);
  });

  it("closes as before when it pushed nothing", async () => {
    const w = await world();
    await w.close();
    expect((await getTodo(w.todo.id))!.state).toBe("closed");
  });

  it("refuses while a branch under its namespace is off main, and closes once it's gone", async () => {
    const w = await world();
    expect(w.push(`HEAD:refs/heads/s/${w.todo.ref}/change`).status).toBe(0);
    await expect(w.close()).rejects.toThrow(`app: s/${w.todo.ref}/change is on afk's remote and main doesn't carry it`);
    // With its tip, which a park names on the todo (AFK-7028).
    expect(await workOffMain((await getProduct(w.product.id))!, w.todo.ref, async () => null)).toEqual([{ repo: "app", branch: `s/${w.todo.ref}/change`, head: git(w.work, "rev-parse", "HEAD") }]);
    expect((await getTodo(w.todo.id))!.state).toBe("open");
    expect(w.hooks.finish).not.toHaveBeenCalled();
    expect(w.push(`:refs/heads/s/${w.todo.ref}/change`).status).toBe(0);
    await w.close();
    expect((await getTodo(w.todo.id))!.state).toBe("closed");
  });

  it("refuses after afk's remote refused its push to main, even with its branch deleted (TODO-4)", async () => {
    const w = await world();
    expect(w.push(`HEAD:refs/heads/s/${w.todo.ref}/readme`).status).toBe(0);
    const refused = w.push("HEAD:refs/heads/main");
    expect(refused.status).not.toBe(0);
    expect(refused.stderr).toContain("not yours to push");
    expect(w.push(`:refs/heads/s/${w.todo.ref}/readme`).status).toBe(0);
    await expect(w.close()).rejects.toThrow(/afk's remote refused your push to main at .*nothing from s\/.* has landed there since/);
    expect((await getTodo(w.todo.id))!.state).toBe("open");
    // Won't do is still open to it.
    await w.close("wont_do");
    expect((await getTodo(w.todo.id))!).toMatchObject({ state: "closed", outcome: "wont_do" });
  });

  it("closes after a refused push once a landing from its namespace lands there", async () => {
    const w = await world();
    expect(w.push("HEAD:refs/heads/main").status).not.toBe(0);
    await expect(w.close()).rejects.toThrow(/refused your push to main/);
    await new Promise((r) => setTimeout(r, 1100));
    const landing = await createLanding({ productId: w.product.id, repoName: "app", sessionId: null, ref: w.todo.ref, branch: "change", headSha: "a" });
    await updateLanding(landing.id, { state: "landed", landedSha: "b" });
    await w.close();
    expect((await getTodo(w.todo.id))!.state).toBe("closed");
  });

  it("closes after a refused push once main carries the commit it pushed", async () => {
    const w = await world();
    expect(w.push("HEAD:refs/heads/main").status).not.toBe(0);
    expect(w.push(`HEAD:refs/heads/s/${w.todo.ref}/change`).status).toBe(0);
    git(w.bare, "update-ref", "refs/heads/main", git(w.work, "rev-parse", "HEAD"));
    await w.close();
    expect((await getTodo(w.todo.id))!.state).toBe("closed");
  });
});
