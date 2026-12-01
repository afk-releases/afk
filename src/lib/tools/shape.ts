import { z } from "zod";
import { getProduct } from "../store/bound/products";
import { COMMIT_REF, compareShapes, readShape, type ShapeItem } from "../shape";
import { defTool, type HarnessTool } from "../harness-tool";

const commits = z
  .record(z.string().min(1).max(64), z.string().regex(COMMIT_REF).max(200))
  .optional()
  .describe("A commit or ref per repo, by repo name: { \"app\": \"3f2a91c\" }. A repo not named is read at main");

/** An item as the tool shows it: `from` says whether the commit applies. */
const shown = (i: ShapeItem) => ({ key: i.key, kind: i.kind, name: i.name, repo: i.repo, paths: i.paths, ...(i.detail ? { detail: i.detail } : {}), from: i.from });

/**
 * `read_shape` (AFK-2425): the shape reading, served to every job on its own
 * product, so the architect checks its views against it and a Do or Verify
 * sees what a change adds.
 */
export function shapeTools(opts: { productId: string }): HarnessTool[] {
  return [
    defTool(
      "read_shape",
      "What this product declares it runs, which an architecture view has to account for. It writes nothing. From each repo at a commit (main unless `at` names another): images (Dockerfile, Containerfile), charts (Chart.yaml, covering the whole directory), workloads in plain manifests (Deployment, StatefulSet, DaemonSet, CronJob, Job) and Compose services. From afk's store as it stands now, whatever the commit: runs as the run tools see them (including a local environment a repo declares), delivery targets and chains, egress entries, and credentials by variable name, never a value. Each item has a stable key and source paths. With `against`, it reads those commits too and returns what `at` adds, removes and changes beside them, item by item: a branch's commit in `at` and main in `against` shows what the branch would change. A repo `against` doesn't name is read at the `at` commit on both sides, so it shows no change. `unread` names files that look like workload manifests but don't parse.",
      { at: commits, against: commits },
      async ({ at, against }) => {
        const product = await getProduct(opts.productId);
        if (!product) throw new Error(`no product ${opts.productId}`);
        const unknown = Object.keys({ ...at, ...against }).filter((r) => !product.repos.some((p) => p.name === r));
        if (unknown.length) throw new Error(`${product.name} has no repo ${unknown.join(", ")}: the repos there are ${product.repos.map((r) => r.name).join(", ") || "none"}`);
        const after = await readShape(product, { at });
        if (!against) return JSON.stringify({ repos: after.repos, items: after.items.map(shown) });
        const before = await readShape(product, { at: { ...at, ...against } });
        const change = compareShapes(before, after);
        return JSON.stringify({
          repos: after.repos,
          against: before.repos,
          added: change.added.map(shown),
          removed: change.removed.map(shown),
          changed: change.changed.map((c) => ({ before: shown(c.before), after: shown(c.after) })),
        });
      },
    ),
  ];
}
