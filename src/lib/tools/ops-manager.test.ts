import { describe, expect, it } from "vitest";
import { needsOf } from "@/lib/store/bound/needs";
import { addNeedOnOpenAsk, createProduct } from "@/lib/store/bound/products";
import { createTodo, fileHold, setTodoState } from "@/lib/store/bound/todo-writes";
import { BY_HUMAN, type AskWorking, BY_PLATFORM } from "@/lib/domain/todos";
import { addersOf, whoAdded } from "@/lib/need-adders-testing";
import { opsManagerTools } from "./ops-manager";

/**
 * The ops manager's writes on asks hold to what their checks read, inside
 * the write (AFK-654): an edge onto an ask only while it is open.
 */

async function ask(productId: string, working: AskWorking | null, forTodos: string[] = []) {
  return (await fileHold({
    productId,
    hold: "ask",
    title: "Create the key",
    body: "",
    action: "create the key",
    check: null,
    working,
    filedBy: BY_HUMAN,
    forTodos,
  })).hold;
}

describe("the ops manager's ask writes", () => {
  it("writes an edge onto an ask only while it is open", async () => {
    const product = await createProduct(`Ops ${Math.random().toString(36).slice(2)}`);
    const work = await createTodo(product.id, "work", BY_HUMAN);
    const later = await createTodo(product.id, "later", BY_HUMAN);
    const open = await ask(product.id, null);
    await addNeedOnOpenAsk(BY_PLATFORM, work.id, open.id);
    expect((await needsOf(work.id)).needs.map((t) => t.ref)).toEqual([open.ref]);
    await setTodoState(BY_PLATFORM, open.id, "closed", "wont_do");
    await expect(async () => await addNeedOnOpenAsk(BY_PLATFORM, later.id, open.id)).rejects.toThrow(/is not an open ask/);
    expect((await needsOf(later.id)).needs).toEqual([]);
    await expect(async () => await addNeedOnOpenAsk(BY_PLATFORM, work.id, work.id)).rejects.toThrow(/cannot need itself/);
  });

  it("records who made the work need the hold (AFK-2904): its filer, or the ops manager waiting work on it", async () => {
    const product = await createProduct(`Ops ${Math.random().toString(36).slice(2)}`);
    const first = await createTodo(product.id, "first", BY_HUMAN);
    const second = await createTodo(product.id, "second", BY_HUMAN);
    const held = (await fileHold({
      productId: product.id, hold: "trust", title: "The amendment", body: "", action: null, check: null,
      filedBy: { creator: "agent", sessionId: "ops-manager-session" }, forTodos: [first.ref],
    })).hold;
    expect(whoAdded(await addersOf(first.id))).toEqual([[held.title, "ops-manager-session", null]]);
    const open = await ask(product.id, null);
    const waitOnAsk = opsManagerTools(product.id, "ops-manager-session").find((t) => t.name === "wait_on_ask")!;
    await waitOnAsk.run({ ask: open.ref, for: [second.ref] } as never);
    expect(whoAdded(await addersOf(second.id))).toEqual([[open.title, "ops-manager-session", null]]);
  });

});

describe("read_route_readings' window (AFK-2408)", () => {
  it("takes an instant to the minute or the second, as before zod 4.6, and refuses an impossible day", async () => {
    const { readRouteTools } = await import("./ops-manager");
    const { strictSchema } = await import("../harness-tool");
    const input = strictSchema(readRouteTools()[0].schema);
    for (const from of ["2026-10-24T18:00Z", "2026-10-24T18:00:00Z", "2026-10-24T18:00:00.123Z", "2024-02-29T00:00Z"]) {
      expect(input.safeParse({ from }).success, from).toBe(true);
    }
    for (const from of ["2026-02-30T00:00:00Z", "2026-10-24T18:00:00+01:00", "2026-10-24"]) {
      expect(input.safeParse({ from }).success, from).toBe(false);
    }
  });
});

describe("read_landing_speed's seats (AFK-2478)", () => {
  it("is served to a tech lead or ops manager with its role on and to the codebase pass, and to nobody else", async () => {
    const { productSurface } = await import("@/lib/harness-mcp");
    const product = await createProduct(`Speed ${Math.random().toString(36).slice(2)}`);
    const has = async (seat: { job: import("@/lib/domain/jobs").SessionJob | null; rolesOn: import("@/lib/domain/jobs").RoleJob[]; todoId?: string }) =>
      (await productSurface({ productId: product.id, sessionId: "probe", ...seat })).some((t) => t.name === "read_landing_speed");
    expect(await has({ job: "tech_lead", rolesOn: ["tech_lead"] })).toBe(true);
    expect(await has({ job: "ops_manager", rolesOn: ["ops_manager"] })).toBe(true);
    expect(await has({ job: "architecture", rolesOn: [] })).toBe(true);
    expect(await has({ job: "tech_lead", rolesOn: [] })).toBe(false);
    expect(await has({ job: "ux_manager", rolesOn: ["ux_manager"] })).toBe(false);
    expect(await has({ job: null, rolesOn: ["tech_lead"], todoId: "probe-todo" })).toBe(false);
    expect(await has({ job: "explore", rolesOn: [] })).toBe(false);
  });

  it("reads the session's own product over the windows given, and refuses a window that ends before it starts", async () => {
    const { readLandingSpeedTools } = await import("./ops-manager");
    const product = await createProduct(`Speed ${Math.random().toString(36).slice(2)}`);
    const tool = readLandingSpeedTools(product.id)[0] as unknown as { run(args: object): Promise<string> };
    const read = JSON.parse(String(await tool.run({ windows: [{ from: "2026-10-12T00:00:00Z", to: "2026-10-19T00:00:00Z" }] })));
    expect(read).toEqual({ windows: [{ from: "2026-10-12T00:00:00.000Z", to: "2026-10-19T00:00:00.000Z", recorded: true, repos: [], checks: [], files: [], places: [] }], flags: [], placeSlowed: expect.any(Boolean) });
    expect(JSON.parse(String(await tool.run({}))).windows).toHaveLength(3);
    await expect(tool.run({ windows: [{ from: "2026-10-19T00:00:00Z", to: "2026-10-12T00:00:00Z" }] })).rejects.toThrow(/ends before it starts/);
  });

  it("names every measure and basis a flag it serves can carry, and memory's units (AFK-5645)", async () => {
    const { readLandingSpeedTools } = await import("./ops-manager");
    const { description } = readLandingSpeedTools("probe")[0]!;
    // A Record over each union, so a member added to either fails to compile here until it is named.
    const measures: Record<import("@/lib/domain/delivery-chains").LandingMeasure, true> = { landing: true, check: true, lost: true, place: true, memory: true };
    const bases: Record<import("@/lib/domain/delivery-chains").LandingBasis, string> = { week_before: "the 7 days before", four_weeks: "four weeks earlier", target: "a target set in the Quality register", limit: "`limit`" };
    for (const m of Object.keys(measures)) expect(description).toContain(`\`${m}\``);
    for (const b of Object.values(bases)) expect(description).toContain(b);
    expect(description).toMatch(/on `memory` in GiB/);
  });
});
