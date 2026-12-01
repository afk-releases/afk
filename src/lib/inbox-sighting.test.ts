// AFK-3127, Verification standard 2.15: the Inbox route's bundle and the
// push clock's each load inbox.ts, and both recompute the shared read, so a
// park's first sighting lives on globalThis. Apart from inbox.test.ts, since
// resetting the module registry would hand its later tests other copies.

import { describe, expect, it, vi } from "vitest";
import { createProduct, setTodoOnActivity, setTodoRest, setTodoWait } from "./store/bound/products";
import { appendSessionEvent, createSession } from "./store/bound/sessions";
import { createTodo } from "./store/bound/todo-writes";
import { INBOX_STUCK_COOL_MS } from "./domain/activity";
import { BY_HUMAN, BY_PLATFORM } from "./domain/todos";

const later = (ms: number) => new Date(Date.now() + ms);

describe("a park's first sighting (AFK-3127)", () => {
  it("shares a park's first sighting between two copies of the module", async () => {
    const product = await createProduct("Two bundles");
    const todo = await createTodo(product.id, "Parked across bundles", BY_HUMAN);
    await setTodoOnActivity(BY_PLATFORM, todo.id, true);
    const run = await createSession("todo", todo.id, "Do", "do");
    await appendSessionEvent(run.id, "session_ended", { by: "finished" });
    const key = `stuck:${todo.id}`;
    vi.resetModules();
    const route = (await import("./inbox")).readInbox;
    vi.resetModules();
    const clock = (await import("./inbox")).readInbox;
    expect(route).not.toBe(clock);

    // Sighted through one copy, it cools by that sighting in the other.
    await route(later(0));
    expect((await clock(later(INBOX_STUCK_COOL_MS - 1_000))).items.find((i) => i.key === key)).toBeUndefined();
    expect((await clock(later(INBOX_STUCK_COOL_MS + 1_000))).items.find((i) => i.key === key)).toMatchObject({ stuck: { why: "parked" } });

    // Woken (a wait again), one copy's read forgets it; parked once more, the other cools it afresh.
    await setTodoWait(BY_PLATFORM, todo.id, { on: { kind: "todo", todoId: todo.id, ref: todo.ref }, why: "its Verify" });
    await clock(later(3_600_000));
    await setTodoRest(BY_PLATFORM, todo.id, null);
    expect((await route(later(3_601_000))).items.find((i) => i.key === key)).toBeUndefined();
    expect((await clock(later(3_601_000 + INBOX_STUCK_COOL_MS))).items.find((i) => i.key === key)).toMatchObject({ stuck: { why: "parked" } });
  });
});
