import { describe, expect, it } from "vitest";
import { createClient } from "@/lib/store/bound/clients";
import { createDoc } from "@/lib/store/bound/docs";
import { createEpic, setTodoEpic } from "@/lib/store/bound/epics";
import { createProduct } from "@/lib/store/bound/products";
import { createSession } from "@/lib/store/bound/sessions";
import { createTodo } from "@/lib/store/bound/todo-writes";
import { SIGHT_HEADER } from "@/lib/access";
import { PERSON_HEADER } from "@/lib/sign-in";
import { BY_HUMAN, type ProductEpic, BY_PLATFORM } from "@/lib/domain/todos";
import { GET } from "./route";

const tag = () => Math.random().toString(36).slice(2);

/**
 * The epic pane's read (AFK-2721): an epic on Globex's product holding a
 * member filed from Acme's by an exploration there, which drew a plan. Tom
 * is a Viewer on Globex's product alone.
 */
async function board() {
  const globex = await createClient(`Globex ${tag()}`);
  const acme = await createClient(`Acme ${tag()}`);
  const mine = await createProduct(`Website ${tag()}`, { clientId: globex.id });
  const theirs = await createProduct(`Till ${tag()}`, { clientId: acme.id });
  const epic = await createEpic({ productId: mine.id, title: "Our launch" });
  const own = await createTodo(mine.id, "Our own work", BY_HUMAN);
  const drawer = await createSession("product", theirs.id, "Their exploration");
  await createDoc({ sessionId: drawer.id, plan: true }, "Their private plan", "…");
  const joined = await createTodo(theirs.id, "Their joined work", { creator: "agent", sessionId: drawer.id });
  await setTodoEpic(BY_PLATFORM, own.id, epic.id);
  await setTodoEpic(BY_PLATFORM, joined.id, epic.id);
  const tom = { [SIGHT_HEADER]: JSON.stringify({ all: null, clients: {}, products: { [mine.id]: "viewer" } }), [PERSON_HEADER]: "person:tom" };
  return { epic, own, joined, drawer, tom };
}

async function read(ref: string, headers: Record<string, string> = {}) {
  const res = await GET(new Request(`http://x/api/epics/${ref}`, { headers }), { params: Promise.resolve({ id: ref }) });
  return { text: await res.clone().text(), body: (await res.json()) as ProductEpic };
}

describe("GET /api/epics/[id]", () => {
  it("counts a member on a product the reader can't see, and names neither its title nor its filer's plans", async () => {
    const b = await board();
    const { text, body } = await read(b.epic.ref, b.tom);
    expect(body.todos.map((r) => r.todo.ref)).toEqual([b.own.ref]);
    expect(body.hiddenTodos).toBe(1);
    expect([...body.members.open, ...body.members.closed]).toEqual([b.own.ref]);
    expect(body.drawnBy).toEqual([expect.objectContaining({ hidden: true, plans: [], designs: [] })]);
    for (const secret of ["Their joined work", b.joined.ref, "Their private plan", "Their exploration", b.drawer.id]) {
      expect(text).not.toContain(secret);
    }
  });

  it("sends a Mac's person the whole epic", async () => {
    const b = await board();
    const { text, body } = await read(b.epic.ref);
    expect(body).not.toHaveProperty("hiddenTodos");
    expect(text).toContain("Their joined work");
    expect(text).toContain("Their private plan");
  });
});
