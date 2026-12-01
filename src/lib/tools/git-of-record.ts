import { z } from "zod";
import { getProduct } from "../store/bound/products";
import type { ProductRepo } from "../domain/products";
import { installations, readAppReady, recordRoute, type RecordRoute } from "../git-of-record";
import { pushMainThroughApp, readAppRoutes } from "../connections/app-routes";
import { landing } from "../git-hosts";
import { pushMainThroughConnection, readLandRoutes } from "../connections/land-routes";
import { anotherClientNames } from "../fence";
import { listProducts } from "../store/bound/products";
import type { Product } from "../domain/products";
import { defTool, type HarnessTool } from "../harness-tool";

/**
 * The git of record's tool (AFK-649, ADR 0057): how a session's landing
 * reaches GitHub as afk's App on a repo that still lands by hand. On a repo
 * on afk's lander (AFK-648, ADR 0059) the lander calls the same adapter
 * itself, so `push_main` refuses it and points at `land`. It acts only on
 * this session's own product's repos, and only where the repo lands direct
 * to main and pushes; every repo does (AFK-742), and there are no pull
 * requests. Its route is `recordRoute`'s, as the briefing's and the
 * lander's are: by the App where a land use of the client's installation
 * names the repo (AFK-9812), else through the
 * client's git connection whose land use names it (AFK-2635, AFK-9811),
 * with a credential the session never sees; neither where another client's
 * product names the repo (`anotherClientNames`, AFK-7629). A repo on its own
 * remote is refused with the reason, and lands as it did.
 */
export function gitOfRecordTools(opts: { productId: string; sessionId: string }): HarnessTool[] {
  async function repoOf(name: string): Promise<{ product: Product; repo: ProductRepo }> {
    const product = await getProduct(opts.productId);
    const repo = product?.repos.find((r) => r.name === name);
    if (!product || !repo) throw new Error(`no repo "${name}" on this product`);
    return { product, repo };
  }

  /** The repo's route, as the briefing and the lander read it, held to the fence. */
  async function routeOf(product: Product, repo: ProductRepo): Promise<RecordRoute> {
    const hosts = landing(await readLandRoutes(product));
    const apps = await readAppRoutes(product);
    const app = apps.length > 0 ? await readAppReady() : null;
    const installs = app ? await installations({ app }).catch(() => []) : [];
    const route = recordRoute(repo, installs, apps, hosts);
    if (route !== "own" && anotherClientNames(product, repo.remoteUrl, await listProducts())) return "own";
    return route;
  }

  return [
    defTool(
      "push_main",
      "Push one of this product's repos to the repo's git of record as afk, through afk's GitHub App or through the client's connection the briefing names for the repo: the last step of landing direct to main, in place of `git push origin main` (or of a push to its push branch, where the repo has one), wherever the briefing says push_main. It pushes the workspace checkout's branch (main) as it stands, so fast-forward the checkout first; where the repo has a push branch (update_repo's push_branch), it pushes to that branch on the record, creating it where it is missing, and never writes the record's main. Fast-forward only: when the record's branch has moved, it refuses, and you fetch, rebase and land again. Refused on a repo that lands through `land` or has auto-push off, and on one neither the App nor a connection of the client's lands. Returns what it pushed over what the record had.",
      { repo: z.string().min(1).max(64).describe("The repo's name, as the briefing lists it") },
      async ({ repo: name }) => {
        const { product, repo } = await repoOf(name);
        // A push branch (AFK-10294) is where every route pushes, so each refusal names it.
        const onto = repo.pushBranch ? ` (afk pushes it to ${repo.pushBranch} in place of main)` : "";
        if (repo.lander) throw new Error(`${name} lands through the lander: push your branch to afk's remote and call land${onto}`);
        if (!repo.autoPush) throw new Error(`${name} has auto-push off: the work stays in main for a human to push${onto}`);
        const route = await routeOf(product, repo);
        if (route === "host") return JSON.stringify(await pushMainThroughConnection(repo));
        if (route === "app-main") return JSON.stringify(await pushMainThroughApp(repo, { to: repo.pushBranch }));
        throw new Error(`${name} does not land through afk's App or a connection of the product's client: land it as the briefing line for it says, with the repo's own remote${onto}`);
      },
    ),
  ];
}
