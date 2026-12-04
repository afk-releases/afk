import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { BY_PLATFORM } from "./domain/todos";
import type { TerraformTargetSpec } from "./domain/releases";
import type { DoSessionHooks } from "./session-channels";
import type { HarnessTool } from "./harness-tool";

/*
 * AFK-7642. A Do that landed code a delivery target runs closes its own
 * todo done naming the todo that reads the change where it runs
 * (`live_check`), or why nothing will (`no_live_check`), on real git:
 * commits carrying the lander's `Afk-Todo` trailer on a bare main.
 */
const sandbox = vi.hoisted(() => {
  const fs = require("node:fs");
  const p = require("node:path");
  const home = fs.mkdtempSync(p.join(require("node:os").tmpdir(), "afk-close-live-check-"));
  process.env.AFK_HOME = home;
  return { home };
});

vi.mock("./shell-env", () => ({
  shellEnv: async () => ({ PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "" }),
}));

const db = { ...(await import("./store/bound/deliveries")), ...(await import("./store/bound/landings")), ...(await import("./store/bound/needs")), ...(await import("./store/bound/products")), ...(await import("./store/bound/todo-writes")) };
const { bareRepoPath, prepareBare } = await import("./git-remote");
const { productTools } = await import("./harness-mcp");
const { codeCommitsIn, isCode } = await import("./close-live-check");

const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.email=a@b", "-c", "user.name=a", ...args], { cwd, encoding: "utf8" }).trim();

let clock = Date.parse("2026-11-18T03:00:00Z");

/**
 * A product of two repos: `infra`, which its target `prd` runs, and
 * `notes`, which no target takes. A Do on a todo of it, whose landings
 * `land` makes as the lander would: a commit on main carrying the todo's
 * trailer, and a landed landing.
 */
async function world(main = "main") {
  const p = await db.createProduct(`close live check ${Math.random().toString(36).slice(2)}`);
  const work: Record<string, string> = {};
  for (const name of ["infra", "notes"]) {
    await db.createProductRepo(p.id, name);
    work[name] = path.join(sandbox.home, "work", p.slug, name);
    mkdirSync(work[name], { recursive: true });
    git(work[name], "init", "-q", "-b", main);
    git(work[name], "commit", "-q", "--allow-empty", "-m", "root");
  }
  const product = (await db.getProduct(p.id))!;
  for (const name of ["infra", "notes"]) await prepareBare(bareRepoPath(product.slug, name), work[name]);
  const prd: TerraformTargetSpec = { kind: "terraform", api: "stub://tfc", organization: "acme", workspace: `prd-${product.slug}`, repo: "infra", directory: ".", credential: path.join(sandbox.home, "tfc-token"), config: null, health: null };
  await db.putDeliveryTarget(product.id, "prd", prd);
  const todo = await db.createTodo(product.id, "Make the change", { creator: "agent" });

  /** Land `files` on `repo`'s main as `ref`'s commit, as the lander would; its full sha. */
  const land = async (repo: string, files: string[], ref = todo.ref): Promise<string> => {
    for (const f of files) {
      mkdirSync(path.dirname(path.join(work[repo], f)), { recursive: true });
      execFileSync("sh", ["-c", `echo ${Math.random()} >> "$1"`, "sh", path.join(work[repo], f)], { cwd: work[repo] });
    }
    git(work[repo], "add", "-A");
    git(work[repo], "commit", "-q", "-m", `Change ${files.join(", ")}`, "-m", `Afk-Todo: ${ref}`);
    const sha = git(work[repo], "rev-parse", "HEAD");
    git(bareRepoPath(product.slug, repo), "fetch", "-q", work[repo], `+refs/heads/${main}:refs/heads/${main}`);
    const l = await db.createLanding({ productId: product.id, repoName: repo, sessionId: null, ref, branch: "change", headSha: sha });
    await db.updateLanding(l.id, { state: "landed", landedSha: sha });
    return sha;
  };
  const deliver = async (version: string) => {
    const d = await db.recordEvaluation({ productId: product.id, target: "prd", version, changes: [], changeText: "", pins: {}, sessionId: null, job: "do" });
    clock += 60_000;
    await db.updateDelivery(d.id, { state: "delivered", finishedAt: new Date(clock).toISOString() });
  };

  const hooks = { finish: vi.fn(), speaker: () => null, holdsCard: true } satisfies DoSessionHooks;
  const tools = await productTools(product.id, "s-do", todo.id, { hooks });
  const tool = (name: string) => tools.find((t) => t.name === name) as HarnessTool;
  const close = (args: Record<string, string> = {}) => Promise.resolve().then(() => tool("close_todo").run({ todo_id: todo.ref, ...args } as never));
  /** An open todo of the product, as a live check would be filed. */
  const check = (title = "Read the change on prd") => db.createTodo(product.id, title, { creator: "agent" });
  const waitOn = (ref: string, commit: string) => Promise.resolve().then(() => tool("update_todo").run({ todo_id: ref, wait: { delivery: { target: "prd", repo: "infra", commit } } } as never));
  return { product, todo, land, deliver, close, check, waitOn, hooks };
}

describe("which changed paths are code", () => {
  it("leaves tests, eval cases and documents out, and keeps skills, starter texts and test helpers in", () => {
    for (const f of ["src/lib/a.test.ts", "src/b.spec.tsx", "e2e/walk.ts", "deploy/terraform/x.tftest.hcl", "src/lib/c.fixture.ts", "plugin/afk/evals/case/case.yaml", "plugin/afk/evals-by-command/case/graders/g.md", "docs/store/a.md", "README.md", "deploy/README.md", "AGENTS.md"]) {
      expect([f, isCode(f)]).toEqual([f, false]);
    }
    for (const f of ["src/lib/a.ts", "plugin/afk/skills/do-todo/SKILL.md", "src/lib/starter-texts/wave.md", "deploy/breakglass/commands/in.md", "src/lib/world-testing.ts", "deploy/hub/install.sh"]) {
      expect([f, isCode(f)]).toEqual([f, true]);
    }
  });

  it("reads only the commits whose trailer names the todo itself, newest first", () => {
    const log = ["", "aaa\x1fNewest\x1fAFK-71\n\nsrc/a.ts\n", "bbb\x1fTests only\x1fAFK-71\n\nsrc/a.test.ts\n", "ccc\x1fAnother todo\x1fAFK-710\n\nsrc/b.ts\n", "ddd\x1fOldest\x1fAFK-71\n\nsrc/c.ts\n"].join("\x1e");
    expect(codeCommitsIn(log, "AFK-71")).toEqual([{ sha: "aaa", subject: "Newest" }, { sha: "ddd", subject: "Oldest" }]);
  });
});

describe("closing a Do's own todo done after landing code a target runs", () => {
  it("refuses with neither, naming the commits and both arguments", async () => {
    const w = await world();
    const sha = await w.land("infra", ["main.tf"]);
    const refused = w.close();
    await expect(refused).rejects.toThrow(`- infra ${sha.slice(0, 7)} Change main.tf`);
    await expect(w.close()).rejects.toThrow(/live_check: the ref of an open todo[\s\S]*File it first with add_todo where none exists: its title names the work, opening with its verb, such as "Check that…" or "Read…", and says what it reads and where, and the ref of the todo you are closing goes in its body\.\n- no_live_check: why no delivery will show it/);
    expect((await db.getTodo(w.todo.id))!.state).toBe("open");
  });

  it("refuses with neither on a repo whose main is master, reading main as afk's remote names it (AFK-2617)", async () => {
    const w = await world("master");
    expect(git(bareRepoPath(w.product.slug, "infra"), "symbolic-ref", "HEAD")).toBe("refs/heads/master");
    const sha = await w.land("infra", ["main.tf"]);
    await expect(w.close()).rejects.toThrow(`- infra ${sha.slice(0, 7)} Change main.tf`);
    expect((await db.getTodo(w.todo.id))!.state).toBe("open");
  });

  it("closes naming a live check whose delivery wait carries the newest code it landed, and the body names it", async () => {
    const w = await world();
    await w.land("infra", ["main.tf"]);
    const sha = await w.land("infra", ["vars.tf"]);
    const live = await w.check();
    await w.waitOn(live.ref, sha);
    await w.close({ live_check: live.ref });
    const closed = (await db.getTodo(w.todo.id))!;
    expect(closed).toMatchObject({ state: "closed", outcome: "done" });
    expect(closed.body).toMatch(new RegExp(`\\*\\*Live check, named at close on .*:\\*\\* ${live.ref}\\.$`));
  });

  it("refuses a live check whose wait names an older commit, naming it and the newest", async () => {
    const w = await world();
    const older = await w.land("infra", ["main.tf"]);
    const newest = await w.land("infra", ["vars.tf"]);
    const live = await w.check();
    await w.waitOn(live.ref, older);
    await expect(w.close({ live_check: live.ref })).rejects.toThrow(`${live.ref} waits for prd to carry infra ${older.slice(0, 7)}, which doesn't carry ${newest.slice(0, 7)}`);
    // A refused close leaves the body as it was: the line is written once the close has.
    expect((await db.getTodo(w.todo.id))!).toMatchObject({ state: "open", body: w.todo.body });
  });

  it("closes saying why there is no live check, and the words reach the body", async () => {
    const w = await world();
    await w.land("infra", ["main.tf"]);
    await w.close({ no_live_check: "Only a shape no installation runs shows the harm; the suite drives the real functions." });
    const closed = (await db.getTodo(w.todo.id))!;
    expect(closed.state).toBe("closed");
    expect(closed.body).toContain(":** Only a shape no installation runs shows the harm; the suite drives the real functions.");
  });

  it("closes with neither where it landed only tests, documents and eval cases, or code no target takes", async () => {
    const w = await world();
    await w.land("infra", ["main.test.ts", "docs/how.md", "plugin/afk/evals/case/case.yaml"]);
    await w.land("notes", ["src/app.ts"]);
    // Another todo's code on the same main asks nothing of this one.
    await w.land("infra", ["main.tf"], "AFK-999999");
    await w.close();
    expect((await db.getTodo(w.todo.id))!.state).toBe("closed");
  });

  it("takes a live check held by an unmet need, but not one on the todo it closes, nor the todo itself", async () => {
    const w = await world();
    await w.land("infra", ["main.tf"]);
    const live = await w.check();
    await db.setTodoNeeds(BY_PLATFORM, live.id, [w.todo.ref]);
    await expect(w.close({ live_check: live.ref })).rejects.toThrow(`${live.ref} has no delivery wait and no unmet need`);
    await expect(w.close({ live_check: w.todo.ref })).rejects.toThrow(`live_check names ${w.todo.ref} itself`);
    const place = await w.check("Bring a place that shows the case");
    await db.setTodoNeeds(BY_PLATFORM, live.id, [w.todo.ref, place.ref]);
    await w.close({ live_check: live.ref });
    expect((await db.getTodo(w.todo.id))!.state).toBe("closed");
  });

  it("takes an open live check with no wait where a finished delivery already carries the code", async () => {
    const w = await world();
    const sha = await w.land("infra", ["main.tf"]);
    const live = await w.check();
    await expect(w.close({ live_check: live.ref })).rejects.toThrow(`set its wait on a delivery carrying infra ${sha.slice(0, 7)}`);
    await w.deliver(sha);
    await w.close({ live_check: live.ref });
    expect((await db.getTodo(w.todo.id))!.state).toBe("closed");
  });

  it("refuses both arguments at once, and closes wont_do with neither", async () => {
    const w = await world();
    await w.land("infra", ["main.tf"]);
    const live = await w.check();
    await expect(w.close({ live_check: live.ref, no_live_check: "both" })).rejects.toThrow("name one of live_check and no_live_check, not both");
    await w.close({ outcome: "wont_do" });
    expect((await db.getTodo(w.todo.id))!).toMatchObject({ state: "closed", outcome: "wont_do" });
  });
});
