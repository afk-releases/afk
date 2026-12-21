import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { createClient } from "@/lib/store/bound/clients";
import { createProduct, listDueRests, setTodoOnActivity, setTodoRest } from "@/lib/store/bound/products";
import { createSession } from "@/lib/store/bound/sessions";
import { createTodo } from "@/lib/store/bound/todo-writes";
import { BY_HUMAN, BY_PLATFORM } from "@/lib/domain/todos";
import type { TextTool } from "@/lib/harness-tool";
import { LOCAL_CELL_ID, localCell, pauseCell, resumeCell } from "@/lib/capacity";
import { readPools } from "@/lib/pool-read";
import { currentQueueStatus, queueStatus } from "@/lib/ready-sweep";
import { latestSweepHoldOf, latestSweepHolds } from "@/lib/store/bound/sweep-holds";
import { queueTools } from "./queue";
import { clientDocsTools } from "./surfaces";

vi.mock("@/lib/pool-read", async (actual) => {
  const real = await actual<typeof import("@/lib/pool-read")>();
  return { ...real, readPools: vi.fn(real.readPools) };
});
vi.mock("@/lib/ready-sweep", async (actual) => {
  const real = await actual<typeof import("@/lib/ready-sweep")>();
  return { ...real, currentQueueStatus: vi.fn(async () => ({ cells: [], live: 0, queued: 0, heldForAccount: [], stalledOn: [], products: [], held: [] })), queueStatus: vi.fn(real.queueStatus) };
});
vi.mock("@/lib/store/bound/sweep-holds", async (actual) => {
  const real = await actual<typeof import("@/lib/store/bound/sweep-holds")>();
  return { ...real, latestSweepHolds: vi.fn(real.latestSweepHolds), latestSweepHoldOf: vi.fn(real.latestSweepHoldOf) };
});

/**
 * read_queue's call (AFK-14642): what it reads, each once, and whom it
 * serves. Its fields and cut are `queue-read.test.ts`'s.
 */

let n = 0;
const run = (tools: { name: string }[], input: object) => (tools.find((t) => t.name === "read_queue") as TextTool).run(input as never);

beforeEach(async () => {
  for (const t of await listDueRests("9999-12-31T00:00:00.000Z")) await setTodoRest(BY_PLATFORM, t.id, null);
  vi.clearAllMocks();
});

describe("read_queue's call (AFK-14642)", () => {
  it("reads the shared queue, one readPools() shared with the parked Dos' admission, and the product's own sweep_holds row", async () => {
    const client = await createClient(`Queue client ${++n}`);
    const product = await createProduct(`Queue product ${n}`, { clientId: client.id });
    const parked = await createTodo(product.id, "parked", BY_HUMAN);
    await setTodoOnActivity(BY_PLATFORM, parked.id, true);
    await setTodoRest(BY_PLATFORM, parked.id, { at: "2000-01-01T00:00:00.000Z", why: "waiting", for: "blocked" });
    const explorer = await createSession("product", product.id, "Explores");
    const answer = JSON.parse((await run(queueTools({ productId: product.id, sessionId: explorer.id }), {})) as string);
    expect(answer.parked.map((p: { ref: string }) => p.ref)).toEqual([parked.ref]);
    expect(vi.mocked(currentQueueStatus)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(readPools)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(latestSweepHoldOf)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(queueStatus)).not.toHaveBeenCalled();
    expect(vi.mocked(latestSweepHolds)).not.toHaveBeenCalled();
  });

  it("serves an exploration at client altitude, which names the product", async () => {
    const client = await createClient(`Queue client ${++n}`);
    const product = await createProduct(`Queue product ${n}`, { clientId: client.id });
    const explorer = await createSession("client", client.id, "Explores the client");
    const tools = clientDocsTools(client.id, explorer.id);
    await expect(run(tools, {})).rejects.toThrow(/name the product with product_id/);
    expect(JSON.parse((await run(tools, { product_id: product.id })) as string)).toMatchObject({ product: product.name });
  });

  it("reads the local cell off a hub, as capacity decides it: its pause holds the next start", async () => {
    const client = await createClient(`Queue client ${++n}`);
    const product = await createProduct(`Queue product ${n}`, { clientId: client.id });
    const explorer = await createSession("product", product.id, "Explores");
    const qp = { productId: product.id, queued: 1, stalled: 0, live: 0, liveSince: null, next: { ref: "QUE-1", at: 0 }, runOutAt: null, accountAtLimit: false, accountStop: null, accountHeld: 0, overCeiling: false };
    vi.mocked(currentQueueStatus).mockResolvedValueOnce({ cells: [], live: 0, queued: 1, heldForAccount: [], stalledOn: [], products: [qp], held: [] });
    await pauseCell(LOCAL_CELL_ID, "now", null);
    onTestFinished(async () => void (await resumeCell(LOCAL_CELL_ID)));
    const answer = JSON.parse((await run(queueTools({ productId: product.id, sessionId: explorer.id }), {})) as string);
    const local = (await localCell())!;
    expect(answer.next).toEqual({ ref: "QUE-1", hold: { kind: "paused", line: `${local.name} is paused (now)` } });
    expect(answer.room).toMatchObject({ cell: local.name });
    expect(answer.room.figures).toBeUndefined();
  });

  it("refuses a session on globex the product of acme", async () => {
    const acme = await createClient(`Acme ${++n}`);
    const globex = await createClient(`Globex ${n}`);
    const theirs = await createProduct(`Acme product ${n}`, { clientId: acme.id });
    const ours = await createProduct(`Globex product ${n}`, { clientId: globex.id });
    const explorer = await createSession("product", ours.id, "Explores");
    await expect(run(queueTools({ productId: ours.id, sessionId: explorer.id }), { product_id: theirs.id })).rejects.toThrow(/outside what this session may read/);
  });
});
