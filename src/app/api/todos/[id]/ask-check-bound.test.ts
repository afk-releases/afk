import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { listCredentials } from "@/lib/store/bound/credentials";
import { createProduct, getTodo } from "@/lib/store/bound/products";
import { createTodo, fileHold } from "@/lib/store/bound/todo-writes";
import { BY_HUMAN, type AskCheck, type AskStep } from "@/lib/domain/todos";
import { CHECK_BOUND } from "@/lib/ask-close";
import { PATCH } from "./route";
import { POST as paste } from "./paste/route";

/** The ask's fixed check never ends: an `az` call or a provider's probe that hangs. */
vi.mock("@/lib/ask-check-sweep", async (original) => ({
  ...(await original<typeof import("@/lib/ask-check-sweep")>()),
  runFixedCheck: () => new Promise(() => {}),
}));

const DOOR_MS = 15_000;
const bound = CHECK_BOUND.ms;

beforeEach(() => {
  CHECK_BOUND.ms = 1_000;
});
afterEach(() => {
  CHECK_BOUND.ms = bound;
});

async function ask(check: AskCheck, steps?: AskStep[]) {
  const product = await createProduct(`Bounded ${Math.random().toString(36).slice(2)}`);
  const work = await createTodo(product.id, "work", BY_HUMAN);
  const { hold } = await fileHold({
    productId: product.id,
    hold: "ask",
    title: "Make the key",
    body: "",
    action: null,
    check,
    ...(steps ? { steps } : {}),
    filedBy: { creator: "agent" },
    forTodos: [work.ref],
  });
  return { product, hold };
}

const call = (id: string) => ({ params: Promise.resolve({ id }) });

/**
 * An ask's Done and a pasted key's Save answer inside the door's cut
 * whatever the ask's check does (AFK-4712): past the bound, the ask stays
 * open and the answer says in words that the check didn't answer.
 */
describe("an ask's check that never ends", () => {
  it("bounds the wait well inside the door's 15 s, leaving 5 s for the writes around it", () => {
    expect(bound).toBeLessThanOrEqual(DOOR_MS - 5_000);
  });

  it("leaves Done answering in words, the ask still open", async () => {
    const { hold } = await ask({ kind: "key_vault_secret", vault: "kv-x", secret: "the-secret" });
    const started = Date.now();
    const res = await PATCH(
      new Request(`http://x/api/todos/${hold.ref}`, { method: "PATCH", body: JSON.stringify({ state: "closed", outcome: "done" }) }),
      call(hold.ref),
    );
    expect(Date.now() - started).toBeLessThan(DOOR_MS);
    expect(res.status).toBe(409);
    expect((await res.json()).ask).toEqual({
      outcome: "cannot_check",
      message: "afk couldn't run this ask's check: it didn't answer within 1 second. afk tries it again within five minutes.",
    });
    expect((await getTodo(hold.id))!.state).toBe("open");

    // Close anyway still closes it, saying the check could not run.
    const anyway = await PATCH(
      new Request(`http://x/api/todos/${hold.ref}`, { method: "PATCH", body: JSON.stringify({ state: "closed", outcome: "done", anyway: true }) }),
      call(hold.ref),
    );
    expect(anyway.status).toBe(200);
    const closed = (await getTodo(hold.id))!;
    expect(closed.state).toBe("closed");
    expect(closed.body).toMatch(/the platform's ask check could not run \(it didn't answer within 1 second\)/);
  });

  it("leaves a pasted key saved, never refused, with the ask still open", async () => {
    const { product, hold } = await ask({ kind: "credential", scope: "product", name: "SLOW_KEY", probe: { provider: "anthropic" } }, [
      { text: "Paste it here.", paste: { name: "SLOW_KEY", scope: "product", jobs: ["do"] } },
    ]);
    const started = Date.now();
    const res = await paste(
      new Request(`http://x/api/todos/${hold.ref}/paste`, { method: "POST", body: JSON.stringify({ value: "sk-slow-key" }) }),
      call(hold.ref),
    );
    expect(Date.now() - started).toBeLessThan(DOOR_MS);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      saved: true,
      closed: false,
      ask: {
        outcome: "cannot_check",
        message: "afk couldn't run this ask's check: it didn't answer within 1 second. afk tries it again within five minutes.",
      },
    });
    expect((await listCredentials(product.id)).map((c) => c.envVar)).toEqual(["SLOW_KEY"]);
    expect((await getTodo(hold.id))!.state).toBe("open");
  });
});
