import { describe, expect, it, vi } from "vitest";
import { createEpic, setTodoEpic } from "@/lib/store/bound/epics";
import { createProduct, setTodoReading } from "@/lib/store/bound/products";
import { createTodo, setTodoState } from "@/lib/store/bound/todo-writes";
import { BY_HUMAN, BY_PLATFORM } from "@/lib/domain/todos";
import { epicKey } from "@/lib/order";
import { freshenPlan } from "@/lib/plan-kept";
import type { PlanPayload } from "@/lib/plan-rows";
import { listPlacements } from "@/lib/store/bound/roadmap";
import { signInPerson } from "@/lib/store/bound/people";
import { SIGHT_HEADER } from "@/lib/access";
import { PERSON_HEADER } from "@/lib/sign-in";
import { randomUUID } from "node:crypto";
import { heavy } from "@/lib/tried-testing";
import { SUPERSEDED_HEADER } from "@/lib/refetch-mark";
import { GET, POST } from "./route";
import { GET as rowTodos } from "./todos/route";
import { GET as rowDone } from "./done/route";

vi.mock("@/lib/order-horizon", async (importOriginal) =>
  (await import("@/lib/tried-testing")).slowTried(await importOriginal<typeof import("@/lib/order-horizon")>()),
);

/**
 * Plan's read and moves (AFK-3592): Plan's payload, with none of the keys
 * only the Roadmap drew, whose route went with AFK-3828.
 */
const params = (id: string) => ({ params: Promise.resolve({ id }) });

async function board() {
  const p = await createProduct(`Plan ${Math.random().toString(36).slice(2)}`);
  const epic = await createEpic({ productId: p.id, title: "An epic" });
  const work = await createTodo(p.id, "Work in the epic", BY_HUMAN);
  const proof = await createTodo(p.id, "Prove it on the tier", BY_HUMAN);
  for (const t of [work, proof]) await setTodoEpic(BY_PLATFORM, t.id, epic.id);
  await setTodoReading(work.id, { kind: "feature", size: "L", landsCode: true, reason: null, model: "Sonnet" });
  await setTodoReading(proof.id, { kind: "proof", size: "S", landsCode: false, reason: null, model: "Sonnet" });
  await createTodo(p.id, "Upkeep's own", BY_HUMAN);
  return { p, epic, work, proof };
}

async function get(route: typeof GET, path: string, id: string) {
  await freshenPlan(id);
  return (await (await route(new Request(`http://x/api/products/${id}/${path}`), params(id))).json()) as Record<string, unknown>;
}

describe("/api/products/[id]/plan (AFK-3592)", () => {
  it("answers the rows with their todos by status, band, and each todo's kind and size, and upkeep's counts", async () => {
    const { p, epic, work, proof } = await board();
    const placed = await POST(
      new Request(`http://x/api/products/${p.id}/plan`, { method: "POST", body: JSON.stringify({ place: [epicKey(epic.id)] }) }),
      params(p.id),
    );
    expect(placed.status).toBe(200);
    const plan = (await get(GET, "plan", p.id)) as unknown as PlanPayload;
    const row = plan.rows.find((r) => r.key === epicKey(epic.id))!;
    expect(row).toMatchObject({ state: "placed", band: null, status: { done: 0, proof: 1, proofRunning: 0, running: 0, ready: 1, waiting: 0 } });
    expect(row.todos.find((t) => t.ref === work.ref)).toMatchObject({ kind: "feature", size: "L" });
    expect(row.todos.find((t) => t.ref === proof.ref)).toMatchObject({ kind: "proof", size: "S" });
    expect(plan.upkeep.status).toMatchObject({ waiting: 1 });
    // The bar keeps its spans and the landing kind AFK-3189 reads.
    expect(row.bar).toHaveProperty("segments");
    // The keys only the Roadmap drew are gone (AFK-3828).
    for (const key of ["milestoneCount", "milestones", "runOutH"]) expect(plan).not.toHaveProperty(key);
    for (const key of ["place", "doing", "counts", "cost"]) expect(row).not.toHaveProperty(key);
    for (const key of ["counts", "cost", "next"]) expect(plan.upkeep).not.toHaveProperty(key);
  });

  /* AFK-5854: a press on one of Plan's todos reads Plan again `?fresh` once its write answers, so its word holds until Plan draws it. */
  it("answers `?fresh` from a reading that read every write made before it, as the unfolded row does after it", async () => {
    const { p } = await board();
    await get(GET, "plan", p.id);
    const pressed = await createTodo(p.id, "Pressed from Plan", BY_HUMAN);
    const look = async (query: string) =>
      (await (await GET(new Request(`http://x/api/products/${p.id}/plan${query}`), params(p.id))).json()) as PlanPayload;
    // Without it, the look answers the reading kept before the write.
    expect((await look("")).upkeep.todos.map((t) => t.ref)).not.toContain(pressed.ref);
    const fresh = await look("?rows=folded&fresh");
    expect(fresh.upkeep.status.waiting).toBe(2);
    const row = (await (await rowTodos(new Request(`http://x/api/products/${p.id}/plan/todos?row=upkeep`), params(p.id))).json()) as { todos: { ref: string }[] };
    expect(row.todos.map((t) => t.ref)).toContain(pressed.ref);
  });

  it("answers a look at a tried pace its viewer has since stepped past 409, marked so, Plan's and an unfolded row's alike (AFK-11366)", async () => {
    const { p } = await board();
    await get(GET, "plan", p.id);
    const viewer = `person:${randomUUID()}`;
    const asked = (path: string) => new Request(`http://x/api/products/${p.id}/${path}`, { headers: { [PERSON_HEADER]: viewer } });
    for (const [route, path] of [
      [GET, "plan?rows=folded&pace=9"],
      [rowTodos, "plan/todos?row=upkeep&pace=9"],
    ] as const) {
      heavy.todos = 1000;
      try {
        // The viewer steps on to $8 while $9 is still being worked out.
        const passed = route(asked(path), params(p.id));
        const rested = route(asked(path.replace("pace=9", "pace=8")), params(p.id));
        const res = await passed;
        expect(res.status, path).toBe(409);
        expect(res.headers.get(SUPERSEDED_HEADER)).toBe("1");
        expect((await rested).status, path).toBe(200);
      } finally {
        heavy.todos = 0;
      }
    }
  });

  it("refuses a key that names no row in this Plan", async () => {
    const { p } = await board();
    const res = await POST(new Request(`http://x/api/products/${p.id}/plan`, { method: "POST", body: JSON.stringify({ place: ["epic:nope"] }) }), params(p.id));
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toBe("no such row in this Plan now");
  });

  /* AFK-3785: a row named by an epic homed where the reader can't see goes by an opaque key, which every press and fold hands back. */
  it("sends a Member who can't see an epic its row by an opaque key, and places, unplaces, ices and unfolds it by that key", async () => {
    const p = await createProduct(`Plan hidden ${Math.random().toString(36).slice(2)}`);
    const elsewhere = await createProduct(`Elsewhere ${Math.random().toString(36).slice(2)}`);
    const theirs = await createEpic({ productId: elsewhere.id, title: "Secret plans" });
    const here = await createTodo(p.id, "Work here", BY_HUMAN);
    const done = await createTodo(p.id, "Finished work", BY_HUMAN);
    for (const t of [here, done]) await setTodoEpic(BY_PLATFORM, t.id, theirs.id);
    await setTodoState(BY_PLATFORM, done.id, "closed", "done");
    const own = await createEpic({ productId: p.id, title: "Our own" });
    await setTodoEpic(BY_PLATFORM, (await createTodo(p.id, "Our own work", BY_HUMAN)).id, own.id);
    const ada = await signInPerson({ issuer: "test", subject: randomUUID(), name: "Ada Lovelace" });
    const grace = await signInPerson({ issuer: "test", subject: randomUUID(), name: "Grace Hopper" });
    const as = (products: Record<string, string>, who = ada.id) => ({ [SIGHT_HEADER]: JSON.stringify({ all: null, clients: {}, products }), [PERSON_HEADER]: `person:${who}` });
    const member = as({ [p.id]: "member" });
    const read = async (headers: Record<string, string>) => {
      await freshenPlan(p.id);
      return (await (await GET(new Request(`http://x/api/products/${p.id}/plan`, { headers }), params(p.id))).json()) as PlanPayload;
    };
    const move = (body: object) => POST(new Request(`http://x/api/products/${p.id}/plan`, { method: "POST", body: JSON.stringify(body), headers: member }), params(p.id));
    const placed = async () => (await listPlacements([p.id])).filter((x) => x.position !== null).sort((a, b) => a.position! - b.position!).map((x) => x.key);

    const plan = await read(member);
    const row = plan.rows.find((r) => r.title === "An epic on a product you can't see")!;
    expect(row.key).toMatch(/^hidden:/);
    expect(row.epic).toBeNull();
    expect(JSON.stringify(plan)).not.toContain(theirs.id);
    expect(JSON.stringify(plan)).not.toContain("Secret plans");
    // A reader who sees both is sent the row by its epic, as before.
    const whole = await read(as({ [p.id]: "member", [elsewhere.id]: "viewer" }, grace.id));
    expect(whole.rows.map((r) => r.key)).toContain(epicKey(theirs.id));

    // Placed by its key, and ahead of another row by it.
    expect((await move({ place: [row.key] })).status).toBe(200);
    expect(await placed()).toEqual([epicKey(theirs.id)]);
    expect((await move({ place: [epicKey(own.id)], before: row.key })).status).toBe(200);
    expect(await placed()).toEqual([epicKey(own.id), epicKey(theirs.id)]);
    // Unfolded: its open todos, and its done fold.
    const todos = (await (await rowTodos(new Request(`http://x/api/products/${p.id}/plan/todos?row=${encodeURIComponent(row.key)}`, { headers: member }), params(p.id))).json()) as { todos: { ref: string }[] };
    expect(todos.todos.map((t) => t.ref)).toEqual([here.ref]);
    const fold = (await (await rowDone(new Request(`http://x/api/products/${p.id}/plan/done?row=${encodeURIComponent(row.key)}`, { headers: member }), params(p.id))).json()) as { done: { ref: string }[] };
    expect(fold.done.map((t) => t.ref)).toEqual([done.ref]);
    // Unplaced, iced and thawed by it.
    expect((await move({ unplace: [row.key] })).status).toBe(200);
    expect(await placed()).toEqual([epicKey(own.id)]);
    expect((await move({ ice: [row.key], on: true })).status).toBe(200);
    expect((await listPlacements([p.id])).find((x) => x.key === epicKey(theirs.id))?.icedAt).not.toBeNull();
    expect((await move({ ice: [row.key], on: false })).status).toBe(200);
    // A key that stands for no row moves nothing.
    expect((await move({ place: ["hidden:nothing"] })).status).toBe(409);
    expect((await move({ place: [epicKey(own.id)], before: "hidden:nothing" })).status).toBe(409);
  });
});
