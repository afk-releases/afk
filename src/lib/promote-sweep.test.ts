import { describe, expect, it, vi } from "vitest";
import type { Delivery } from "./domain/declared-tools";
import type { Product } from "./domain/products";
import type { TerraformJobTargetSpec } from "./domain/releases";
import type { PromoteWorld } from "./delivery/promote";

/**
 * A promote sweep tick's reads of deliveries (AFK-13771), on a real store.
 * The calls that pick what is due read the same lists again and again, as
 * the proposals due and the promotions due each read the product's
 * evaluated deliveries, and the tick read 8.4 MB on the hub to answer them:
 * they share one read of each list a product a tick. A check made just
 * before an act, such as a hold, reads the store afresh, so it sees a write
 * another server made since. Each call here reads through the store as the
 * real one does, so the count is of the statements the store sends.
 */
vi.hoisted(() => {
  const fs = require("node:fs");
  const p = require("node:path");
  process.env.AFK_HOME = fs.mkdtempSync(p.join(require("node:os").tmpdir(), "afk-promote-sweep-"));
});

const db = { ...(await import("./store/bound/deliveries")), ...(await import("./store/bound/products")) };
const { connection } = await import("./store/bound/connection");
const { countStatements } = await import("./store/connection");

/** What each call read in a tick, in order: its name and how many deliveries, or null for a write. */
const seen: [string, number | null][] = [];
/** The world calls this test's tick makes on its product, in order; an earlier test's product sees none. */
let calls: ((world: PromoteWorld, product: Product) => Promise<unknown>)[] = [];
let current = "";

const readEvaluated = (name: string) => async (product: Product) => {
  const read = await db.evaluatedDeliveries(product.id);
  seen.push([name, read.length]);
  return read;
};
/** The newest delivery on the target in any of three states, as a candidate's read takes it. */
const readNewest = (name: string) => async (product: Product) => {
  const read = await db.listDeliveries(product.id, { target: "hub", state: ["running", "delivered", "evaluated"], limit: 1 });
  seen.push([name, read.length]);
  return read;
};

vi.mock("./delivery/promote", async (original) => ({
  ...(await original<typeof import("./delivery/promote")>()),
  // Each of the world's calls this test makes reads as its real counterpart does: the picks the product's lists, a hold the evaluated ones.
  platformPromoteWorld: async () => ({
    proposalsDue: readEvaluated("proposalsDue"),
    promotionsDue: readNewest("promotionsDue"),
    restageDue: readNewest("restageDue"),
    ownEvaluations: async (productId: string) => readEvaluated("ownEvaluations")({ id: productId } as Product),
    held: async (product: Product) => ((await readEvaluated("held")(product)).length ? "held" : null),
  }),
  promoteProduct: async (product: Product, world: PromoteWorld) => {
    if (product.id === current) for (const call of calls) await call(world, product);
    return [];
  },
}));
vi.mock("./delivery/accepted-items", async (original) => ({
  ...(await original<typeof import("./delivery/accepted-items")>()),
  platformItemWorld: async () => ({}),
  spendAcceptedItems: async () => [],
}));
vi.mock("./delivery/soak-build-alone", async (original) => ({
  ...(await original<typeof import("./delivery/soak-build-alone")>()),
  platformBuildAloneWorld: async () => ({}),
  tellBuildAlone: async () => {},
}));

const { sweepPromotions } = await import("./promote-sweep");

const SHA = "a".repeat(40);
const spec: TerraformJobTargetSpec = { kind: "terraform-job", repo: "deploy", directory: "terraform", context: "colima", namespace: "afk-terraform", credential: null, health: null };

/** A product of its own with one target and one evaluated delivery on it. */
async function world() {
  const product = await db.createProduct(`sweep ${Math.random().toString(36).slice(2)}`);
  current = product.id;
  await db.putDeliveryTarget(product.id, "hub", spec);
  const first = await db.recordEvaluation({ productId: product.id, target: "hub", version: SHA, changes: [], changeText: "~ a change", pins: {}, sessionId: null, job: "afk_promotion" });
  seen.length = 0;
  return { product, first };
}

/** The lists of deliveries a tick read: not a write's read of the row it wrote. */
const listReads = (statements: string[]) => statements.filter((s) => /^SELECT \* FROM deliveries WHERE (?!id = )/.test(s));

const proposalsDue = (w: PromoteWorld, p: Product) => w.proposalsDue(p);
const promotionsDue = (w: PromoteWorld, p: Product) => w.promotionsDue(p);
const restageDue = (w: PromoteWorld, p: Product) => w.restageDue(p);
const ownEvaluations = (w: PromoteWorld, p: Product) => w.ownEvaluations(p.id);
const held = (w: PromoteWorld, p: Product) => w.held(p, "hub", SHA, null);

describe("a promote sweep tick's reads of deliveries (AFK-13771)", () => {
  it("reads a list once however many of the calls that pick what is due ask for it", async () => {
    await world();
    calls = [proposalsDue, promotionsDue, restageDue, ownEvaluations];
    const { statements } = await countStatements(() => sweepPromotions());
    expect(listReads(statements)).toHaveLength(2);
    expect(seen).toEqual([["proposalsDue", 1], ["promotionsDue", 1], ["restageDue", 1], ["ownEvaluations", 1]]);
  });

  it("reads a hold afresh, and so sees a delivery another server wrote after the picks read their list", async () => {
    const { first } = await world();
    calls = [
      promotionsDue,
      async () => {
        // Another server's write, which this process hasn't heard of: no generation moves.
        await (await connection.db.driver).query("UPDATE deliveries SET state = 'running' WHERE id = $1", [first.id]);
        seen.push(["another server starts it", null]);
      },
      restageDue,
      held,
    ];
    const { statements } = await countStatements(() => sweepPromotions());
    expect(listReads(statements)).toHaveLength(2);
    // The pick reads the evaluation it read before; the hold finds it running, so evaluated no longer.
    expect(seen).toEqual([["promotionsDue", 1], ["another server starts it", null], ["restageDue", 1], ["held", 0]]);
  });

  it("hands each call a delivery of its own, so one call's change never reaches another's", async () => {
    await world();
    let mine: Delivery | undefined;
    calls = [
      async (w, p) => {
        [mine] = await w.ownEvaluations(p.id);
        mine!.evidence.push({ key: "mine", label: "a call's own line", met: true, overridable: false });
      },
      async (w, p) => expect((await w.ownEvaluations(p.id))[0]!.evidence).toEqual([]),
    ];
    await sweepPromotions();
    expect(mine!.evidence).toHaveLength(1);
  });

  it("reads a list again once the tick has written a delivery, and again in the next tick", async () => {
    const { product, first } = await world();
    calls = [
      proposalsDue,
      async () => {
        await db.putDeliveryTarget(product.id, "fence", spec);
        await db.recordEvaluation({ productId: product.id, target: "fence", version: "b".repeat(40), changes: [], changeText: "~ another", pins: {}, sessionId: null, job: "afk_promotion" });
        seen.push(["evaluates", null]);
      },
      ownEvaluations,
      proposalsDue,
    ];
    const tick = await countStatements(() => sweepPromotions());
    expect(listReads(tick.statements)).toHaveLength(2);
    expect(seen).toEqual([["proposalsDue", 1], ["evaluates", null], ["ownEvaluations", 2], ["proposalsDue", 2]]);
    seen.length = 0;
    await db.updateDelivery(first.id, { state: "superseded" });
    calls = [proposalsDue];
    await sweepPromotions();
    expect(seen).toEqual([["proposalsDue", 1]]);
  });

  it("reads inside a transaction from the database, and keeps nothing outside the keep", async () => {
    const { product } = await world();
    const { inDeliveryKeep } = await import("./store/delivery-keep");
    const kept = await countStatements(() =>
      inDeliveryKeep(new Map(), async () => {
        await db.evaluatedDeliveries(product.id);
        await connection.db.transaction(async () => await db.evaluatedDeliveries(product.id))();
        await db.evaluatedDeliveries(product.id);
      }),
    );
    expect(listReads(kept.statements)).toHaveLength(2);
    const after = await countStatements(() => db.evaluatedDeliveries(product.id));
    expect(listReads(after.statements)).toHaveLength(1);
  });

  it("keeps its rows on globalThis, so a second bundle's copy of the store reads the sweep's keep (rule 2.15)", async () => {
    const { product } = await world();
    const { inDeliveryKeep } = await import("./store/delivery-keep");
    vi.resetModules();
    const second = await import("./store/delivery-keep");
    const keep = new Map();
    await inDeliveryKeep(keep, () => db.evaluatedDeliveries(product.id));
    const again = await countStatements(() => second.inDeliveryKeep(keep, () => db.evaluatedDeliveries(product.id)));
    expect(listReads(again.statements)).toHaveLength(0);
  });
});
