import { describe, expect, it } from "vitest";
import * as storeProducts from "@/lib/store/bound/products";
import * as storeSessions from "@/lib/store/bound/sessions";
import * as storeSpend from "@/lib/store/bound/spend";
import * as storeTodoWrites from "@/lib/store/bound/todo-writes";
import { EVAL_SPEND_MAX_BYTES, POST } from "@/app/api/runner/[id]/eval-spend/route";
import { evalSpendFigures, MAX_EVAL_POST_USD } from "./eval-spend";
import { hashToken } from "./sign-in";
import { readCappedJson, readCappedText } from "./capped-body";

/**
 * An eval's cost from a cell pod (AFK-4069): posted to the session's own
 * runner route, held to its runner token, and written against the todo and
 * account its row names, never the body's.
 */

describe("an eval post's figures", () => {
  it("refuses a figure that is not a positive, finite amount any run could spend", () => {
    for (const costUsd of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, "3", null, MAX_EVAL_POST_USD + 0.01]) {
      expect(evalSpendFigures({ costUsd })).toHaveProperty("error");
    }
    expect(evalSpendFigures({ costUsd: 1.5, startedAt: "not a date" })).toHaveProperty("error");
    expect(evalSpendFigures(null)).toHaveProperty("error");
  });

  it("takes a figure up to the cap, with its start and label", () => {
    expect(evalSpendFigures({ costUsd: MAX_EVAL_POST_USD, startedAt: "2026-11-02T03:00:00Z", label: "afk · 1 case" })).toEqual({
      costUsd: MAX_EVAL_POST_USD,
      at: "2026-11-02T03:00:00.000Z",
      label: "afk · 1 case",
    });
  });
});

describe("the runner's eval-spend route", () => {
  async function aDo() {
    const product = await storeProducts.createProduct(`Evals ${crypto.randomUUID()}`);
    const todo = await storeTodoWrites.createTodo(product.id, "Run an eval", { creator: "human" });
    const session = await storeSessions.createSession("todo", todo.id, "Do", "do");
    await storeSessions.setSessionRunner(session.id, hashToken("t0k3n"));
    return { product, todo, session };
  }
  const post = (sessionId: string, token: string, body: unknown) =>
    POST(
      new Request(`http://afk.test/api/runner/${sessionId}/eval-spend`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
      { params: Promise.resolve({ id: sessionId }) },
    );

  it("writes the cost against the token's session and its todo, whatever the body names", async () => {
    const { product, todo, session } = await aDo();
    const other = await aDo();
    const res = await post(session.id, "t0k3n", { costUsd: 2.25, label: "afk · 1 case", sessionId: other.session.id, cwd: "/elsewhere" });
    expect(res.status).toBe(200);
    const rows = await storeSpend.listSpend({ source: "eval", sessionId: session.id });
    expect(rows).toMatchObject([{ costUsd: 2.25, todoId: todo.id, productId: product.id, label: "afk · 1 case" }]);
    expect(await storeSpend.listSpend({ source: "eval", sessionId: other.session.id })).toEqual([]);
  });

  it("refuses another session's token, and a figure past the cap, writing nothing", async () => {
    const { session } = await aDo();
    expect((await post(session.id, "wrong", { costUsd: 1 })).status).toBe(401);
    expect((await post(session.id, "t0k3n", { costUsd: MAX_EVAL_POST_USD * 2 })).status).toBe(400);
    expect((await post(session.id, "t0k3n", { costUsd: -5 })).status).toBe(400);
    expect((await post(session.id, "t0k3n", { costUsd: 1, label: "x".repeat(EVAL_SPEND_MAX_BYTES) })).status).toBe(413);
    expect(await storeSpend.listSpend({ source: "eval", sessionId: session.id })).toEqual([]);
  });
});

describe("a capped body", () => {
  const streamed = (bytes: number) =>
    new Request("http://afk.test/x", {
      method: "POST",
      body: new ReadableStream({
        start(c) {
          for (let i = 0; i < bytes; i += 1024) c.enqueue(new Uint8Array(Math.min(1024, bytes - i)).fill(32));
          c.close();
        },
      }),
      duplex: "half",
    } as RequestInit);

  it("refuses a declared length past the cap unread, and a stream once past it", async () => {
    const big = new Request("http://afk.test/x", { method: "POST", headers: { "content-length": "999999" }, body: "{}" });
    expect(await readCappedJson(big, 100)).toEqual({ tooLarge: true });
    expect(await readCappedText(streamed(5000), 4096)).toEqual({ tooLarge: true });
  });

  it("reads a body within the cap, and gives null for one that isn't JSON", async () => {
    expect(await readCappedText(streamed(2048), 4096)).toEqual({ text: " ".repeat(2048) });
    expect(await readCappedJson(new Request("http://afk.test/x", { method: "POST", body: '{"a":1}' }), 100)).toEqual({ json: { a: 1 } });
    expect(await readCappedJson(new Request("http://afk.test/x", { method: "POST", body: "nope" }), 100)).toEqual({ json: null });
  });
});
