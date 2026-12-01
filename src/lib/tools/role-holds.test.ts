import { describe, expect, it } from "vitest";
import { BY_HUMAN, BY_PLATFORM } from "@/lib/domain/todos";
import type { RoleJob, SessionJob } from "@/lib/domain/jobs";
import { createProduct } from "@/lib/store/bound/products";
import { createTodo, fileHold, setTodoState } from "@/lib/store/bound/todo-writes";
import { roleHoldTools } from "./role-holds";

/* AFK-11121: a role stores, lists and drops its own holds, and no other seat holds the tools. */

const NOW = new Date("2026-11-27T12:00:00.000Z");

async function aRole(job: RoleJob = "ops_manager") {
  const product = await createProduct(`Hold tools ${Math.random().toString(36).slice(2)}`);
  const todo = await createTodo(product.id, "A todo a hold waits on", BY_HUMAN);
  const tools = roleHoldTools(product.id, job, "ops-session", () => NOW);
  const call = async (name: string, args: Record<string, unknown> = {}) => JSON.parse((await tools.find((t) => t.name === name)!.run(args as never)) as string);
  return { product, todo, call };
}

describe("a role's stored holds' seats", () => {
  it("are served to a standing role with its role on, and to no other seat", async () => {
    const { productSurface } = await import("@/lib/harness-mcp");
    const product = await createProduct(`Hold seats ${Math.random().toString(36).slice(2)}`);
    const has = async (seat: { job: SessionJob | null; rolesOn: RoleJob[]; todoId?: string }) =>
      (await productSurface({ productId: product.id, sessionId: "probe", ...seat })).filter((t) => ["store_hold", "list_holds", "drop_hold"].includes(t.name)).length;
    expect(await has({ job: "ops_manager", rolesOn: ["ops_manager"] })).toBe(3);
    expect(await has({ job: "tech_lead", rolesOn: ["tech_lead"] })).toBe(3);
    expect(await has({ job: "ops_manager", rolesOn: [] })).toBe(0);
    expect(await has({ job: "explore", rolesOn: ["ops_manager"] })).toBe(0);
    expect(await has({ job: "architecture", rolesOn: ["tech_lead"] })).toBe(0);
    expect(await has({ job: "do", rolesOn: ["ops_manager"], todoId: "probe-todo" })).toBe(0);
    expect(await has({ job: "verify", rolesOn: ["ops_manager"], todoId: "probe-todo" })).toBe(0);
  });
});

describe("store_hold, list_holds and drop_hold", () => {
  it("stores a hold with its line, event and cut, lists it with the title its wake takes, and drops it", async () => {
    const { todo, call } = await aRole();
    const { stored } = await call("store_hold", { line: "  Write rider 39.  ", event: "closes", todo: todo.ref, cut: "2026-12-04" });
    expect(stored).toMatchObject({ line: "Write rider 39.", event: { kind: "closes", todo: todo.ref }, when: `${todo.ref} is done`, wakesAs: `Owed when ${todo.ref} is done`, cut: "2026-12-04" });
    const day = await call("store_hold", { line: "Read the release build.", event: "date", day: "2026-11-27" });
    expect(day.stored.wakesAs).toBe("Owed on 27 Nov 2026");
    expect((await call("list_holds")).holds.map((h: { id: string }) => h.id)).toEqual([stored.id, day.stored.id]);
    expect(await call("drop_hold", { id: stored.id })).toEqual({ dropped: stored.id });
    expect((await call("list_holds")).holds.map((h: { id: string }) => h.id)).toEqual([day.stored.id]);
    await expect(call("drop_hold", { id: stored.id })).rejects.toThrow(`no hold ${stored.id} waits for you`);
  });

  it("lists only this role's holds on this product", async () => {
    const ops = await aRole("ops_manager");
    const lead = roleHoldTools(ops.product.id, "tech_lead", "lead-session", () => NOW);
    await ops.call("store_hold", { line: "Read it.", event: "lands", todo: ops.todo.ref });
    expect(JSON.parse((await lead.find((t) => t.name === "list_holds")!.run({} as never)) as string)).toEqual({ holds: [] });
  });

  it("takes an ask's close only on an ask", async () => {
    const { product, todo, call } = await aRole();
    await expect(call("store_hold", { line: "x", event: "ask_closes", todo: todo.ref })).rejects.toThrow(`${todo.ref} is no ask`);
    const ask = (await fileHold({ productId: product.id, hold: "ask", title: "Take a tap", body: "x", action: null, check: null, filedBy: { creator: "agent", sessionId: null }, forTodos: [] })).hold;
    expect((await call("store_hold", { line: "x", event: "ask_closes", todo: ask.ref })).stored.wakesAs).toBe(`Owed when ${ask.ref} closes`);
  });

  it("refuses what could never come due, or names nothing", async () => {
    const { todo, call } = await aRole();
    const other = await aRole();
    await expect(call("store_hold", { line: "x", event: "closes", todo: other.todo.ref })).rejects.toThrow(`no todo ${other.todo.ref} on`);
    await expect(call("store_hold", { line: "x", event: "closes" })).rejects.toThrow("names its `todo`");
    await expect(call("store_hold", { line: "x", event: "date", day: "2026-11-26" })).rejects.toThrow("has passed");
    await expect(call("store_hold", { line: "x", event: "date", day: "2026-12-01", cut: "2026-12-02" })).rejects.toThrow("a date hold has no cut");
    await expect(call("store_hold", { line: "x", event: "closes", todo: todo.ref, cut: "2026-11-26" })).rejects.toThrow("has passed");
    await expect(call("store_hold", { line: "x", event: "delivery", target: "hub" })).rejects.toThrow("names its `target`, `repo` and `commit`");
    await expect(call("store_hold", { line: "x", event: "delivery", target: "nowhere", repo: "afk", commit: "abcdef1" })).rejects.toThrow("has no delivery target nowhere");
    await setTodoState(BY_PLATFORM, todo.id, "closed", "done");
    await expect(call("store_hold", { line: "x", event: "closes", todo: todo.ref })).rejects.toThrow("is closed already");
    expect((await call("list_holds")).holds).toEqual([]);
  });
});
