import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createProduct, getTodo, setTodoOnActivity } from "@/lib/store/bound/products";
import { createSession } from "@/lib/store/bound/sessions";
import { createTodo } from "@/lib/store/bound/todo-writes";
import { createVerification, getVerification, startVerification } from "@/lib/store/bound/verifications";
import { type Verification } from "@/lib/domain/chrome-status";
import { type SessionStatus } from "@/lib/domain/sessions";
import { BY_HUMAN, BY_PLATFORM } from "@/lib/domain/todos";
import { setLocalCeiling } from "./capacity";
import { log } from "./log";
import { sweep, type SweepWorld } from "./ready-sweep";
import { startBackoffMs } from "./start-failure";
import { preparedBoard } from "./store/prepared-state";
import { requeueUnstartedVerify } from "./verify";

/**
 * A queued Verify whose session never comes up backs off before the ready
 * sweep starts it again (AFK-4781), as a Do's start does (`startBackoffMs`):
 * in AFK-4764's outage every round was started again on every tick.
 */
async function parkedOnVerify(round = 1, todoId?: string) {
  const product = todoId ? null : await createProduct(`Verify backoff ${Math.random()}`);
  const todo = todoId ? (await getTodo(todoId))! : await createTodo(product!.id, "parked on its Verify", BY_HUMAN);
  await setTodoOnActivity(BY_PLATFORM, todo.id, true);
  const v = await createVerification({
    productId: todo.productId,
    todoId: todo.id,
    doSessionId: "the-do",
    repoName: "app",
    branch: "b",
    headSha: "a".repeat(40),
    patchId: "p".repeat(40),
    messagesId: "m".repeat(64),
    round,
    proof: "ran it",
    disputes: [],
    rulings: [],
  });
  return { todo, v };
}

/**
 * The sweep's world, whose Verify start claims its round and, while `failing`
 * holds, fails once under way as `ifStartFails` does: the change adapter's
 * `release`, `requeueUnstartedVerify`.
 */
function world(productId: string) {
  const live: { id: string; status: SessionStatus }[] = [];
  const tries: number[] = [];
  const state = { failing: true };
  const w: SweepWorld = {
    startFailed: async () => [],
    retryAnswers: async () => false,
    liveSessions: () => live,
    startDo: async () => undefined,
    reviveRest: async () => null,
    startVerify: async (v: Verification) => {
      if (v.productId !== productId) return "another case's";
      const row = await createSession("product", productId, "Verify", "verify");
      await startVerification(v.id, row.id);
      tries.push(v.round);
      if (state.failing) await requeueUnstartedVerify(v, "ENOSPC: no space left on device, mkdir '/data/afk/session-secrets/x'");
      else live.push({ id: row.id, status: "running" });
      return null;
    },
  };
  return { w, tries, state };
}

let restore: () => Promise<void>;
beforeAll(async () => {
  restore = await preparedBoard();
});
beforeEach(async () => {
  await restore();
  await setLocalCeiling(4);
});

describe("a queued Verify whose start fails (AFK-4781)", () => {
  it("waits out a backoff that grows after each failure before the sweep starts it again", async () => {
    const { todo, v } = await parkedOnVerify();
    const { w, tries } = world(todo.productId);

    await sweep(w);
    expect(tries).toEqual([1]);
    const once = (await getVerification(v.id))!;
    expect(once).toMatchObject({ state: "queued", startFailures: 1 });
    const failedAt = Date.parse(once.startFailedAt!);

    // The next tick, a few seconds on: not started again.
    await sweep(w, failedAt + 5_000);
    expect(tries).toEqual([1]);
    // Once its minute has run, it is.
    await sweep(w, failedAt + startBackoffMs(1) + 1);
    expect(tries).toEqual([1, 1]);

    // A second failure doubles the wait: a minute on, it still waits.
    const twice = (await getVerification(v.id))!;
    expect(twice.startFailures).toBe(2);
    const again = Date.parse(twice.startFailedAt!);
    expect(startBackoffMs(2)).toBe(2 * startBackoffMs(1));
    await sweep(w, again + startBackoffMs(1) + 1);
    expect(tries).toEqual([1, 1]);
    await sweep(w, again + startBackoffMs(2) + 1);
    expect(tries).toEqual([1, 1, 1]);
    expect((await getVerification(v.id))!.startFailures).toBe(3);
  });

  it("writes one hub log line for each failed start, naming the todo, the round and why", async () => {
    const { todo } = await parkedOnVerify();
    const { w } = world(todo.productId);
    const lines: string[] = [];
    const spy = vi.spyOn(log, "error").mockImplementation((_area: string, msg: string) => void lines.push(msg));
    try {
      await sweep(w);
    } finally {
      spy.mockRestore();
    }
    const ref = (await getTodo(todo.id))!.ref;
    expect(lines.filter((l) => l.includes(`${ref}'s Verify, round 1, didn't start`))).toHaveLength(1);
    expect(lines.find((l) => l.includes(`${ref}'s Verify`))).toContain("ENOSPC");
  });

  it("leaves no backoff behind for the next round once a start comes up", async () => {
    const { todo, v } = await parkedOnVerify();
    const { w, tries, state } = world(todo.productId);
    await sweep(w);
    const failedAt = Date.parse((await getVerification(v.id))!.startFailedAt!);
    state.failing = false;
    await sweep(w, failedAt + startBackoffMs(1) + 1);
    expect(tries).toEqual([1, 1]);
    expect((await getVerification(v.id))!.state).toBe("running");

    // Its Do asks the next round straight after: started on the next tick, with nothing to wait out.
    const { v: next } = await parkedOnVerify(2, todo.id);
    expect(next).toMatchObject({ startFailedAt: null, startFailures: 0 });
    await sweep(w, failedAt + startBackoffMs(1) + 2);
    expect(tries).toEqual([1, 1, 2]);
  });
});
