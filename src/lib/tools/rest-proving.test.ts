import { BY_PLATFORM } from "../domain/todos";
import { describe, expect, it, vi } from "vitest";
import { createLanding, updateLanding } from "@/lib/store/bound/landings";
import { createProduct, getTodo, setTodoOnActivity } from "@/lib/store/bound/products";
import { createTodo } from "@/lib/store/bound/todo-writes";
import { BY_HUMAN } from "@/lib/domain/todos";
import { productTools } from "@/lib/harness-mcp";
import type { DoSessionHooks } from "../session-channels";
import type { HarnessTool } from "../harness-tool";

/**
 * AFK-4932: once a todo has landed since its card went on Activity, a Do's
 * clock rest waits on that work proving itself, whatever `for` it gave, so
 * `rest_until` stores `proving` and says so. Before any landing it stores
 * the purpose the Do gave.
 */

const tick = () => new Promise((r) => setTimeout(r, 5));
const run = (tools: HarnessTool[], input: unknown) => Promise.resolve().then(() => tools.find((t) => t.name === "rest_until")!.run(input as never));
const hooks = (): DoSessionHooks => ({ finish: vi.fn(), speaker: () => null, holdsCard: true });

async function onActivity() {
  const product = await createProduct(`Rest proving ${Math.random().toString(36).slice(2)}`);
  const todo = await createTodo(product.id, "The work", BY_HUMAN);
  await setTodoOnActivity(BY_PLATFORM, todo.id, true);
  await tick();
  const tools = await productTools(product.id, "some-session-id", todo.id, { hooks: hooks() });
  return { product, todo, tools };
}

async function landing(productId: string, ref: string, state: "landed" | "failed") {
  const l = await createLanding({ productId, repoName: "app", sessionId: null, ref, branch: "b", headSha: "abc1234" });
  await updateLanding(l.id, { state, landedSha: state === "landed" ? "def5678" : null });
}

const soon = () => new Date(Date.now() + 60 * 60_000).toISOString();

describe("rest_until after a landing (AFK-4932)", () => {
  it("stores proving for a blocked rest once the todo has landed since its card went on Activity, and says so", async () => {
    const { product, todo, tools } = await onActivity();
    await landing(product.id, todo.ref, "landed");
    const out = JSON.parse((await run(tools, { at: soon(), why: "a week of readings", for: "blocked" })) as string);
    expect(out).toMatchObject({ resting: true, for: "proving" });
    expect(out.why).toMatch(/landed since its card went on Activity/);
    expect((await getTodo(todo.id))!.restFor).toBe("proving");
  });

  it("keeps blocked with no landing, a failed one, or one from before its card last went on Activity", async () => {
    const { product, todo, tools } = await onActivity();
    await landing(product.id, todo.ref, "failed");
    expect(JSON.parse((await run(tools, { at: soon(), why: "dns", for: "blocked" })) as string)).toMatchObject({ for: "blocked" });
    expect((await getTodo(todo.id))!.restFor).toBe("blocked");

    // An earlier pass's landing: the card left and went back on since.
    await landing(product.id, todo.ref, "landed");
    await setTodoOnActivity(BY_PLATFORM, todo.id, false);
    await tick();
    await setTodoOnActivity(BY_PLATFORM, todo.id, true);
    await run(tools, { at: soon(), why: "dns", for: "blocked" });
    expect((await getTodo(todo.id))!.restFor).toBe("blocked");
  });

  it("stores proving for a landing asked for before its card went back on Activity that landed after (AFK-5280)", async () => {
    const { product, todo, tools } = await onActivity();
    await setTodoOnActivity(BY_PLATFORM, todo.id, false);
    const l = await createLanding({ productId: product.id, repoName: "app", sessionId: null, ref: todo.ref, branch: "b", headSha: "abc1234" });
    await tick();
    await setTodoOnActivity(BY_PLATFORM, todo.id, true);
    await tick();
    await updateLanding(l.id, { state: "landed", landedSha: "def5678" });
    expect(JSON.parse((await run(tools, { at: soon(), why: "dns", for: "blocked" })) as string)).toMatchObject({ for: "proving" });
    expect((await getTodo(todo.id))!.restFor).toBe("proving");
  });

  it("keeps proving as the Do gave it", async () => {
    const { todo, tools } = await onActivity();
    await run(tools, { at: soon(), why: "soak", for: "proving" });
    expect((await getTodo(todo.id))!.restFor).toBe("proving");
  });
});
