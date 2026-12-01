import { describe, expect, it, vi } from "vitest";
import type { HelmTargetSpec } from "../domain/releases";
import type { DeliveryCard } from "../session-channels";
import type { HarnessTool, TextTool } from "../harness-tool";

/**
 * `set_target` refuses a helm target's alsoReach (AFK-2146) that names no
 * helm target of the product, or one sharing a context, before any card,
 * and the card says what the run also reaches.
 */
vi.hoisted(() => {
  const fs = require("node:fs");
  const p = require("node:path");
  process.env.AFK_HOME = fs.mkdtempSync(p.join(require("node:os").tmpdir(), "afk-set-target-"));
});

vi.mock("../shell-env", () => ({
  shellEnv: async () => ({ PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "" }),
}));

const db = { ...(await import("../store/bound/deliveries")), ...(await import("../store/bound/products")) };
const { deliveryTools } = await import("./delivery");

const hub: HelmTargetSpec = { kind: "helm", repo: "fixture-deploy", script: "deploy/hub/install.sh hub", context: "fixture-hub", credential: "openbao:delivery/x/clients/c/hub", health: null };
const cell: HelmTargetSpec = { ...hub, script: "deploy/cell/install.sh fixture", context: "fixture-cell", credential: "openbao:delivery/x/clients/c/cell", alsoReach: ["hub"] };

async function aProduct() {
  const p = await db.createProduct(`set target ${Math.random().toString(36).slice(2)}`);
  await db.createProductRepo(p.id, "fixture-deploy");
  await db.putDeliveryTarget(p.id, "hub", hub);
  return (await db.getProduct(p.id))!;
}

function setTarget(productId: string, approve: (card: DeliveryCard) => Promise<{ approved: boolean; stored?: string }>): TextTool {
  const tools: HarnessTool[] = deliveryTools({ productId, sessionId: "sess-ops", approve });
  return tools.find((t) => t.name === "set_target") as TextTool;
}

describe("set_target with alsoReach (AFK-2146)", () => {
  it("refuses a name that is no helm target of the product, or one sharing the target's context, before a card", async () => {
    const product = await aProduct();
    const cards: DeliveryCard[] = [];
    const tool = setTarget(product.id, async (c) => (cards.push(c), { approved: true }));
    await expect(tool.run({ name: "cell", spec: { ...cell, alsoReach: ["nope"] } } as never)).rejects.toThrow(/alsoReach: this product has no delivery target nope/);
    await expect(tool.run({ name: "cell", spec: { ...cell, context: "fixture-hub" } } as never)).rejects.toThrow(/hub's context fixture-hub is cell's own/);
    await expect(tool.run({ name: "cell", spec: { ...cell, alsoReach: ["cell"] } } as never)).rejects.toThrow(/alsoReach names cell itself/);
    expect(cards).toEqual([]);
    expect(await db.getDeliveryTarget(product.id, "cell")).toBeNull();
  });

  it("puts what the run also reaches on the card, with its context, and writes it on Accept", async () => {
    const product = await aProduct();
    const cards: DeliveryCard[] = [];
    await setTarget(product.id, async (c) => (cards.push(c), { approved: true })).run({ name: "cell", spec: cell } as never);
    expect(cards).toHaveLength(1);
    expect((cards[0] as { proposed: string[] }).proposed).toContain("its run also reaches hub's cluster (fixture-hub), as that target is delivered");
    expect(((await db.getDeliveryTarget(product.id, "cell"))!.spec as HelmTargetSpec).alsoReach).toEqual(["hub"]);
  });
});
