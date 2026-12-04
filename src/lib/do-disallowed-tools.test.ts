import { describe, expect, it } from "vitest";
import { createProduct } from "@/lib/store/bound/products";
import { createSession, getSession } from "@/lib/store/bound/sessions";
import { createTodo } from "@/lib/store/bound/todo-writes";
import { BY_HUMAN } from "@/lib/domain/todos";
import { disallowedToolsFor } from "@/lib/guardrails/approval";
import { specFor } from "./session-specs";
import "./session-wire";

/*
 * AFK-12951: a Do is spawned without `ScheduleWakeup`, whose wake Claude Code
 * holds while a background task runs, and every other seat keeps it. Read
 * through `specFor`, the spec a start or a revive builds, and
 * `disallowedToolsFor`, what the CLI is handed.
 */
describe("the tools a seat is spawned without", () => {
  async function seats() {
    const product = await createProduct(`Wakeup seats ${Math.random().toString(36).slice(2)}`);
    const todo = await createTodo(product.id, "Fix the fixture's timer", BY_HUMAN);
    const doRow = await createSession("todo", todo.id, "Do", "do");
    const role = await createSession("product", product.id, "Tech lead", "tech_lead");
    const spawnedWithout = async (id: string) => disallowedToolsFor(await specFor((await getSession(id))!));
    return { doRow: doRow.id, role: role.id, spawnedWithout };
  }

  it("spawns a Do without ScheduleWakeup or AskUserQuestion", async () => {
    const s = await seats();
    expect(await s.spawnedWithout(s.doRow)).toEqual(expect.arrayContaining(["ScheduleWakeup", "AskUserQuestion"]));
  });

  it("leaves ScheduleWakeup to a role, which has no rest_until", async () => {
    const s = await seats();
    const without = await s.spawnedWithout(s.role);
    expect(without).toContain("AskUserQuestion");
    expect(without).not.toContain("ScheduleWakeup");
  });
});
