import { describe, expect, it, vi } from "vitest";
import type { HelmTargetSpec, TargetPlace, TerraformTargetSpec } from "../domain/releases";
import type { DeliveryCard } from "../session-channels";
import type { HarnessTool, TextTool } from "../harness-tool";

/**
 * One approval per batch of target and place changes (AFK-7228, the Security
 * lead's ruling in AFK-7189): set_targets puts several target changes on one
 * card; remove_target and set_places raise one only where the change could
 * loosen a gate; removing a chain still raises its card.
 */
vi.hoisted(() => {
  const fs = require("node:fs");
  const p = require("node:path");
  process.env.AFK_HOME = fs.mkdtempSync(p.join(require("node:os").tmpdir(), "afk-batches-"));
});

vi.mock("../shell-env", () => ({
  shellEnv: async () => ({ PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "" }),
}));

const db = { ...(await import("../store/bound/deliveries")), ...(await import("../store/bound/products")), ...(await import("../store/bound/chains")) };
const { deliveryTools } = await import("./delivery");

const tf = (workspace: string): TerraformTargetSpec => ({ kind: "terraform", api: "stub://tfc", organization: "acme", workspace, repo: "infra", directory: "aws", credential: "/nowhere", config: null, health: null });
const LIVE: TargetPlace = { installation: "Acme's live", rung: "production", group: "acme" };
const STAGING: TargetPlace = { installation: "Acme's staging", rung: "staging", group: "acme" };

async function aProduct(clientId?: string) {
  const p = await db.createProduct(`batches ${Math.random().toString(36).slice(2)}`, clientId ? { clientId } : {});
  await db.createProductRepo(p.id, "infra");
  for (const name of ["stg", "prd", "old"]) await db.putDeliveryTarget(p.id, name, tf(name));
  return (await db.getProduct(p.id))!;
}

type Approve = (card: DeliveryCard) => Promise<{ approved: boolean; stored?: string }>;

function tool(productId: string, name: string, approve?: Approve): TextTool {
  const tools: HarnessTool[] = deliveryTools({ productId, sessionId: "sess-ops", approve });
  return tools.find((t) => t.name === name) as TextTool;
}

const recorder = () => {
  const cards: DeliveryCard[] = [];
  const approve: Approve = async (c) => (cards.push(c), { approved: true });
  return { cards, approve };
};

describe("set_targets", () => {
  it("puts two makes, a change and a remove on one card, one block per target, and writes them all on its Accept", async () => {
    const product = await aProduct();
    const { cards, approve } = recorder();
    const out = JSON.parse(
      await tool(product.id, "set_targets", approve).run({
        targets: [
          { name: "stg-2", spec: tf("stg-2") },
          { name: "stg-3", spec: tf("stg-3") },
          { name: "prd", spec: { ...tf("prd"), workspace: "prd-new" } },
          { name: "old", spec: null },
        ],
      } as never),
    );
    expect(cards).toHaveLength(1);
    expect(cards[0]).toMatchObject({
      kind: "targets",
      product: product.name,
      targets: [
        { action: "declare", name: "stg-2", current: null, proposed: expect.any(Array), spec: tf("stg-2") },
        { action: "declare", name: "stg-3", current: null },
        { action: "change", name: "prd", current: expect.any(Array), proposed: expect.any(Array) },
        { action: "remove", name: "old", current: expect.any(Array), proposed: null, spec: null },
      ],
    });
    expect(out).toMatchObject({ approved: true, targets: [{ target: "stg-2" }, { target: "stg-3" }, { target: "prd" }, { target: "old", removed: true }] });
    expect((await db.getDeliveryTarget(product.id, "stg-2"))!.spec).toEqual(tf("stg-2"));
    expect(((await db.getDeliveryTarget(product.id, "prd"))!.spec as TerraformTargetSpec).workspace).toBe("prd-new");
    expect(await db.getDeliveryTarget(product.id, "old")).toBeNull();
  });

  it("judges each declaration against the others as they would stand, so release.from may name one made in the same call", async () => {
    const product = await aProduct();
    await db.createProductRepo(product.id, "deploy");
    const hub: HelmTargetSpec = { kind: "helm", repo: "deploy", script: "deploy/hub/install.sh hub", context: "hub", credential: null, health: null } as HelmTargetSpec;
    const stgHub = { ...hub, script: "deploy/hub/install.sh stg-hub", context: "stg", release: { from: "hub" } } as HelmTargetSpec;
    const { cards, approve } = recorder();
    await tool(product.id, "set_targets", approve).run({ targets: [{ name: "stg-hub", spec: stgHub }, { name: "hub", spec: hub }] } as never);
    expect(cards).toHaveLength(1);
    expect((await db.getDeliveryTarget(product.id, "stg-hub"))!.spec).toMatchObject({ release: { from: "hub" } });
  });

  it("writes nothing on a No, a stored card, or a target that moved while the card waited", async () => {
    const product = await aProduct();
    const batch = { targets: [{ name: "stg-2", spec: tf("stg-2") }, { name: "old", spec: null }] } as never;
    expect(JSON.parse(await tool(product.id, "set_targets", async () => ({ approved: false })).run(batch))).toMatchObject({ approved: false });
    expect(await tool(product.id, "set_targets", async () => ({ approved: false, stored: "stored" })).run(batch)).toBe("stored");
    const moving = tool(product.id, "set_targets", async () => {
      await db.putDeliveryTarget(product.id, "old", { ...tf("old"), health: "https://acme.example/health" });
      return { approved: true };
    });
    await expect(moving.run(batch)).rejects.toThrow(/changed while the card was open, .*nothing was written/);
    expect(await db.getDeliveryTarget(product.id, "stg-2")).toBeNull();
    expect(await db.getDeliveryTarget(product.id, "old")).not.toBeNull();
  });

  it("keeps the card for a batch of removals where one is a chain's step, and removes nothing without a surface", async () => {
    const product = await aProduct();
    await db.putDeliveryChain(product.id, "infra", { artefact: "infra", steps: [{ target: "stg", gates: [] }, { target: "prd", gates: [] }] }, "infra", "0".repeat(40));
    const { cards, approve } = recorder();
    const batch = { targets: [{ name: "old", spec: null }, { name: "prd", spec: null }] } as never;
    await tool(product.id, "set_targets", approve).run(batch);
    expect(cards).toEqual([expect.objectContaining({ kind: "targets", targets: [expect.objectContaining({ action: "remove", name: "old" }), expect.objectContaining({ action: "remove", name: "prd" })] })]);
    const again = await aProduct();
    await db.putDeliveryChain(again.id, "infra", { artefact: "infra", steps: [{ target: "stg", gates: [] }, { target: "prd", gates: [] }] }, "infra", "0".repeat(40));
    await expect(tool(again.id, "set_targets").run(batch)).rejects.toThrow(/no card to raise/);
    expect(await db.getDeliveryTarget(again.id, "old")).not.toBeNull();
    expect(await db.getDeliveryTarget(again.id, "prd")).not.toBeNull();
  });

  it("removes targets nothing delivers through with no card, and refuses a name given twice or a missing one before any", async () => {
    const product = await aProduct();
    const approve = vi.fn(async () => ({ approved: true }));
    await expect(tool(product.id, "set_targets", approve).run({ targets: [{ name: "old", spec: null }, { name: "old", spec: tf("old") }] } as never)).rejects.toThrow(/old is named twice/);
    await expect(tool(product.id, "set_targets", approve).run({ targets: [{ name: "nope", spec: null }, { name: "old", spec: null }] } as never)).rejects.toThrow(/has no delivery target nope/);
    const out = JSON.parse(await tool(product.id, "set_targets").run({ targets: [{ name: "old", spec: null }, { name: "stg", spec: null }] } as never));
    expect(out).toMatchObject({ written: true, targets: [{ target: "old", removed: true }, { target: "stg", removed: true }] });
    expect(approve).not.toHaveBeenCalled();
    expect(await db.getDeliveryTarget(product.id, "old")).toBeNull();
  });
});

describe("remove_target", () => {
  it("removes a target nothing delivers through with no card", async () => {
    const product = await aProduct();
    const approve = vi.fn(async () => ({ approved: true }));
    expect(JSON.parse(await tool(product.id, "remove_target", approve).run({ name: "old" } as never))).toMatchObject({ removed: "old" });
    expect(approve).not.toHaveBeenCalled();
    expect(await db.getDeliveryTarget(product.id, "old")).toBeNull();
  });

  it("keeps the card for a target a chain names as a step", async () => {
    const product = await aProduct();
    await db.putDeliveryChain(product.id, "infra", { artefact: "infra", steps: [{ target: "stg", gates: [] }, { target: "prd", gates: [] }] }, "infra", "0".repeat(40));
    const { cards, approve } = recorder();
    await tool(product.id, "remove_target", approve).run({ name: "prd" } as never);
    expect(cards).toEqual([expect.objectContaining({ kind: "target", action: "remove", name: "prd" })]);
    await expect(tool(product.id, "remove_target").run({ name: "stg" } as never)).rejects.toThrow(/no card to raise/);
  });

  it("keeps the card for a target another target's alsoReach names, one another product hosts, and one with a delivery in flight", async () => {
    const product = await aProduct();
    await db.createProductRepo(product.id, "deploy");
    const hub = { kind: "helm", repo: "deploy", script: "deploy/hub/install.sh hub", context: "hub", credential: null, health: null } as HelmTargetSpec;
    await db.putDeliveryTarget(product.id, "hub", hub);
    await db.putDeliveryTarget(product.id, "cell", { ...hub, script: "deploy/cell/install.sh c", context: "cell", alsoReach: ["hub"] } as HelmTargetSpec);
    const platform = await aProduct(product.clientId);
    await db.putDeliveryTarget(platform.id, "cluster", { ...tf("cluster"), hosts: [{ product: product.name, target: "stg" }] });
    await db.recordEvaluation({ productId: product.id, target: "old", version: "a".repeat(40), changes: [], changeText: "", pins: {}, sessionId: null, job: null });
    for (const name of ["hub", "stg", "old"]) {
      const { cards, approve } = recorder();
      await tool(product.id, "remove_target", approve).run({ name } as never);
      expect(cards, name).toHaveLength(1);
    }
  });
});

describe("set_places", () => {
  const placed = async (place: TargetPlace) => {
    const product = await aProduct();
    await db.putDeliveryTarget(product.id, "prd", { ...tf("prd"), place });
    return product;
  };

  it("writes a plain place change with no card: a new url, or a move onto production", async () => {
    for (const [from, to] of [
      [STAGING, { ...STAGING, url: "https://stg.acme.example/" }],
      [STAGING, { ...STAGING, rung: "production" }],
      [{ ...LIVE, rung: "released" }, LIVE],
    ] as [TargetPlace, TargetPlace][]) {
      const product = await placed(from);
      const approve = vi.fn(async () => ({ approved: true }));
      const out = JSON.parse(await tool(product.id, "set_places", approve).run({ places: [{ target: "prd", place: to }] } as never));
      expect(out).toMatchObject({ written: true });
      expect(approve).not.toHaveBeenCalled();
      expect((await db.getDeliveryTarget(product.id, "prd"))!.spec.place).toEqual(to);
    }
  });

  it("keeps the card for a move off production, off the ladder, to another installation or group, and a place set or cleared", async () => {
    const cases: [TargetPlace | null, TargetPlace | null][] = [
      [LIVE, { ...LIVE, rung: "staging" }],
      [LIVE, { ...LIVE, rung: "released" }],
      [STAGING, { ...STAGING, rung: null }],
      [LIVE, { ...LIVE, installation: "Acme's other live" }],
      [LIVE, { ...LIVE, group: "other" }],
      [null, STAGING],
      [STAGING, null],
    ];
    for (const [from, to] of cases) {
      const product = from ? await placed(from) : await aProduct();
      const { cards, approve } = recorder();
      await tool(product.id, "set_places", approve).run({ places: [{ target: "stg", place: null }, { target: "prd", place: to }] } as never);
      expect(cards, JSON.stringify([from, to])).toEqual([expect.objectContaining({ kind: "places" })]);
    }
  });
});

describe("remove_chain", () => {
  it("still raises its card, since removing a chain loosens its gates", async () => {
    const product = await aProduct();
    await db.putDeliveryChain(product.id, "infra", { artefact: "infra", steps: [{ target: "stg", gates: [] }, { target: "prd", gates: [] }] }, "infra", "0".repeat(40));
    const { cards, approve } = recorder();
    expect(JSON.parse(await tool(product.id, "remove_chain", approve).run({ name: "infra" } as never))).toMatchObject({ approved: true, removed: "infra" });
    expect(cards).toEqual([expect.objectContaining({ kind: "chain", action: "remove", name: "infra" })]);
  });
});
