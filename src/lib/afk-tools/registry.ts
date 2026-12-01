import { z } from "zod";
import { deleteImages, listBuiltImages } from "../store/bound/images";
import { ZOT_PULL_HOST, zotPushLogin } from "../agent-images/build";
import { applyPrune, digestsInUse, prunePlan, zotRegistry } from "../agent-images/prune";
import { arg, type AfkResult, type AfkRun, type AfkTool } from "./types";

/**
 * `prune-registry` (AFK-1001): AFK-792's prune of Zot, on demand, for this
 * product's builds only (`products/<slug>/**`): of each image it keeps the
 * newest few and any whose digest a workload in the cluster names, and
 * deletes the rest. It never touches `delivered/**`, which only a delivery
 * changes (AFK-953's guard). A dry run says what it would delete; `apply`
 * deletes, and asks the user. The same keep-rules run hourly on afk's own
 * builds; this is the evidence, and the lever, a product's sessions get.
 */
export const pruneRegistry: AfkTool<Record<string, never>> = {
  name: "prune-registry",
  summary: "This product's builds in afk's Zot (products/<slug>/**), pruned by AFK-792's keep-rules: the newest of each image and whatever a workload names stay. A dry run unless apply, which asks the user. Never delivered/**.",
  config: z.object({}).strict() as unknown as z.ZodType<Record<string, never>>,
  needs: "anywhere",
  credential: "own",
  args: () => ({ apply: arg("boolean", "Delete what the dry run lists", { ask: true }) }),
  describe: () => ["prunes this product's builds in afk's Zot, keeping the newest of each image and every digest a workload names; never delivered/**"],
  async run(r: AfkRun<Record<string, never>>): Promise<AfkResult> {
    const prefix = `products/${r.product.slug}/`;
    const images = (await listBuiltImages()).filter((i) => i.productId === r.product.id && i.repository.startsWith(prefix));
    // A cluster we cannot read might be running anything: this throws, and nothing is pruned.
    const plan = prunePlan(images, new Set(), await digestsInUse());
    const said = (i: (typeof images)[number]) => `${i.repository}@${(i.digest ?? "").slice(0, 19)} (${i.kind}${i.name ? ` ${i.name}` : ""}, ${i.sha.slice(0, 7)})`;
    const head = `${prefix}**: ${images.length} build(s) recorded, ${plan.keep.length} kept, ${plan.remove.length} to delete`;
    if (r.args.apply !== true) {
      return { code: 0, out: [`${head} (a dry run: nothing deleted)`, ...plan.remove.map((i) => `would delete ${said(i)}`)].join("\n") };
    }
    const result = await applyPrune(plan, zotRegistry(`http://${ZOT_PULL_HOST}`, await zotPushLogin()), (ids) => deleteImages(ids));
    return {
      code: result.failed ? 1 : 0,
      out: [head, `deleted ${result.deleted}, forgot ${result.forgotten}, kept ${result.kept}${result.failed ? `, ${result.failed} failed` : ""}`, ...plan.remove.map((i) => `pruned ${said(i)}`)].join("\n"),
    };
  },
};
