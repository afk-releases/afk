import { afterEach, describe, expect, it, vi } from "vitest";
import { createProduct, setTodoOnActivity } from "@/lib/store/bound/products";
import { createTodo } from "@/lib/store/bound/todo-writes";
import { setTodoNeeds } from "@/lib/store/bound/needs";
import { BY_HUMAN, BY_PLATFORM } from "@/lib/domain/todos";
import type { LiveSessionFace } from "@/lib/live-session-face";
import { sessionStarts } from "@/lib/session-starts";
import { DoRefused } from "@/lib/reach-run";
import { POST } from "./route";

afterEach(() => {
  vi.restoreAllMocks();
});

/**
 * Start pressed twice at once (AFK-654), or on a todo whose Do is live
 * (AFK-800): the manager refuses the second start, which this route answers
 * as the conflict it is rather than a server fault.
 */
describe("POST /api/todos/[id]/sessions", () => {
  it("answers a refused start with 409 and the manager's reason", async () => {
    const product = await createProduct(`Start ${Math.random().toString(36).slice(2)}`);
    const todo = await createTodo(product.id, "work", BY_HUMAN);
    vi.spyOn(sessionStarts, "startTodoSession").mockRejectedValue(
      new DoRefused(`${todo.ref} already has a live Do (session s1) — message it rather than starting another`),
    );
    const res = await POST(
      new Request(`http://x/api/todos/${todo.ref}/sessions`, { method: "POST", body: "{}" }),
      { params: Promise.resolve({ id: todo.ref }) },
    );
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      error: `${todo.ref} already has a live Do (session s1) — message it rather than starting another`,
    });
  });

  it("lets any other failure through", async () => {
    const product = await createProduct(`Start ${Math.random().toString(36).slice(2)}`);
    const todo = await createTodo(product.id, "work", BY_HUMAN);
    vi.spyOn(sessionStarts, "startTodoSession").mockRejectedValue(new Error("spawn failed"));
    await expect(
      POST(new Request(`http://x/api/todos/${todo.ref}/sessions`, { method: "POST", body: "{}" }), {
        params: Promise.resolve({ id: todo.ref }),
      }),
    ).rejects.toThrow(/spawn failed/);
  });

  /* AFK-11146: a press that read Revive is held by no need, and hears where
     its Do couldn't be resumed and a fresh one started; a fresh Start keeps
     the hold. */
  it("lets Revive past unmet needs, keeps a fresh Start's hold, and says where Revive started afresh", async () => {
    const product = await createProduct(`Start ${Math.random().toString(36).slice(2)}`);
    const todo = await createTodo(product.id, "work", BY_HUMAN);
    const need = await createTodo(product.id, "the need", BY_HUMAN);
    await setTodoOnActivity(BY_PLATFORM, todo.id, true);
    await setTodoNeeds(BY_PLATFORM, todo.id, [need.id]);
    const start = vi.spyOn(sessionStarts, "startTodoSession").mockImplementation(async (...args) => {
      args[4]?.ifUnresumed?.();
      return { id: "s-fresh" } as LiveSessionFace;
    });
    const post = (body: unknown) =>
      POST(new Request(`http://x/api/todos/${todo.ref}/sessions`, { method: "POST", body: JSON.stringify(body) }), {
        params: Promise.resolve({ id: todo.ref }),
      });

    const held = await post({});
    expect(held.status).toBe(409);
    expect((await held.json()).unmetNeeds).toEqual([need.ref]);
    expect((await post({ fresh: true })).status).toBe(409);
    expect(start).not.toHaveBeenCalled();

    const revived = await post({ revive: true });
    expect(revived.status).toBe(201);
    expect(await revived.json()).toEqual({ id: "s-fresh", unresumed: true });
  });
});
