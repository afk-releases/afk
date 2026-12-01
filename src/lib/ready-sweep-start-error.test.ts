/* AFK-12302: a failed start's error the ready sweep logs or stores is cut before what it quotes, and redacted. */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createProduct, getTodo, recordStartFailure, setTodoIncident, setTodoOnActivity, setTodoRest } from "@/lib/store/bound/products";
import { connection } from "@/lib/store/bound/connection";
import { createTodo } from "@/lib/store/bound/todo-writes";
import { createVerification, getVerification } from "@/lib/store/bound/verifications";
import { BY_HUMAN, BY_PLATFORM } from "@/lib/domain/todos";
import { LOCAL_CELL_ID, resumeCell, setLocalCeiling } from "./capacity";
import { log } from "./log";
import { queue } from "./order-testing";
import { sweep, type SweepWorld } from "./ready-sweep";
import { preparedBoard } from "./store/prepared-state";

const SECRET = "fixture-start-secret-12302";
const ERROR = `the kubeconfig could not be parsed: apiVersion: v1 token: ${SECRET}`;
const CUT = "the kubeconfig could not be parsed";

/**
 * The sweep's world, in which every start it makes fails with an error that
 * quotes a secret after its first `: `, as a parser's does: a new Do's, a
 * retried fresh start's, a due revive's and a queued Verify's.
 */
function world(retrying: string[] = []) {
  const w: SweepWorld = {
    startFailed: async () => await Promise.all(retrying.map(async (id) => (await getTodo(id))!)),
    retryAnswers: async () => false,
    liveSessions: () => [],
    startDo: async () => {
      throw new Error(ERROR);
    },
    reviveRest: async () => {
      throw new Error(ERROR);
    },
    freshStartNeverUp: async () => true,
    retryStart: async () => {
      throw new Error(ERROR);
    },
    startVerify: async () => ERROR,
  };
  return w;
}

let restore: () => Promise<void>;
let lines: string[];
beforeAll(async () => {
  restore = await preparedBoard();
});
beforeEach(async () => {
  await restore();
  await setLocalCeiling(8);
  await resumeCell(LOCAL_CELL_ID);
  lines = [];
  for (const level of ["error", "warn", "info"] as const) {
    vi.spyOn(log, level).mockImplementation((...args: unknown[]) => {
      lines.push(args.map(String).join(" "));
    });
  }
});
afterEach(() => {
  vi.restoreAllMocks();
});

async function onActivity(title: string) {
  const product = await createProduct(`Start error ${Math.random()}`);
  const todo = await createTodo(product.id, title, BY_HUMAN);
  await setTodoOnActivity(BY_PLATFORM, todo.id, true);
  return todo;
}

describe("a failed start's error the ready sweep logs or stores (AFK-12302)", () => {
  it("a retried fresh start that throws is logged and stored cut, with no secret", async () => {
    const todo = await onActivity("died on Start");
    await recordStartFailure(todo.id, "didn't start · its runner died");
    const at = Date.parse((await getTodo(todo.id))!.startFailedAt!);

    await sweep(world([todo.id]), at + 60_001);
    const said = lines.join("\n");
    expect(said).not.toContain(SECRET);
    expect(said).toContain(`the ready sweep could not start ${todo.ref} again: ${CUT}`);
    const why = (await getTodo(todo.id))!.startFailedWhy;
    expect(why).toBe(`didn't start · ${CUT}`);
    expect(why).not.toContain(SECRET);
  });

  it("a queued Verify whose start fails is logged and counted cut, with no secret", async () => {
    const todo = await onActivity("parked on its Verify");
    const v = await createVerification({
      productId: todo.productId,
      todoId: todo.id,
      doSessionId: "the-do",
      repoName: "app",
      branch: "b",
      headSha: "a".repeat(40),
      patchId: "p".repeat(40),
      messagesId: "m".repeat(64),
      round: 1,
      proof: "ran it",
      disputes: [],
      rulings: [],
    });

    await sweep(world());
    const said = lines.join("\n");
    expect(said).not.toContain(SECRET);
    expect(said).toContain(`the ready sweep could not start ${todo.ref}'s Verify, round 1: ${CUT}`);
    const row = (await getVerification(v.id))!;
    expect(row.startFailures).toBe(1);
    expect(row.startFailedWhy).toContain(CUT);
    expect(row.startFailedWhy).not.toContain(SECRET);
  });

  it("a due revive that throws is logged cut, with no secret", async () => {
    const todo = await onActivity("resting");
    await setTodoRest(BY_PLATFORM, todo.id, { at: "2000-01-01T00:00:00.000Z", why: "waiting", for: "blocked" });

    await sweep(world());
    const said = lines.join("\n");
    expect(said).not.toContain(SECRET);
    expect(said).toContain(`the ready sweep could not revive ${todo.ref}: ${CUT}`);
    const why = (await getTodo(todo.id))!.restWhy;
    expect(why).toContain(CUT);
    expect(why).not.toContain(SECRET);
  });

  it("a new Do whose start throws is logged cut, with no secret", async () => {
    const product = await createProduct(`Start error ${Math.random()}`);
    const todo = await createTodo(product.id, "new work", BY_HUMAN);
    await queue([todo.id]);

    await sweep(world());
    const said = lines.join("\n");
    expect(said).not.toContain(SECRET);
    expect(said).toContain(`the ready sweep could not start ${todo.ref}: ${CUT}`);
  });

  it("a new Do whose start throws is recorded cut, with no secret, where the sweep passes over it", async () => {
    const product = await createProduct(`Start error ${Math.random()}`);
    const broken = await createTodo(product.id, "breaks on start", BY_HUMAN);
    const next = await createTodo(product.id, "starts", BY_HUMAN);
    await queue([broken.id, next.id]);
    const w = world();
    w.startDo = async (id) => {
      if (id === broken.id) throw new Error(ERROR);
      return "a-session";
    };

    await sweep(w);
    const rows = (await connection.db.prepare("SELECT passed FROM sweep_starts WHERE todo_id = ?").all(next.id)) as { passed: unknown }[];
    const passed = JSON.stringify(rows);
    expect(passed).toContain(CUT);
    expect(passed).not.toContain(SECRET);
  });

  it("an incident whose start throws is stamped and held cut, with no secret", async () => {
    const product = await createProduct(`Start error ${Math.random()}`);
    const todo = await createTodo(product.id, "prd is down", BY_HUMAN);
    await setTodoIncident(BY_PLATFORM, todo.id, "prd is down");

    await sweep(world());
    const [stamp] = (await connection.db.prepare("SELECT incident_wait FROM todos WHERE id = ?").all(todo.id)) as { incident_wait: string | null }[];
    expect(stamp.incident_wait).toContain(CUT);
    expect(stamp.incident_wait).not.toContain(SECRET);
    const holds = JSON.stringify(await connection.db.prepare("SELECT * FROM sweep_holds WHERE product_id = ?").all(product.id));
    expect(holds).toContain(CUT);
    expect(holds).not.toContain(SECRET);
  });
});
