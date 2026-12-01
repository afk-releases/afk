import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createProduct, getTodo, listDueRests, setTodoOnActivity, setTodoRest } from "@/lib/store/bound/products";
import { createTodo } from "@/lib/store/bound/todo-writes";
import { BY_HUMAN, BY_PLATFORM } from "@/lib/domain/todos";
import type { AppStatus } from "@/lib/domain/chrome-status";

// The averages' record read fails, as it did at the hub's install of 8 Nov 2026 (AFK-5795).
vi.mock("@/lib/store/bound/measures", async (actual) => ({
  ...(await actual<typeof import("@/lib/store/bound/measures")>()),
  projectionRecords: async () => {
    throw new Error("canceling statement due to statement timeout");
  },
}));

const { LOCAL_CELL_ID, resumeCell, setLocalCeiling } = await import("./capacity");
const { clearOrders, queue } = await import("./order-testing");
const { invalidateProjection } = await import("./projection");
const { queueStatus, sweep } = await import("./ready-sweep");
const { GET } = await import("@/app/api/status/route");

function world() {
  const started: string[] = [];
  const revived: string[] = [];
  return {
    started,
    revived,
    w: {
      startFailed: async () => [],
      retryAnswers: async () => false,
      liveSessions: () => [],
      startDo: async (todoId: string) => {
        await setTodoOnActivity(BY_PLATFORM, todoId, true);
        started.push((await getTodo(todoId))!.title);
      },
      reviveRest: async (todoId: string) => {
        await setTodoRest(BY_PLATFORM, todoId, null);
        revived.push((await getTodo(todoId))!.title);
        return null;
      },
    },
  };
}

const kept = globalThis as unknown as { __afkQueueStatus?: unknown };

beforeEach(async () => {
  await clearOrders();
  for (const t of await listDueRests("9999-12-31T00:00:00.000Z")) await setTodoRest(BY_PLATFORM, t.id, null);
  await setLocalCeiling(8);
  await resumeCell(LOCAL_CELL_ID);
  invalidateProjection();
  kept.__afkQueueStatus = undefined;
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("averages that can't be read (AFK-5795)", () => {
  it("leave the sweep's tick starting and reviving as it would", async () => {
    const product = await createProduct(`Unread ${Math.random()}`);
    const next = await createTodo(product.id, "starts anyway", BY_HUMAN);
    await queue([next.id]);
    const rest = await createTodo(product.id, "revives anyway", BY_HUMAN);
    await setTodoOnActivity(BY_PLATFORM, rest.id, true);
    await setTodoRest(BY_PLATFORM, rest.id, { at: "2000-01-01T00:00:00.000Z", why: "waiting", for: "blocked" });
    const { w, started, revived } = world();

    await sweep(w);
    expect(started).toEqual(["starts anyway"]);
    expect(revived).toEqual(["revives anyway"]);
  });

  it("leave the queue's status read, with no run-out, and /api/status answering before the first tick", async () => {
    const product = await createProduct(`Unread ${Math.random()}`);
    const next = await createTodo(product.id, "queued", BY_HUMAN);
    await queue([next.id]);

    const status = await queueStatus(world().w);
    const mine = status.products.find((p) => p.productId === product.id)!;
    expect(mine.next?.ref).toBe(next.ref);
    expect(mine.runOutAt).toBeNull();

    const res = await GET(new Request(`http://x/api/status?t=${Math.random()}`));
    expect(res.status).toBe(200);
    expect(((await res.json()) as AppStatus).queue.queued).toBeGreaterThan(0);
  });
});
