import { describe, expect, it, vi } from "vitest";
import { setTodoNeeds } from "@/lib/store/bound/needs";
import { createProduct, createProductRepo, getTodo, setTodoOnActivity, setTodoAwait } from "@/lib/store/bound/products";
import { createTodo, setTodoState } from "@/lib/store/bound/todo-writes";
import { BY_HUMAN, type Todo, type TodoAwait, BY_PLATFORM } from "@/lib/domain/todos";
import { startable } from "./needs";
import { isAwaiting, liftedByHandLine, readAwait, sayAwait } from "./awaits";
import { KEY_VAULT_REFUSAL } from "./holds";
import { sweepAwaits, type AwaitWorld } from "./await-sweep";
import { bareRepoPath } from "./git-remote";
import { stuckWait } from "./delivery-lead";

// afk's main, a stand-in for the git read (AFK-11130): one commit on it, answered only for afk's own bare copy.
const afkMain = vi.hoisted(() => ({ slug: "", sha: "b42c2dd0eef2a4a0a98e431514cfdb1b504043f2" }));
vi.mock("./install-decider", async (actual) => ({
  ...(await actual<typeof import("./install-decider")>()),
  readAfkMain: async (copy: { bare: string }) => (copy.bare === bareRepoPath(afkMain.slug, "afk") ? { bare: copy.bare, tip: afkMain.sha } : null),
  onAfkMain: async (_main: unknown, sha: string) => (afkMain.sha.startsWith(sha) ? { on: true, sha: afkMain.sha } : { on: false, resolved: false }),
  holdsCommit: async () => false,
}));

/**
 * Waits (AFK-1180): a todo nobody is on waits on an install carrying a
 * commit, Colima's restart, a fixed check or a written condition, sits
 * outside the order while it waits, and lifts itself when what it waits on
 * happens — recording what lifted it.
 */

const SET = "2026-10-17T18:00:00.000Z";

function world(over: Partial<AwaitWorld> = {}): AwaitWorld & { lifted: ReturnType<typeof vi.fn> } {
  return {
    runningCommit: async () => null,
    carries: async () => false,
    check: async () => ({ passed: false }),
    ...over,
    lifted: vi.fn(async () => {}),
  } as AwaitWorld & { lifted: ReturnType<typeof vi.fn> };
}

async function waiting(title: string, wait: TodoAwait): Promise<Todo> {
  const product = await createProduct(`Waits ${title}`);
  const todo = await createTodo(product.id, title, BY_HUMAN);
  return (await setTodoAwait(BY_PLATFORM, todo.id, wait))!;
}

describe("a todo that waits", () => {
  it("sits outside the order while it waits, Ready or not, and is startable again once lifted", async () => {
    const todo = await waiting("Held", { kind: "written", condition: "the vendor answers" });
    expect(isAwaiting(todo)).toBe(true);
    expect(startable(todo, [])).toBe(false);
    const lifted = (await setTodoAwait(BY_PLATFORM, todo.id, null, liftedByHandLine(todo.awaits!, "Laurence", new Date(SET))))!;
    expect(lifted.awaits).toBeNull();
    expect(lifted.awaitLifted).toBe("Lifted by Laurence, 2026-10-17 18:00 UTC: it waited on the vendor answers.");
    expect(lifted.awaitLiftedAt).not.toBeNull();
    expect(startable(lifted, [])).toBe(true);
  });

  it("loses its wait on closing and on a Start by hand, which says so", async () => {
    const closing = await waiting("Closing", { kind: "install", commit: "b42c2dd" });
    expect((await setTodoState(BY_PLATFORM, closing.id, "closed"))!.awaits).toBeNull();
    const started = await waiting("Started", { kind: "install", commit: "b42c2dd" });
    const on = (await setTodoOnActivity(BY_PLATFORM, started.id, true))!;
    expect(on.awaits).toBeNull();
    expect(on.awaitLifted).toBe("Started by hand before its wait lifted.");
  });

  it("refuses a wait on a closed todo", async () => {
    const product = await createProduct("Waits closed");
    const todo = await createTodo(product.id, "Done already", BY_HUMAN);
    await setTodoState(BY_PLATFORM, todo.id, "closed");
    await expect(async () => setTodoAwait(BY_PLATFORM, todo.id, { kind: "written", condition: "x" })).rejects.toThrow(/closed/);
  });
});

describe("sweepAwaits", () => {
  /* AFK-936: on the real board, after the Install now carrying b42c2dd. */
  it("lifts an install wait once afk runs a commit that carries it, and ticks the ready sweep", async () => {
    const todo = await waiting("AFK-936's shape", { kind: "install", commit: "b42c2dd" });
    const carries = vi.fn(async (running: string, awaited: string) => running === "4ac7251a" && awaited === "b42c2dd");
    const before = world({ runningCommit: async () => "1111111", carries });
    expect(await sweepAwaits(before)).not.toContain(todo.ref);
    expect((await getTodo(todo.id))!.awaits).not.toBeNull();
    expect(before.lifted).not.toHaveBeenCalled();

    const after = world({ runningCommit: async () => "4ac7251a", carries });
    expect(await sweepAwaits(after, new Date(SET))).toContain(todo.ref);
    const lifted = (await getTodo(todo.id))!;
    expect(lifted.awaits).toBeNull();
    expect(lifted.awaitLifted).toBe("An install carrying b42c2dd: afk runs 4ac7251, which carries it. Lifted by afk, 2026-10-17 18:00 UTC.");
    expect(after.lifted).toHaveBeenCalledTimes(1);
    // Lifted is lifted: the next tick finds nothing to do.
    expect(await sweepAwaits(after)).not.toContain(todo.ref);
  });

  /* AFK-1014's shape, after Colima went (AFK-2282): nothing boots it, so a stored wait is met at once. */
  it("lifts a stored Colima wait at once", async () => {
    const todo = await waiting("AFK-1014's shape", { kind: "colima_restart", after: SET });
    expect(await sweepAwaits(world())).toContain(todo.ref);
    expect((await getTodo(todo.id))!.awaitLifted).toMatch(/^Colima's VM restarting after 2026-10-17 18:00 UTC: Colima is gone \(AFK-2282\)/);
  });

  it("lifts a check wait when its fixed check passes, and leaves it where the check can't run", async () => {
    const wait: TodoAwait = { kind: "check", check: { kind: "credential", scope: "product", name: "STRIPE_TEST_KEY" } };
    const todo = await waiting("Key", wait);
    expect(await sweepAwaits(world({ check: async () => ({ passed: false, error: "az is not logged in" }) }))).not.toContain(todo.ref);
    expect(await sweepAwaits(world({ check: async () => ({ passed: false }) }))).not.toContain(todo.ref);
    expect(await sweepAwaits(world({ check: async () => ({ passed: true }) }))).toContain(todo.ref);
    expect((await getTodo(todo.id))!.awaitLifted).toMatch(/^STRIPE_TEST_KEY on the product's Credentials card: the platform's check passed\./);
  });

  /* AFK-1067: once AWS serves the models — a written condition, since no
     check the board runs reads it (settled with AFK-1123). */
  it("never lifts a written condition itself: a person or the filer does", async () => {
    const todo = await waiting("AFK-1067's shape", { kind: "written", condition: "AWS serves the 5.x models to the probe's account" });
    const all = world({ runningCommit: async () => "4ac7251a", carries: async () => true, check: async () => ({ passed: true }) });
    expect(await sweepAwaits(all)).not.toContain(todo.ref);
    expect((await getTodo(todo.id))!.awaits).toEqual({ kind: "written", condition: "AWS serves the 5.x models to the probe's account" });
  });

  /* AFK-736: its need on TILL-196 is the event, and the GitHub re-check is written. */
  it("holds a todo with a need and a written condition until both are met", async () => {
    const todo = await waiting("AFK-736's shape", { kind: "written", condition: "no workflow on till-api or till-ios pushes main" });
    const need = await createTodo(todo.productId, "TILL-196's shape", BY_HUMAN);
    await setTodoNeeds(BY_PLATFORM, todo.id, [need.id]);
    const needOpen = [{ state: "open" as const, outcome: null }];
    const needDone = [{ state: "closed" as const, outcome: "done" as const }];
    expect(startable((await getTodo(todo.id))!, needOpen)).toBe(false);
    await setTodoState(BY_PLATFORM, need.id, "closed", "done");
    expect(startable((await getTodo(todo.id))!, needDone)).toBe(false);
    const lifted = (await setTodoAwait(BY_PLATFORM, todo.id, null, "Lifted by hand."))!;
    expect(startable(lifted, needDone)).toBe(true);
  });

  /* AFK-11130: AFK-10738's Do waited on cffafb18, a release build's id, which no install ever carried. */
  it("marks an unmet install wait on a commit off afk's main as one nothing will lift, which the stuck walk lists at once, and leaves the rest", async () => {
    const saved = process.env.AFK_HISTORY_PLATFORM;
    const afk = await createProduct(`afk-11130 await ${Math.random().toString(36).slice(2, 8)}`);
    await createProductRepo(afk.id, "afk");
    afkMain.slug = afk.slug!;
    process.env.AFK_HISTORY_PLATFORM = afk.slug!;
    try {
      const off = await waiting("Off main", { kind: "install", commit: "cffafb18" });
      const on = await waiting("On main", { kind: "install", commit: afkMain.sha });
      expect(await sweepAwaits(world({ runningCommit: async () => "1111111" }), new Date(SET))).not.toContain(off.ref);
      const marked = (await getTodo(off.id))!;
      const why = "cffafb18 is no commit of afk's, so no install of afk will ever carry it: name the commit of afk's main an install must carry instead";
      expect(marked.awaits).toEqual({ kind: "install", commit: "cffafb18", impossible: why });
      expect(stuckWait({ ...marked, awaitRecheckOn: "2099-01-01" }, new Date(SET))).toBe(why);
      expect((await getTodo(on.id))!.awaits).toEqual({ kind: "install", commit: afkMain.sha });
      // Where afk's main can't be read, nothing is marked.
      process.env.AFK_HISTORY_PLATFORM = `${afk.slug}-elsewhere`;
      const unread = await waiting("Unread", { kind: "install", commit: "cffafb18" });
      await sweepAwaits(world({ runningCommit: async () => "1111111" }));
      expect((await getTodo(unread.id))!.awaits).toEqual({ kind: "install", commit: "cffafb18" });
    } finally {
      if (saved === undefined) delete process.env.AFK_HISTORY_PLATFORM;
      else process.env.AFK_HISTORY_PLATFORM = saved;
    }
  });

  /* AFK-654's rule: a wait changed or lifted while the sweep read it stays as it is. */
  it("does not lift a wait that changed between the read and the write", async () => {
    const todo = await waiting("Moved", { kind: "install", commit: "b42c2dd" });
    const changing = world({
      runningCommit: async () => "4ac7251a",
      carries: async () => {
        await setTodoAwait(BY_PLATFORM, todo.id, { kind: "install", commit: "ffffffff" });
        return true;
      },
    });
    expect(await sweepAwaits(changing)).not.toContain(todo.ref);
    expect((await getTodo(todo.id))!.awaits).toEqual({ kind: "install", commit: "ffffffff" });
  });
});

describe("readAwait", () => {
  it("reads exactly one kind", () => {
    expect(readAwait({ install: "B42C2DD" })).toEqual({ wait: { kind: "install", commit: "b42c2dd" } });
    // afk reads no Key Vault (AFK-4533), so a Key Vault wait is no wait at all.
    expect(readAwait({ key_vault: { vault: "kv-afk", secret: "stripe-key" } })).toEqual({ error: KEY_VAULT_REFUSAL });
    expect(readAwait({ written: "  the vendor answers " })).toEqual({ wait: { kind: "written", condition: "the vendor answers" } });
    expect(readAwait({})).toHaveProperty("error");
    expect(readAwait({ install: "b42c2dd", written: "and this" })).toHaveProperty("error");
    expect(readAwait({ install: "main" })).toHaveProperty("error");
  });

  it("names each kind for the page", () => {
    expect(sayAwait({ kind: "install", commit: "b42c2dd0123" })).toBe("An install carrying b42c2dd");
    expect(sayAwait({ kind: "colima_restart", after: SET })).toBe("Colima's VM restarting after 2026-10-17 18:00 UTC");
    expect(sayAwait({ kind: "check", check: { kind: "key_vault_secret", vault: "kv", secret: "s" } })).toBe("The secret s in Key Vault kv");
  });
});
