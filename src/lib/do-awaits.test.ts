import { BY_PLATFORM } from "./domain/todos";
import { describe, expect, it, vi } from "vitest";
import type { TodoWait } from "./domain/todos";
import type { HarnessTool, TextTool } from "./harness-tool";
import { conditionWorld } from "./condition-world.fixture";

/**
 * A parked Do waiting on what a Backlog todo can (AFK-2247): an install of
 * afk, Colima's restart, a check, a written condition. Each parks through
 * `wait_for` with update_todo's inputs, sits in its column, and is revived
 * when the park sweep reads it met, as the await sweep would lift it; a
 * written one is met by nothing but a Start or a message.
 */
vi.hoisted(() => {
  const fs = require("node:fs");
  const p = require("node:path");
  process.env.AFK_HOME = fs.mkdtempSync(p.join(require("node:os").tmpdir(), "afk-do-awaits-"));
});

// The commit this process runs, which a dev server reads from its working directory's git: none here, so no git runs at
// the repo's root for an install's wait (AFK-14727).
vi.mock("./await-sweep", async (actual) => {
  const real = await actual<typeof import("./await-sweep")>();
  return { ...real, platformWorld: { ...real.platformWorld, runningCommit: async () => null } };
});

const db = { ...(await import("./store/bound/products")), ...(await import("./store/bound/sessions")), ...(await import("./store/bound/todo-writes")) };
const { productTools } = await import("./harness-mcp");
const { parkSweep } = await import("./park-sweep");
const { columnFor } = await import("./activity");
const { restRevivalMessage } = await import("./wakes");
const { dayKey } = await import("./board-calendar");

const C = "0123456789abcdef0123456789abcdef01234567";
const LATER = (() => {
  const d = new Date(`${dayKey(new Date())}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 10);
  return d.toISOString().slice(0, 10);
})();

/** A Do on a todo of a product of its own, ended and ready to park. */
async function parkable() {
  const product = await db.createProduct(`do awaits ${Math.random().toString(36).slice(2)}`);
  const todo = await db.createTodo(product.id, "Wait on the world", { creator: "agent" });
  await db.setTodoOnActivity(BY_PLATFORM, todo.id, true);
  const row = await db.createSession("todo", todo.id, "Do", "do");
  await db.appendSessionEvent(row.id, "session_ended", { by: "finished" });
  const hooks = { finish: vi.fn(), speaker: () => null, holdsCard: true as const };
  const tools: HarnessTool[] = await productTools(product.id, row.id, todo.id, { hooks });
  const waitFor = (args: Record<string, unknown>) =>
    Promise.resolve().then(() => (tools.find((t) => t.name === "wait_for") as TextTool).run({ why: "the world", ...args } as never));
  return { todo, hooks, waitFor };
}

/** The park sweep with a world this suite scripts: what is installed, which checks pass. */
function sweepWorld(met: { installed?: boolean; passing?: boolean }) {
  return {
    liveTodoIds: async () => new Set<string>(),
    healthRead: async () => ({ read: { state: "unanswered" as const, why: "unread" }, environment: null }),
    healthCarries: async () => false,
    conditions: conditionWorld({
      runningCommit: async () => "running",
      carries: async () => met.installed ?? false,
      check: async () => ({ passed: met.passing ?? false }),
    }),
    surface: async () => true,
    nudge: () => {},
    deliverHeld: () => {},
  };
}

async function waitOf(id: string): Promise<TodoWait> {
  return (await db.getTodo(id))!.waitOn!;
}

describe("wait_for on what a Backlog todo can wait on", () => {
  const cases = [
    {
      kind: "install",
      args: { install: C.slice(0, 9).toUpperCase() },
      parked: { kind: "install", commit: C.slice(0, 9) },
      column: "needs_you",
      met: { installed: true },
      said: `afk runs an install carrying ${C.slice(0, 7)}`,
    },
    {
      kind: "check (credential)",
      args: { credential: { scope: "client", name: "GOOGLE_KEY" } },
      parked: { kind: "check", check: { kind: "credential", scope: "client", name: "GOOGLE_KEY" } },
      column: "blocked",
      met: { passing: true },
      said: "the platform's check of what you waited on has passed",
    },
  ] as const;

  for (const c of cases) {
    it(`parks a Do on ${c.kind}, in its column, and revives it once the sweep reads it met`, async () => {
      const { todo, hooks, waitFor } = await parkable();
      await waitFor(c.args);
      expect(hooks.finish).toHaveBeenCalled();
      const parked = (await db.getTodo(todo.id))!;
      expect(parked.waitOn).toMatchObject(c.parked);
      expect(columnFor(parked, null)).toBe(c.column);

      // Not met: the sweep leaves it parked and nothing revives it.
      expect((await parkSweep(sweepWorld({}), Date.now())).met).not.toContain(todo.id);
      expect((await db.listDueRests(new Date().toISOString())).map((t) => t.id)).not.toContain(todo.id);

      // Met: stamped, due to the ready sweep, and told what happened.
      expect((await parkSweep(sweepWorld(c.met), Date.now())).met).toContain(todo.id);
      expect((await db.listDueRests(new Date().toISOString())).map((t) => t.id)).toContain(todo.id);
      expect(restRevivalMessage((await db.getTodo(todo.id))!)).toContain(`has happened — ${c.said} —`);
    });
  }

  it("parks a Do on a written condition with its re-check date, in Blocked, which no sweep meets", async () => {
    const { todo, waitFor } = await parkable();
    await waitFor({ written: "Google raises the project's quota", recheck_on: LATER });
    expect(await waitOf(todo.id)).toEqual({ kind: "written", condition: "Google raises the project's quota", recheckOn: LATER });
    expect(columnFor((await db.getTodo(todo.id))!, null)).toBe("blocked");
    expect((await parkSweep(sweepWorld({ installed: true, passing: true }), Date.now())).met).not.toContain(todo.id);
    expect((await db.getTodo(todo.id))!.waitMetAt).toBeNull();
  });

  it("refuses what update_todo's wait refuses: a written wait with no date, a date not ahead, a bad commit, two at once, a date alone", async () => {
    const { hooks, waitFor } = await parkable();
    await expect(waitFor({ written: "the quota" })).rejects.toThrow(/a written wait carries recheck_on/);
    await expect(waitFor({ written: "the quota", recheck_on: dayKey(new Date()) })).rejects.toThrow(/is not after today/);
    await expect(waitFor({ install: "not-a-sha" })).rejects.toThrow(/is not a commit/);
    await expect(waitFor({ install: C, written: "and this", recheck_on: LATER })).rejects.toThrow(/name exactly one/);
    await expect(waitFor({ recheck_on: LATER, todo: "AFK-1" })).rejects.toThrow(/recheck_on dates an install/);
    expect(hooks.finish).not.toHaveBeenCalled();
  });
});
