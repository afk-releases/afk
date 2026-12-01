import { describe, expect, it, vi } from "vitest";
import type { TargetPlace, TerraformTargetSpec } from "../domain/releases";
import type { HarnessTool, TextTool } from "../harness-tool";

/**
 * A write that needs no card is made on what its decision read (AFK-7228):
 * where a target moves, or comes to be delivered through, after the call
 * read it and before it writes, nothing is written.
 */
vi.hoisted(() => {
  const fs = require("node:fs");
  const p = require("node:path");
  process.env.AFK_HOME = fs.mkdtempSync(p.join(require("node:os").tmpdir(), "afk-unasked-races-"));
});

/** Run once just before the next conditional write: the other session's write, landing in between. */
const between = vi.hoisted(() => ({ next: null as null | (() => Promise<void>) }));
vi.mock("../store/bound/deliveries", async (importOriginal) => {
  const real = await importOriginal<typeof import("../store/bound/deliveries")>();
  return {
    ...real,
    writeTargetsIf: async (...args: Parameters<typeof real.writeTargetsIf>) => {
      const run = between.next;
      between.next = null;
      await run?.();
      return real.writeTargetsIf(...args);
    },
  };
});

const db = { ...(await import("../store/bound/deliveries")), ...(await import("../store/bound/products")), ...(await import("../store/bound/chains")) };
const { deliveryTools } = await import("./delivery");

const tf = (workspace: string): TerraformTargetSpec => ({ kind: "terraform", api: "stub://tfc", organization: "acme", workspace, repo: "infra", directory: "aws", credential: "/nowhere", config: null, health: null });
const STAGING: TargetPlace = { installation: "Acme's staging", rung: "staging", group: "acme" };
const LIVE: TargetPlace = { ...STAGING, installation: "Acme's live", rung: "production" };

async function aProduct() {
  const p = await db.createProduct(`unasked races ${Math.random().toString(36).slice(2)}`);
  await db.createProductRepo(p.id, "infra");
  for (const name of ["stg", "prd", "old"]) await db.putDeliveryTarget(p.id, name, tf(name));
  return (await db.getProduct(p.id))!;
}

const tool = (productId: string, name: string): TextTool =>
  (deliveryTools({ productId, sessionId: "sess-ops", approve: async () => ({ approved: true }) }) as HarnessTool[]).find((t) => t.name === name) as TextTool;

describe("a write with no card, raced", () => {
  it("set_places writes nothing where another session moved the target off staging after the call read it", async () => {
    const product = await aProduct();
    await db.putDeliveryTarget(product.id, "stg", { ...tf("stg"), place: STAGING });
    between.next = async () => void (await db.putDeliveryTarget(product.id, "stg", { ...tf("stg"), place: LIVE }));
    await expect(tool(product.id, "set_places").run({ places: [{ target: "stg", place: { ...STAGING, url: "https://stg.acme.example/" } }] } as never)).rejects.toThrow(/nothing was written/);
    expect((await db.getDeliveryTarget(product.id, "stg"))!.spec.place).toEqual(LIVE);
  });

  it("remove_target removes nothing where a chain came to name the target after the call read it", async () => {
    const product = await aProduct();
    between.next = async () => void (await db.putDeliveryChain(product.id, "infra", { artefact: "infra", steps: [{ target: "old", gates: [] }] }, "infra", "0".repeat(40)));
    await expect(tool(product.id, "remove_target").run({ name: "old" } as never)).rejects.toThrow(/nothing was written/);
    expect(await db.getDeliveryTarget(product.id, "old")).not.toBeNull();
  });

  it("set_targets removes none where one of its targets changed after the call read it", async () => {
    const product = await aProduct();
    between.next = async () => void (await db.putDeliveryTarget(product.id, "prd", { ...tf("prd"), health: "https://acme.example/health" }));
    await expect(tool(product.id, "set_targets").run({ targets: [{ name: "old", spec: null }, { name: "prd", spec: null }] } as never)).rejects.toThrow(/nothing was written/);
    expect(await db.getDeliveryTarget(product.id, "old")).not.toBeNull();
    expect(await db.getDeliveryTarget(product.id, "prd")).not.toBeNull();
  });
});
