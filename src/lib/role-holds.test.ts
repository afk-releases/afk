import { describe, expect, it } from "vitest";
import { BY_HUMAN, BY_PLATFORM } from "@/lib/domain/todos";
import { createProduct } from "@/lib/store/bound/products";
import { createTodo, fileHold, setTodoState } from "@/lib/store/bound/todo-writes";
import { getRoleHold, openRoleHolds, storeRoleHold } from "@/lib/store/bound/role-holds";
import { roleWordsDue } from "@/lib/store/bound/do-messages";
import { createSession } from "@/lib/store/bound/sessions";
import type { RoleHoldEvent } from "@/lib/store/role-holds";
import type { RoleWords } from "@/lib/store/do-messages";
import { platformHoldWorld, questionHoldsFor, sayWithQuestionHolds, sweepRoleHolds, type HoldWorld } from "./role-holds";
import { platformText } from "./platform-text";

/*
 * AFK-11121: a role's stored hold is told once at its event, with its line
 * alone, titled by that event; told once as lapsed where the event can no
 * longer come; and a question hold rides that Do's questions instead.
 */

const NOW = new Date("2026-11-27T12:00:00.000Z");
const far = () => new Date(Date.now() + 60 * 60 * 1000).toISOString();
const long = () => new Date(Date.now() - 60 * 60 * 1000).toISOString();

/** The platform's reads, with a delivery's answer and the door stood in for. */
function world(delivered: Awaited<ReturnType<HoldWorld["delivered"]>> = "waiting") {
  const said: RoleWords[] = [];
  const w: HoldWorld = { ...platformHoldWorld, delivered: async () => delivered, say: async (words) => void said.push(words) };
  return { w, said };
}

async function aProduct() {
  const product = await createProduct(`Stored holds ${Math.random().toString(36).slice(2)}`);
  const todo = await createTodo(product.id, "Something the ops manager waits on", BY_HUMAN);
  return { product, todo };
}

const store = (productId: string, event: RoleHoldEvent, line = "Read copy-moves.ts against the landing.", cut: string | null = null) =>
  storeRoleHold({ productId, job: "ops_manager", line, event, cut, storedBy: "ops-session" });

const mine = (said: RoleWords[], productId: string) => said.filter((w) => w.productId === productId);

describe("a stored hold at its event", () => {
  it("is told once when its todo closes done, with its line alone, titled by its event", async () => {
    const { product, todo } = await aProduct();
    const hold = await store(product.id, { kind: "closes", todo: todo.ref });
    const { w, said } = world();
    await sweepRoleHolds(NOW, w);
    expect(mine(said, product.id)).toEqual([]);

    await setTodoState(BY_PLATFORM, todo.id, "closed", "done");
    await sweepRoleHolds(NOW, w);
    await sweepRoleHolds(NOW, w);
    const told = mine(said, product.id);
    expect(told).toHaveLength(1);
    expect(told[0]).toMatchObject({ job: "ops_manager", key: `stored-hold:${hold.id}`, wakeLabel: `Owed when ${todo.ref} is done`, event: { type: "hold_due" } });
    expect(told[0].message).toContain("> Read copy-moves.ts against the landing.");
    expect(told[0].message).toContain("under the policies your role works by");
    expect(told[0].message).not.toMatch(/standing holds/i);
    expect(await getRoleHold(hold.id)).toMatchObject({ toldAs: "due" });
    expect(await openRoleHolds({ productId: product.id, job: "ops_manager" })).toEqual([]);
  });

  it("keeps the words owed where the say never arrives, and never tells the hold twice", async () => {
    const { product, todo } = await aProduct();
    const hold = await store(product.id, { kind: "closes", todo: todo.ref });
    await setTodoState(BY_PLATFORM, todo.id, "closed", "done");
    const failing: HoldWorld = { ...platformHoldWorld, say: async () => { throw new Error("start failed"); } };
    expect(await sweepRoleHolds(NOW, failing)).toBe(1);
    // Saved for the owed words sweep, which says them again (`role-words.ts`).
    const owed = (await roleWordsDue(far(), long())).filter((x) => x.productId === product.id);
    expect(owed.map((x) => x.key)).toEqual([`stored-hold:${hold.id}`]);
    const { w, said } = world();
    expect(await sweepRoleHolds(NOW, w)).toBe(0);
    expect(mine(said, product.id)).toEqual([]);
  });

  it("is told once when its todo's landing reaches main, while the todo is still open", async () => {
    const { product, todo } = await aProduct();
    const hold = await store(product.id, { kind: "lands", todo: todo.ref });
    const { said } = world();
    let landed = false;
    const w: HoldWorld = { ...platformHoldWorld, landed: async (productId, ref) => landed && productId === product.id && ref === todo.ref, say: async (words) => void said.push(words) };
    await sweepRoleHolds(NOW, w);
    expect(mine(said, product.id)).toEqual([]);
    landed = true;
    await sweepRoleHolds(NOW, w);
    await setTodoState(BY_PLATFORM, todo.id, "closed", "done");
    await sweepRoleHolds(NOW, w);
    expect(mine(said, product.id).map((x) => x.wakeLabel)).toEqual([`Owed when ${todo.ref} lands`]);
    expect(await getRoleHold(hold.id)).toMatchObject({ toldAs: "due" });
  });

  it("is told when an ask closes, whatever its outcome", async () => {
    const { product } = await aProduct();
    const ask = (await fileHold({ productId: product.id, hold: "ask", title: "Take a tap", body: "x", action: null, check: null, filedBy: { creator: "agent", sessionId: null }, forTodos: [] })).hold;
    await store(product.id, { kind: "ask_closes", todo: ask.ref });
    await setTodoState(BY_PLATFORM, ask.id, "closed", "wont_do");
    const { w, said } = world();
    await sweepRoleHolds(NOW, w);
    expect(mine(said, product.id).map((x) => x.wakeLabel)).toEqual([`Owed when ${ask.ref} closes`]);
  });

  it("is told at its day, and at a delivery carrying its commit", async () => {
    const { product } = await aProduct();
    await store(product.id, { kind: "date", day: "2026-11-28" }, "Read the release build.");
    await store(product.id, { kind: "delivery", target: "hub", repo: "afk", commit: "7344f0b1c2d3e4f5a6b7c8d9e0f1a2b3c4d5e6f7" }, "Deliver the fence.");
    const waiting = world("waiting");
    await sweepRoleHolds(NOW, waiting.w);
    expect(mine(waiting.said, product.id)).toEqual([]);

    const met = world("met");
    await sweepRoleHolds(new Date("2026-11-28T00:01:00.000Z"), met.w);
    expect(mine(met.said, product.id).map((x) => x.wakeLabel).sort()).toEqual(["Owed on 28 Nov 2026", "Owed when hub carries afk 7344f0b"]);
  });
});

describe("a stored hold whose event can no longer come", () => {
  it("is told once as lapsed where its todo closes won't do", async () => {
    const { product, todo } = await aProduct();
    const hold = await store(product.id, { kind: "lands", todo: todo.ref });
    await setTodoState(BY_PLATFORM, todo.id, "closed", "wont_do");
    const { w, said } = world();
    await sweepRoleHolds(NOW, w);
    await sweepRoleHolds(NOW, w);
    const told = mine(said, product.id);
    expect(told).toHaveLength(1);
    expect(told[0]).toMatchObject({ wakeLabel: `Lapsed: owed when ${todo.ref} lands`, event: { type: "hold_lapsed" } });
    expect(told[0].message).toContain(`${todo.ref} closed as won't do`);
    expect(await getRoleHold(hold.id)).toMatchObject({ toldAs: "lapsed" });
  });

  it("is told once as lapsed once its cut passes with nothing met", async () => {
    const { product, todo } = await aProduct();
    await store(product.id, { kind: "closes", todo: todo.ref }, "Write rider 39.", "2026-11-27");
    const { w, said } = world();
    await sweepRoleHolds(NOW, w);
    expect(mine(said, product.id)).toEqual([]);
    await sweepRoleHolds(new Date("2026-11-28T09:00:00.000Z"), w);
    await sweepRoleHolds(new Date("2026-11-29T09:00:00.000Z"), w);
    const told = mine(said, product.id);
    expect(told.map((x) => x.wakeLabel)).toEqual([`Lapsed: owed when ${todo.ref} is done`]);
    expect(told[0].message).toContain("its cut, 27 Nov 2026, has passed");
  });

  it("tells a question hold as lapsed once its todo closes before its Do asks", async () => {
    const { product, todo } = await aProduct();
    await store(product.id, { kind: "question", todo: todo.ref });
    await setTodoState(BY_PLATFORM, todo.id, "closed", "done");
    const { w, said } = world();
    await sweepRoleHolds(NOW, w);
    expect(mine(said, product.id).map((x) => x.wakeLabel)).toEqual([`Lapsed: owed when ${todo.ref} asks`]);
  });
});

describe("a hold keyed to a Do's question", () => {
  it("is claimed for that todo's Do asking this role, never by the sweep, and goes back where the batch reaches nobody", async () => {
    const { product, todo } = await aProduct();
    const hold = await store(product.id, { kind: "question", todo: todo.ref }, "Answer with the cap you set on 26 Nov.");
    const { w, said } = world();
    await sweepRoleHolds(NOW, w);
    expect(mine(said, product.id)).toEqual([]);

    const exploration = await createSession("product", product.id, "An exploration");
    expect((await questionHoldsFor({ productId: product.id, job: "ops_manager" }, exploration.id, todo.ref)).holds).toEqual([]);
    const doRow = await createSession("todo", todo.id, `Do ${todo.ref}`, "do");
    expect((await questionHoldsFor({ productId: product.id, job: "tech_lead" }, doRow.id, todo.ref)).holds).toEqual([]);

    const first = await questionHoldsFor({ productId: product.id, job: "ops_manager" }, doRow.id, todo.ref);
    expect(first.holds).toEqual([{ line: "Answer with the cap you set on 26 Nov.", owed: `Owed when ${todo.ref} asks` }]);
    expect((await questionHoldsFor({ productId: product.id, job: "ops_manager" }, doRow.id, todo.ref)).holds).toEqual([]);
    await first.untell();
    expect(await getRoleHold(hold.id)).toMatchObject({ toldAt: null });
    expect((await questionHoldsFor({ productId: product.id, job: "ops_manager" }, doRow.id, todo.ref)).holds).toHaveLength(1);
    expect(await getRoleHold(hold.id)).toMatchObject({ toldAs: "due" });
  });

  it("goes back untold where the questions reach nobody, or their say throws, and stays told where they are heard", async () => {
    const { product, todo } = await aProduct();
    const hold = await store(product.id, { kind: "question", todo: todo.ref }, "Answer with the cap set on 26 Nov.");
    const doRow = await createSession("todo", todo.id, `Do ${todo.ref}`, "do");
    const to = { productId: product.id, job: "ops_manager" };
    const asked = platformText("Cap?");
    const heard = (r: string) => r === "heard";

    const nobody = await sayWithQuestionHolds({ to, askerId: doRow.id, todoRef: todo.ref, message: asked, heard }, async (said) => (String(said).includes("Answer with the cap") ? "nobody" : "unsaid"));
    expect(nobody).toBe("nobody");
    expect(await getRoleHold(hold.id)).toMatchObject({ toldAt: null });

    await expect(sayWithQuestionHolds({ to, askerId: doRow.id, todoRef: todo.ref, message: asked, heard }, async () => { throw new Error("start failed"); })).rejects.toThrow("start failed");
    expect(await getRoleHold(hold.id)).toMatchObject({ toldAt: null });

    let words = "";
    await sayWithQuestionHolds({ to, askerId: doRow.id, todoRef: todo.ref, message: asked, heard }, async (said) => ((words = String(said)), "heard"));
    expect(words).toMatch(/^Before these questions:[\s\S]*Answer with the cap set on 26 Nov\.[\s\S]*Cap\?$/);
    expect(await getRoleHold(hold.id)).toMatchObject({ toldAs: "due" });
  });
});
