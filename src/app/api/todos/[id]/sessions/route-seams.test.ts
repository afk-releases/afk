import { afterEach, describe, expect, it, vi } from "vitest";
import { LiveSession } from "@/lib/live-session";
import { liveSessions } from "@/lib/live-sessions";
import { sessionManager } from "@/lib/session-manager";
import { createProduct } from "@/lib/store/bound/products";
import { createTodo } from "@/lib/store/bound/todo-writes";
import { PERSONAL_CLIENT_ID } from "@/lib/store/clients";
import { BY_HUMAN } from "@/lib/domain/todos";
import { ScriptedCli, testSpec, until } from "@/lib/session-manager-testing";

vi.mock("@/lib/push", async (real) => ({
  sessionWarrant: (await real<typeof import("@/lib/push")>()).sessionWarrant,
  notifySessionBlocked: vi.fn(),
  notifySessionWaiting: vi.fn(),
  notifyProviderStop: vi.fn(),
  notifyBudgetSpent: vi.fn(),
}));
vi.mock("@/lib/shell-env", () => ({ recentShellEnv: async () => ({ PATH: "/stub/bin" }) }));

const realFactory = sessionManager.liveSession;

afterEach(() => {
  sessionManager.liveSession = realFactory;
});

/**
 * Start pressed on a server where this route's bundle never loaded the
 * session manager (AFK-5974): Next bundles a module once per bundle, so the
 * route's `session-starts.ts` and the launcher under it are instances of
 * their own. The manager loaded in another bundle, which `vi.resetModules`
 * stands in for here, and set the seams those modules read; held on
 * `globalThis`, they reach this bundle's instances too.
 */
describe("POST /api/todos/[id]/sessions in a bundle without the manager", () => {
  it("starts a Do through the seams the manager set elsewhere", async () => {
    const spawned: ScriptedCli[] = [];
    sessionManager.liveSession = (id) => {
      const cli = new ScriptedCli();
      spawned.push(cli);
      return new LiveSession(id, async () => testSpec(), { query: cli.fn });
    };
    vi.resetModules();
    const { POST } = await import("./route");

    const product = await createProduct(`Seams ${Math.random().toString(36).slice(2)}`, { clientId: PERSONAL_CLIENT_ID });
    const todo = await createTodo(product.id, "work", BY_HUMAN);
    const res = await POST(
      new Request(`http://x/api/todos/${todo.ref}/sessions`, { method: "POST", body: "{}" }),
      { params: Promise.resolve({ id: todo.ref }) },
    );

    expect(res.status).toBe(201);
    const { id } = (await res.json()) as { id: string };
    expect(await until(() => spawned.length === 1)).toBe(true);
    expect(liveSessions.get(id)).toBeDefined();
  });
});
