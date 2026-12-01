import { describe, expect, it } from "vitest";
import { createProduct, getTodo, recordStartFailure, setTodoOnActivity } from "./store/bound/products";
import { createSession, reconcileDeadSessions, recordSessionStatus, setSessionCliId } from "./store/bound/sessions";
import { createTodo } from "./store/bound/todo-writes";
import { BY_HUMAN, BY_PLATFORM } from "./domain/todos";
import { recordLostStarts } from "./session-boot-sweep";
import { LOST_START_LINE } from "./start-failure";

/**
 * A Do the restart took before its first turn has no resume handle to revive
 * (AFK-3841): the boot sweep puts the lost start on its todo, so the ready
 * sweep's retry pass starts it again, and nothing else changes.
 */
describe("a Do lost to a restart before its first turn", () => {
  async function lostOn(title: string, mode: "do" | "verify" = "do", onActivity = true) {
    const product = await createProduct(`Lost start ${Math.random()}`);
    const todo = await createTodo(product.id, title, BY_HUMAN);
    await setTodoOnActivity(BY_PLATFORM, todo.id, true);
    if (!onActivity) await setTodoOnActivity(BY_PLATFORM, todo.id, false);
    const row = await createSession("todo", todo.id, title, mode);
    await recordSessionStatus(row.id, "starting");
    return { todo, row };
  }

  it("puts a lost start naming the restart on its todo, and nothing on the backoff", async () => {
    const fresh = await lostOn("first start lost");
    const retried = await lostOn("a retry lost");
    await recordStartFailure(retried.todo.id, "didn't start · its runner died");
    await recordStartFailure(retried.todo.id, "didn't start · its runner died");
    const before = (await getTodo(retried.todo.id))!;

    const { errored } = await reconcileDeadSessions([]);
    expect(errored).toEqual(expect.arrayContaining([fresh.row.id, retried.row.id]));
    expect(await recordLostStarts(errored)).toEqual(expect.arrayContaining([fresh.todo.id, retried.todo.id]));

    expect(await getTodo(fresh.todo.id)).toMatchObject({
      startFailedWhy: "didn't start · the platform restarted before it came up",
      startFailedAt: expect.any(String),
      startFailures: 0,
    });
    // The count and its time stay, so the retry is due as it already was.
    expect(await getTodo(retried.todo.id)).toMatchObject({
      startFailedWhy: LOST_START_LINE,
      startFailedAt: before.startFailedAt,
      startFailures: 2,
    });
  });

  it("leaves a Do with a resume handle, a stopped todo, and a Verify session as they were", async () => {
    const handled = await lostOn("has a handle");
    await setSessionCliId(handled.row.id, "cli-lost");
    const stopped = await lostOn("stopped by a person", "do", false);
    const verify = await lostOn("a verify", "verify");

    const ids = [handled.row.id, stopped.row.id, verify.row.id];
    const recorded = await recordLostStarts(ids);
    for (const { todo } of [handled, stopped, verify]) {
      expect(recorded).not.toContain(todo.id);
      expect(await getTodo(todo.id)).toMatchObject({ startFailedAt: null, startFailedWhy: null });
    }
  });
});
