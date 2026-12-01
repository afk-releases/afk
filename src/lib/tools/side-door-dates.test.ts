import { afterEach, describe, expect, it, vi } from "vitest";
import { createClient } from "@/lib/store/bound/clients";
import { createDoc } from "@/lib/store/bound/docs";
import { addTodoNeed } from "@/lib/store/bound/needs";
import { createProduct } from "@/lib/store/bound/products";
import { createTodo } from "@/lib/store/bound/todo-writes";
import { BY_HUMAN, BY_PLATFORM } from "@/lib/domain/todos";
import { productTools } from "@/lib/harness-mcp";
import type { TextTool } from "../harness-tool";

/**
 * read_todo answers a todo whose dates can't be read (AFK-4084). Its dates are
 * afk's reading of every product's order, and on the hub on 31 Oct 2026 that
 * reading ran into the store's 30 s statement timeout, which took the whole
 * todo with it: body, needs and attachments. The reading is stood in for here,
 * so a case can make it throw or hang.
 */
const dates = vi.hoisted(() => ({ read: async (): Promise<unknown> => null }));
vi.mock("@/lib/todo-schedule", async (actual) => ({
  ...(await actual<typeof import("@/lib/todo-schedule")>()),
  todoSchedule: () => dates.read(),
}));

const { datesOf } = await import("./side-door");

afterEach(() => {
  dates.read = async () => null;
});

let n = 0;

async function anUnstartedTodo() {
  const client = await createClient(`Acme dates ${(n += 1)}`);
  const product = await createProduct(`Dates ${n}`, { clientId: client.id });
  const todo = await createTodo(product.id, `Read me ${n}`, BY_HUMAN, "the body as written");
  const need = await createTodo(product.id, `Needed ${n}`, BY_HUMAN, "first");
  await addTodoNeed(BY_PLATFORM, todo.id, need.id);
  const doc = await createDoc({ todoId: todo.id }, `Settled ${n}`, "decided");
  const tools = await productTools(product.id, "some-session-id");
  const readTodo = tools.find((t) => t.name === "read_todo") as TextTool;
  return { todo, need, doc, read: async () => JSON.parse(await readTodo.run({ todo_id: todo.ref } as never)) };
}

describe("read_todo where the todo's dates can't be read (AFK-4084)", () => {
  it("answers its body, needs and attachments, with no schedule and a line saying why", async () => {
    const { todo, need, doc, read } = await anUnstartedTodo();
    dates.read = async () => {
      throw new Error("canceling statement due to statement timeout");
    };
    const answer = await read();
    expect(answer.ref).toBe(todo.ref);
    expect(answer.body).toBe("the body as written");
    expect(answer.needs.map((t: { ref: string }) => t.ref)).toEqual([need.ref]);
    expect(answer.attachments).toEqual([{ id: doc.id, title: doc.title }]);
    expect(answer).not.toHaveProperty("schedule");
    expect(answer.scheduleUnread).toMatch(/dates couldn't be read/);
  });

  it("carries the dates, and no line, where they are read", async () => {
    const { read } = await anUnstartedTodo();
    const schedule = { startsAt: "2026-11-02T09:00:00.000Z", endsAt: "2026-11-02T12:00:00.000Z", next: false };
    dates.read = async () => schedule;
    const answer = await read();
    expect(answer.schedule).toEqual(schedule);
    expect(answer).not.toHaveProperty("scheduleUnread");
  });

  it("answers without the dates once their reading outlasts the deadline", async () => {
    const { todo } = await anUnstartedTodo();
    dates.read = () => new Promise(() => {});
    const started = Date.now();
    const answer = await datesOf(todo, 50);
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(answer.schedule).toBeNull();
    expect(answer.unread).toMatch(/weren't read within/);
  });
});
