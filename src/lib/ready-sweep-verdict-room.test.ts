import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { BY_HUMAN, BY_PLATFORM } from "@/lib/domain/todos";
import { createClient, updateClient } from "@/lib/store/bound/clients";
import { createProduct, listDueRests, setTodoOnActivity, setTodoRest, setTodoWait, updateProduct } from "@/lib/store/bound/products";
import { createSession } from "@/lib/store/bound/sessions";
import { createTodo } from "@/lib/store/bound/todo-writes";
import { createVerification, getVerification, queuedVerifications, startVerification } from "@/lib/store/bound/verifications";
import { LOCAL_CELL_ID, resumeCell, setLocalCeiling } from "./capacity";
import { releaseDoRoom, reportSessions, roomForDo, roomHandedTo, sizeFor } from "./cells/sessions";
import { clearOrders } from "./order-testing";
import { lapseVerify, recordVerify } from "./verify";

/**
 * A change Verify's round hands its Do no room at the verdict (AFK-6072):
 * the Do back for it is handed to the cell at once, and the room the round
 * held is nobody's.
 */

const GiB = 1024 ** 3;
const DO = sizeFor("do", null);
const SENT_BACK = {
  verdict: "send_back" as const,
  findings: [{ id: "F1", kind: "verification" as const, severity: "major" as const, rule: "1.1", where: "a.ts", why: "no test", fix: "add one" }],
};

/** One burst node with room for `room` Dos, no reserve. */
function cell(room: number) {
  reportSessions(LOCAL_CELL_ID, {
    budget: { memoryBytes: 0, reserveBytes: 0, pools: { burst: { nodeBytes: room * DO.memoryBytes + GiB, mostNodes: 1, nodes: ["n1"] } } },
    server: "",
    sandboxes: [],
  });
}

async function productInCell() {
  const client = await createClient(`Verdict room ${Math.random()}`);
  await updateClient(client.id, { cellId: LOCAL_CELL_ID });
  const product = await createProduct(`Verdict room ${Math.random()}`);
  await updateProduct(product.id, { clientId: client.id });
  return product;
}

/** A todo on Activity with a change Verify round queued on its branch. */
async function withRound(productId: string, title: string) {
  const todo = await createTodo(productId, title, BY_HUMAN);
  await setTodoOnActivity(BY_PLATFORM, todo.id, true);
  const v = await createVerification({
    productId,
    todoId: todo.id,
    doSessionId: `do-of-${todo.id}`,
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
  promised.push(todo.id);
  return { todo, v };
}

/** A Do parked on its round, which a Verify session runs: the session's id, to record the verdict with. */
async function parkedOnRunningRound(productId: string, title: string) {
  const { todo, v } = await withRound(productId, title);
  await setTodoWait(BY_PLATFORM, todo.id, { on: { kind: "verify", verificationId: v.id, repo: "app", branch: "b", round: 1 }, why: "my Verify's verdict" });
  const row = await createSession("product", productId, "Verify", "verify");
  expect(await startVerification(v.id, row.id)).toBe(true);
  return { todo, v, verify: row.id };
}

const promised: string[] = [];

beforeEach(async () => {
  await clearOrders();
  for (const t of await listDueRests("9999-12-31T00:00:00.000Z")) await setTodoRest(BY_PLATFORM, t.id, null);
  // Rounds other cases left queued would take this case's room first.
  for (const v of await queuedVerifications()) await startVerification(v.id, `elsewhere-${v.id}`);
  await setLocalCeiling(8);
  await resumeCell(LOCAL_CELL_ID);
});

afterEach(() => {
  for (const t of promised.splice(0)) {
    releaseDoRoom(t, "do");
    releaseDoRoom(t, "verify");
  }
});

describe("a Verify's round hands its Do no room (AFK-6072)", () => {
  it("hands nothing on where the round lapses", async () => {
    cell(1);
    const product = await productInCell();
    const { todo: mine, v } = await parkedOnRunningRound(product.id, "mine");

    expect(await lapseVerify((await getVerification(v.id))!)).toBe(true);
    expect(roomHandedTo(mine.id)).toBe(false);
    expect(await roomForDo(product.id)).toBe(true);
  });

  it("hands nothing on at the verdict", async () => {
    cell(1);
    const product = await productInCell();
    const { todo: mine, verify } = await parkedOnRunningRound(product.id, "mine");

    expect(await recordVerify(verify, SENT_BACK)).toMatchObject({ outcome: "sent_back" });
    expect(roomHandedTo(mine.id)).toBe(false);
  });
});
