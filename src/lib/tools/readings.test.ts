import { describe, expect, it } from "vitest";
import { createClient } from "@/lib/store/bound/clients";
import { createProduct, createProductRepo } from "@/lib/store/bound/products";
import { createLanding, finishCheckRun, recordCheckReadings, startCheckRun, updateLanding } from "@/lib/store/bound/landings";
import { createSession } from "@/lib/store/bound/sessions";
import { createTodo } from "@/lib/store/bound/todo-writes";
import { BY_HUMAN } from "@/lib/domain/todos";
import type { TextTool } from "@/lib/harness-tool";
import { READ_READINGS_REFUSAL, readingsTools } from "./readings";

/**
 * `read_readings` (AFK-10240): each check's newest readings on main, and with
 * `since` the newest at or before it, for an exploration or a role, and
 * refused to a Do; another product's only within the session's reach.
 */

let n = 0;
async function world() {
  const client = await createClient(`Readings client ${++n}`);
  const product = await createProduct(`Readings ${n}`, { clientId: client.id });
  await createProductRepo(product.id, "app");
  const landing = await createLanding({ productId: product.id, repoName: "app", sessionId: null, ref: "T-1", branch: "b", headSha: "a" });
  await updateLanding(landing.id, { state: "landed", landedSha: "f" });
  const run = async (landingId: string | null, sha: string, at: string, value: number) => {
    const r = await startCheckRun({ productId: product.id, repoName: "app", landingId, name: "gate", trigger: landingId ? "land" : "schedule", sha });
    await finishCheckRun(r.id, "passed", "ok", null, at);
    await recordCheckReadings(r.id, { readings: [{ name: "answers correct", value, unit: "share", target: 0.9, better: "higher" }] });
  };
  await run(null, "s1", "2026-11-01T09:00:00.000Z", 0.8);
  await run(landing.id, "s2", "2026-11-10T09:00:00.000Z", 0.91);
  const call = (sessionId: string, input: object) => (readingsTools({ productId: product.id, sessionId })[0] as TextTool).run(input as never);
  return { client, product, call };
}

describe("read_readings (AFK-10240)", () => {
  it("gives an exploration each check's newest readings on main, and with since the reading at or before it", async () => {
    const { product, call } = await world();
    const explorer = await createSession("product", product.id, "An exploration");
    const now = JSON.parse(await call(explorer.id, {}));
    expect(now).toEqual({
      productId: product.id,
      checks: [
        {
          repo: "app",
          check: "gate",
          newest: { runId: expect.any(String), trigger: "land", sha: "s2", at: "2026-11-10T09:00:00.000Z", readings: [{ name: "answers correct", value: 0.91, unit: "share", target: 0.9, better: "higher" }] },
        },
      ],
    });
    const moved = JSON.parse(await call(explorer.id, { since: "2026-11-05" }));
    expect(moved.since).toBe("2026-11-05T00:00:00.000Z");
    expect(moved.checks[0].atSince).toMatchObject({ trigger: "schedule", sha: "s1", readings: [{ value: 0.8 }] });
    expect(JSON.parse(await call(explorer.id, { since: "2026-10-01" })).checks[0].atSince).toBeNull();
    expect(JSON.parse(await call(explorer.id, { check: "other" })).checks).toEqual([]);
  });

  it("refuses a Do, and a time it can't read", async () => {
    const { product, call } = await world();
    const todo = await createTodo(product.id, "Gets built", BY_HUMAN);
    const doRow = await createSession("todo", todo.id, "Do", "do");
    await expect(call(doRow.id, {})).rejects.toThrow(READ_READINGS_REFUSAL);
    const explorer = await createSession("product", product.id, "An exploration");
    await expect(call(explorer.id, { since: "last week" })).rejects.toThrow(/^read_readings: since must be an ISO date or time/);
  });

  it("reads another product only within the session's reach", async () => {
    const { product } = await world();
    const other = await world();
    const explorer = await createSession("product", product.id, "An exploration");
    const tool = readingsTools({ productId: product.id, sessionId: explorer.id })[0] as TextTool;
    await expect(tool.run({ product_id: other.product.id } as never)).rejects.toThrow("is outside what this session may read");
  });
});
