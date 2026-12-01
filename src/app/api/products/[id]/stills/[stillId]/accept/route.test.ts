import { describe, expect, it } from "vitest";
import { createProduct } from "@/lib/store/bound/products";
import { answerOf, endStill, nameStill, startTakingStill } from "@/lib/store/bound/stills";
import { createTodo } from "@/lib/store/bound/todo-writes";
import { BY_HUMAN } from "@/lib/domain/todos";
import { PERSON_HEADER } from "@/lib/sign-in";
import { POST as accept } from "./route";
import { POST as redirect } from "../redirect/route";

/**
 * Accept and Redirect on a todo's still (AFK-1866): each a person's press
 * alone, refused to a session's token, a driver and a machine, so no session
 * or tool writes an answer.
 */

async function taken() {
  const product = await createProduct(`shop-${Math.random().toString(36).slice(2, 8)}`);
  const todo = await createTodo(product.id, "The order form, empty", BY_HUMAN);
  const still = await nameStill({ productId: product.id, todoId: todo.id, todoRef: todo.ref, repoName: "app", line: "the order form, empty", check: "e2e", test: { file: "e2e/s.spec.js", name: "empty" }, attachment: "still", sessionId: null });
  await startTakingStill(still.id, "landing", "c".repeat(40));
  await endStill(still.id, { state: "taken", file: `${still.id}.png`, mediaType: "image/png" });
  return { product, todo, still };
}

function req(who: string | null, body: unknown = {}): Request {
  return new Request("http://afk.test/x", {
    method: "POST",
    headers: { "content-type": "application/json", ...(who ? { [PERSON_HEADER]: who } : {}) },
    body: JSON.stringify(body),
  });
}

const params = (id: string, stillId: string) => ({ params: Promise.resolve({ id, stillId }) });

describe("Accept and Redirect on a still are a person's press alone", () => {
  for (const who of ["runner:s1", "driver:tier.local", "mac:m1", "research:r1", null]) {
    it(`refuse ${who ?? "a call no proxy named"}, and write nothing`, async () => {
      const { product, still } = await taken();
      const a = await accept(req(who), params(product.id, still.id));
      expect(a.status).toBe(403);
      expect((await a.json()).error).toMatch(/a person's press alone/);
      const r = await redirect(req(who, { words: "No." }), params(product.id, still.id));
      expect(r.status).toBe(403);
      expect(await answerOf(still.id)).toBeNull();
    });
  }

  it("accepts for a person against the commit it was taken at, and refuses a second press", async () => {
    const { product, todo, still } = await taken();
    const res = await accept(req("loopback"), params(product.id, still.id));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, ref: todo.ref });
    expect(await answerOf(still.id)).toMatchObject({ how: "accepted", version: "c".repeat(40) });
    expect((await accept(req("loopback"), params(product.id, still.id))).status).toBe(409);
    expect((await redirect(req("loopback", { words: "x" }), params(product.id, still.id))).status).toBe(409);
  });

  it("refuses a Redirect with no words before it reaches anyone", async () => {
    const { product, still } = await taken();
    expect((await redirect(req("loopback", { words: " " }), params(product.id, still.id))).status).toBe(400);
  });
});
