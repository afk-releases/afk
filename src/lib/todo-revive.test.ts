import { describe, expect, it } from "vitest";
import { reviveOf, todoRevivesFor } from "./todo-revive";
import { BY_PLATFORM } from "./domain/todos";
import { createProduct, getTodo, setTodoOnActivity } from "./store/bound/products";
import { appendSessionEvent, createSession, newestDoEnds, setSessionCliId } from "./store/bound/sessions";
import { createTodo } from "./store/bound/todo-writes";
import { PERSONAL_CLIENT_ID } from "./store/clients";

/* AFK-11146: what Start on a todo on Activity would revive, and why. */
describe("reviveOf", () => {
  const onActivity = { state: "open" as const, onActivityAt: "2026-11-29T00:00:00.000Z", waitOn: null, restAt: null };
  const end = (by: string | null, more: { parked?: string; byPerson?: string; errored?: true; ended?: false; cli?: null } = {}) => ({
    cliSessionId: more.cli === null ? null : "cli-1",
    ended: more.ended ?? true,
    by,
    byPerson: more.byPerson ?? null,
    parked: more.parked ?? null,
    errored: more.errored ?? false,
  });

  it("reads each end of a resumable Do as the Revive press's title names it", () => {
    expect(reviveOf({ ...onActivity, waitOn: { kind: "needs" } }, end("afk", { parked: "stalled" }), false)).toEqual({ why: "wait" });
    expect(reviveOf({ ...onActivity, restAt: "2026-11-29T09:00:00.000Z" }, end(null, { ended: false }), false)).toEqual({ why: "rest" });
    expect(reviveOf(onActivity, end("afk", { parked: "refused" }), false)).toEqual({ why: "parked", parked: "refused" });
    expect(reviveOf(onActivity, end("you", { byPerson: "Bo" }), false)).toEqual({ why: "ended", by: "Bo" });
    // afk's boot reconcile, an error a restart left after the last end, or no end at all.
    expect(reviveOf(onActivity, end("afk"), false)).toEqual({ why: "restart" });
    expect(reviveOf(onActivity, end("you", { errored: true }), false)).toEqual({ why: "restart" });
    expect(reviveOf(onActivity, end(null, { ended: false }), false)).toEqual({ why: "restart" });
    expect(reviveOf(onActivity, end("kill_switch"), false)).toEqual({ why: "other" });
  });

  it("revives nothing off Activity, closed, live, or with no Do that can be resumed", () => {
    expect(reviveOf({ ...onActivity, onActivityAt: null }, end("you"), false)).toBeNull();
    expect(reviveOf({ ...onActivity, state: "closed" }, end("you"), false)).toBeNull();
    expect(reviveOf(onActivity, end("you"), true)).toBeNull();
    expect(reviveOf(onActivity, undefined, false)).toBeNull();
    expect(reviveOf(onActivity, end("you", { cli: null }), false)).toBeNull();
  });
});

describe("newestDoEnds and todoRevivesFor", () => {
  async function aTodo(title: string) {
    const product = await createProduct(`Revives ${Math.random().toString(36).slice(2)}`, { clientId: PERSONAL_CLIENT_ID });
    return await createTodo(product.id, title, { creator: "agent" });
  }

  it("reads each todo's newest Do row, how its last end named it, and an error after that end", async () => {
    const todo = await aTodo("Two Dos and a Verify");
    const older = await createSession("todo", todo.id, "Do", "do");
    await appendSessionEvent(older.id, "session_ended", { by: "you" });
    const newer = await createSession("todo", todo.id, "Do", "do");
    await setSessionCliId(newer.id, `cli-${newer.id}`);
    await createSession("todo", todo.id, "Verify", "verify");
    await appendSessionEvent(newer.id, "error", { message: "before its end" });
    await appendSessionEvent(newer.id, "session_ended", { by: "you", byPerson: { id: "p-1", name: "Bo" } });
    expect((await newestDoEnds([todo.id]))[todo.id]).toEqual({
      sessionId: newer.id,
      cliSessionId: `cli-${newer.id}`,
      ended: true,
      by: "you",
      byPerson: "Bo",
      parked: null,
      errored: false,
    });
    await appendSessionEvent(newer.id, "error", { message: "the runner was lost", lost: true });
    expect((await newestDoEnds([todo.id]))[todo.id]).toMatchObject({ errored: true });
    const none = await aTodo("No Do");
    expect(await newestDoEnds([none.id])).toEqual({});
  });

  it("reads the newest Do of each todo on Activity with nothing live, and none of the rest", async () => {
    const parked = await aTodo("Parked by afk");
    const live = await aTodo("Live");
    const off = await aTodo("Off Activity");
    for (const t of [parked, live]) await setTodoOnActivity(BY_PLATFORM, t.id, true);
    for (const t of [parked, live, off]) {
      const row = await createSession("todo", t.id, "Do", "do");
      await setSessionCliId(row.id, `cli-${row.id}`);
      await appendSessionEvent(row.id, "session_ended", { by: "afk", parked: "stalled" });
    }
    const todos = await Promise.all([parked, live, off].map(async (t) => (await getTodo(t.id))!));
    const summary = { id: "s-live", status: "running" as const, mode: "do" as const, rest: null, asks: 0 };
    expect(await todoRevivesFor(todos, { [live.ref]: summary })).toEqual({ [parked.ref]: { why: "parked", parked: "stalled" } });
  });
});
