import { afterEach, describe, expect, it, vi } from "vitest";
import { createProduct, getTodo, setTodoSurfacesOn, surfaceTodo } from "@/lib/store/bound/products";
import { createTodo } from "@/lib/store/bound/todo-writes";
import { BY_HUMAN, BY_PLATFORM } from "@/lib/domain/todos";
import { surfaceDueTodos } from "./surface-sweep";

/**
 * The clock that turns a scheduled todo back into work (AFK-153): what is due
 * surfaces once, in its filing place (AFK-2910), with one push — and nothing that is
 * not due moves.
 */
afterEach(() => {
  vi.unstubAllEnvs();
});

describe("surfaceDueTodos", () => {
  it("surfaces what is due on or before today, once each, with a push each", async () => {
    const product = await createProduct("Sweep");
    await createTodo(product.id, "Already work", BY_HUMAN);
    const due = await createTodo(product.id, "Due today", BY_HUMAN, "", "2027-08-11");
    const late = await createTodo(product.id, "Missed while afk was down", BY_HUMAN, "", "2027-08-01");
    const notYet = await createTodo(product.id, "Not yet", BY_HUMAN, "", "2027-08-12");
    const notify = vi.fn(async () => {});

    // Three minutes past midnight on the day, in the process's zone and on the board's calendar alike.
    const surfaced = await surfaceDueTodos(new Date(2027, 7, 11, 0, 3), notify);

    expect(surfaced.map((t) => t.ref)).toEqual([late.ref, due.ref]);
    expect(surfaced.every((t) => t.surfacesOn === null)).toBe(true);
    expect((await getTodo(notYet.id))!.surfacesOn).toBe("2027-08-12");
    expect(notify).toHaveBeenCalledWith(
      expect.objectContaining({ ref: due.ref }),
      "2027-08-11",
      "2027-08-11",
    );
    expect(notify).toHaveBeenCalledWith(
      expect.objectContaining({ ref: late.ref }),
      "2027-08-01",
      "2027-08-11",
    );

    // The next tick finds nothing: the day is off the row, so no second push.
    expect(await surfaceDueTodos(new Date(2027, 7, 11, 0, 8), notify)).toEqual([]);
    expect(notify).toHaveBeenCalledTimes(2);
  });

  it("leaves a list with nothing due untouched", async () => {
    const product = await createProduct("Quiet");
    const later = await createTodo(product.id, "Next year", BY_HUMAN, "", "2999-01-01");
    const notify = vi.fn(async () => {});
    expect((await surfaceDueTodos(new Date(2027, 0, 1), notify)).map((t) => t.id)).not.toContain(later.id);
    expect((await getTodo(later.id))!.surfacesOn).toBe("2999-01-01");
  });

  /* AFK-654. Two ticks at once push each todo once, and a todo whose day
     moved after the sweep read it stays scheduled. */
  it("surfaces a todo once across overlapping ticks", async () => {
    const product = await createProduct("Overlap");
    const due = await createTodo(product.id, "Due", BY_HUMAN, "", "2027-09-01");
    const notify = vi.fn(async (_todo: { id: string }, _day: string, _today: string) => {});
    const at = new Date(2027, 8, 1, 0, 3);
    const [a, b] = await Promise.all([surfaceDueTodos(at, notify), surfaceDueTodos(at, notify)]);
    expect([...a, ...b].filter((t) => t.id === due.id)).toHaveLength(1);
    expect(notify.mock.calls.filter(([t]) => t.id === due.id)).toHaveLength(1);
  });

  it("does not surface a todo rescheduled since the day was read", async () => {
    const product = await createProduct("Moved");
    const todo = await createTodo(product.id, "Moved on", BY_HUMAN, "", "2027-09-02");
    await setTodoSurfacesOn(BY_PLATFORM, todo.id, "2027-09-20");
    expect(await surfaceTodo(BY_PLATFORM, todo.id, "2027-09-02")).toBeNull();
    expect((await getTodo(todo.id))!.surfacesOn).toBe("2027-09-20");
    expect((await surfaceTodo(BY_PLATFORM, todo.id, "2027-09-20"))!.surfacesOn).toBeNull();
  });

  /* AFK-2778. A hub's container runs in UTC; the board's day is London's
     where the installation names no zone, so a todo surfaces at London's
     midnight, an hour before UTC's in summer time. */
  it("surfaces at the board's midnight, not the process's", async () => {
    vi.stubEnv("AFK_TIME_ZONE", "");
    const was = process.env.TZ;
    process.env.TZ = "UTC";
    try {
      const product = await createProduct("London's tomorrow");
      // 21:00 London (20:00 UTC) on 13 Oct 2027: tomorrow is the 14th.
      const todo = await createTodo(product.id, "Tomorrow", BY_HUMAN, "", "2027-10-14");
      const notify = vi.fn(async () => {});
      // A minute before London's midnight: still the 13th on the board.
      expect((await surfaceDueTodos(new Date("2027-10-13T22:59:00Z"), notify)).map((t) => t.id)).not.toContain(todo.id);
      // A minute after it, though UTC's midnight is an hour away.
      expect((await surfaceDueTodos(new Date("2027-10-13T23:01:00Z"), notify)).map((t) => t.id)).toContain(todo.id);
      expect(notify).toHaveBeenCalledWith(expect.objectContaining({ id: todo.id }), "2027-10-14", "2027-10-14");
    } finally {
      if (was === undefined) delete process.env.TZ;
      else process.env.TZ = was;
    }
  });
});
