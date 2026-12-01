import { describe, expect, it, vi } from "vitest";
import type { TargetPlace, TerraformTargetSpec } from "../domain/releases";
import type { DeliveryCard } from "./delivery";
import type { HarnessTool, TextTool } from "../harness-tool";

/**
 * A target's place (AFK-5506): set_target takes one with the rest of a
 * declaration, set_places sets several on one card and changes nothing else,
 * and list_deliveries shows each.
 */
vi.hoisted(() => {
  const fs = require("node:fs");
  const p = require("node:path");
  process.env.AFK_HOME = fs.mkdtempSync(p.join(require("node:os").tmpdir(), "afk-set-places-"));
});

const db = { ...(await import("../store/bound/deliveries")), ...(await import("../store/bound/products")) };
const { deliveryTools } = await import("./delivery");
const { targetSpecSchema } = await import("../delivery/targets");

const tf = (workspace: string): TerraformTargetSpec => ({ kind: "terraform", api: "stub://tfc", organization: "acme", workspace, repo: "infra", directory: "aws", credential: "/nowhere", config: null, health: null });
const LIVE: TargetPlace = { installation: "Acme's live", rung: "production", group: "acme" };
const STAGING: TargetPlace = { installation: "Acme's staging", rung: "staging", group: "acme" };

async function aProduct() {
  const p = await db.createProduct(`set places ${Math.random().toString(36).slice(2)}`);
  await db.createProductRepo(p.id, "infra");
  for (const name of ["stg", "prd", "rehearsal"]) await db.putDeliveryTarget(p.id, name, tf(name));
  return (await db.getProduct(p.id))!;
}

function tool(productId: string, name: string, approve?: (card: DeliveryCard) => Promise<{ approved: boolean; stored?: string }>): TextTool {
  const tools: HarnessTool[] = deliveryTools({ productId, sessionId: "sess-ops", approve });
  return tools.find((t) => t.name === name) as TextTool;
}

describe("set_places", () => {
  it("puts every place on one card, and writes them all on its Accept, leaving the rest of each declaration", async () => {
    const product = await aProduct();
    await db.putDeliveryTarget(product.id, "rehearsal", { ...tf("rehearsal"), place: { installation: "A rehearsal", rung: null, group: "acme" } });
    const cards: DeliveryCard[] = [];
    const out = JSON.parse(
      await tool(product.id, "set_places", async (c) => (cards.push(c), { approved: true })).run({
        places: [
          { target: "stg", place: STAGING },
          { target: "prd", place: LIVE },
          { target: "rehearsal", place: null },
        ],
      } as never),
    );
    expect(cards).toEqual([
      {
        kind: "places",
        product: product.name,
        places: [
          { name: "stg", current: null, proposed: "Acme's staging, staging, in group acme", place: STAGING },
          { name: "prd", current: null, proposed: "Acme's live, production, in group acme", place: LIVE },
          { name: "rehearsal", current: "A rehearsal, outside the ladder, in group acme", proposed: null, place: null },
        ],
      },
    ]);
    expect(out).toMatchObject({ approved: true, places: [{ target: "stg" }, { target: "prd", place: "Acme's live, production, in group acme" }, { target: "rehearsal", place: null }] });
    expect((await db.getDeliveryTarget(product.id, "prd"))!.spec).toEqual({ ...tf("prd"), place: LIVE });
    expect((await db.getDeliveryTarget(product.id, "rehearsal"))!.spec).toEqual(tf("rehearsal"));
  });

  it("writes none of them where a target moved while the card waited", async () => {
    const product = await aProduct();
    const run = tool(product.id, "set_places", async () => {
      await db.putDeliveryTarget(product.id, "prd", { ...tf("prd"), health: "https://acme.example/health" });
      return { approved: true };
    });
    await expect(run.run({ places: [{ target: "stg", place: STAGING }, { target: "prd", place: LIVE }] } as never)).rejects.toThrow(/changed while the card was open, .*nothing was written/);
    expect((await db.getDeliveryTarget(product.id, "stg"))!.spec.place).toBeUndefined();
  });

  it("writes nothing on a No or a stored card", async () => {
    const product = await aProduct();
    expect(JSON.parse(await tool(product.id, "set_places", async () => ({ approved: false })).run({ places: [{ target: "prd", place: LIVE }] } as never))).toMatchObject({ approved: false });
    expect(await tool(product.id, "set_places", async () => ({ approved: false, stored: "stored" })).run({ places: [{ target: "prd", place: LIVE }] } as never)).toBe("stored");
    expect((await db.getDeliveryTarget(product.id, "prd"))!.spec.place).toBeUndefined();
  });

  it("refuses a target named twice or one that isn't declared, before any card, and has no card without a surface", async () => {
    const product = await aProduct();
    const approve = vi.fn(async () => ({ approved: true }));
    await expect(tool(product.id, "set_places", approve).run({ places: [{ target: "prd", place: LIVE }, { target: "prd", place: null }] } as never)).rejects.toThrow(/prd is named twice/);
    await expect(tool(product.id, "set_places", approve).run({ places: [{ target: "nope", place: LIVE }] } as never)).rejects.toThrow(/has no delivery target nope/);
    expect(approve).not.toHaveBeenCalled();
    await expect(tool(product.id, "set_places").run({ places: [{ target: "prd", place: LIVE }] } as never)).rejects.toThrow(/no card to raise/);
  });
});

describe("a place in a declaration", () => {
  it("survives set_target's schema, is refused where it isn't plain words or a rung, and shows on list_deliveries", async () => {
    expect(targetSpecSchema.parse({ ...tf("prd"), place: LIVE })).toMatchObject({ place: LIVE });
    expect(targetSpecSchema.safeParse({ ...tf("prd"), place: { ...LIVE, rung: "dev" } }).success).toBe(false);
    expect(targetSpecSchema.safeParse({ ...tf("prd"), place: { ...LIVE, installation: "two\nlines" } }).success).toBe(false);
    expect(targetSpecSchema.safeParse({ ...tf("prd"), place: { ...LIVE, group: "" } }).success).toBe(false);

    const product = await aProduct();
    const cards: DeliveryCard[] = [];
    await tool(product.id, "set_target", async (c) => (cards.push(c), { approved: true })).run({ name: "prd", spec: targetSpecSchema.parse({ ...tf("prd"), place: LIVE }) } as never);
    expect(cards[0]).toMatchObject({ kind: "target", action: "change", proposed: expect.arrayContaining(["Acme's live, production, in group acme"]) });
    const listed = JSON.parse(await tool(product.id, "list_deliveries").run({} as never));
    expect(listed.targets.find((t: { name: string }) => t.name === "prd")).toMatchObject({ declared: expect.arrayContaining(["Acme's live, production, in group acme"]), spec: { place: LIVE } });
  });
});
