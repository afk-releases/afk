import type { Product, ProductRepo } from "../domain/products";
import { anotherClientNames } from "../fence";
import {
  appLandOf,
  cloneAsApp,
  fetchRecordAsApp,
  githubRepoOf,
  installations,
  landReachOf,
  movePointerAsApp,
  NO_APP,
  publishAsApp,
  publishedHead,
  pushMain,
  reachOf,
  readAppReady,
  recordBranchHead,
  recordHost,
  recordToken,
  type AppLand,
  type Fetch,
  type Installation,
  type LandReach,
  type PushMainResult,
  type RecordHost,
} from "../git-of-record";
import { getClient } from "../store/bound/clients";
import { listClientConnections, listLandUses } from "../store/bound/connections";
import { getProduct, listProducts } from "../store/bound/products";
import type { LandUseRow } from "../store/connections";
import { appInstallsMoved } from "./app-move";
import { placeRepos } from "./place";

/**
 * A repo's route through afk's GitHub App (AFK-9812): each installation is
 * a connection one client holds, and a repo lands as the App only where a
 * `land` use of that connection names it. Every route as the App reads
 * its reach here, beside `anotherClientNames`. The lander, `push_main` and
 * release branches go through the land use (`landReach`). Import, Reading
 * CI and publish targets go through any installation the client holds,
 * since they come before a land use can name the repo, only read, or name
 * no product repo (AFK-9778's answer to AFK-9812); so do a repo that holds
 * its push (the Overview's Push, `catch_up_main` and their record reads), a
 * deploy pointer and the delivery gate's read (`claimReach`), which reached
 * a repo by the installation's reach alone before (AFK-9778's answer to
 * Verify F1).
 */

/** One land use of an installation of afk's App, as a route reads it. */
export interface AppRoute extends AppLand {
  useId: string;
  connectionId: string;
  clientId: string;
  clientName: string;
  /** The product it serves, or null for every product of the client. */
  productId: string | null;
}

/** The App routes among a product's land uses: the `github-app` connections' `land` uses, each held to its own owner. */
export function appRoutesOf(uses: LandUseRow[], clientName: string): AppRoute[] {
  return uses.flatMap((u) => {
    const c = u.connection;
    if (c.tool !== "github-app" || u.purpose !== "land" || c.installationId === null) return [];
    const owner = c.reach.toLowerCase();
    const repos = placeRepos(u.scope)
      .map((r) => r.split("/"))
      .filter(([o, n]) => !!n && o.toLowerCase() === owner)
      .map(([, n]) => n.toLowerCase());
    return [{ useId: u.useId, connectionId: c.id, clientId: c.clientId, clientName, productId: u.productId, installationId: c.installationId, owner: c.reach, repos }];
  });
}

/**
 * A product's App routes: its own land uses and those serving every product
 * of its client. Read once the installations have moved, so a repo that
 * landed as the App before the deploy lands as the App after, and throws
 * while the move can't run (GitHub didn't answer): never "no route", which
 * would send a repo's landing down its own remote. A product with no repo
 * on GitHub has none, and waits on nothing.
 */
export async function readAppRoutes(product: Pick<Product, "id" | "clientId" | "repos">): Promise<AppRoute[]> {
  if (!product.repos.some((r) => githubRepoOf(r.remoteUrl))) return [];
  await appInstallsMoved();
  const uses = (await listLandUses(product.clientId, product.id)).filter((u) => u.connection.tool === "github-app");
  if (uses.length === 0) return [];
  const client = await getClient(product.clientId);
  return appRoutesOf(uses, client?.name ?? product.clientId);
}

/** The installations a client holds of afk's App (AFK-9812): what import, Reading CI and publish targets reach through. */
export async function clientInstallations(clientId: string): Promise<{ connectionId: string; installationId: number; owner: string }[]> {
  await appInstallsMoved();
  return (await listClientConnections(clientId)).flatMap((c) =>
    c.tool === "github-app" && c.installationId !== null ? [{ connectionId: c.id, installationId: c.installationId, owner: c.reach }] : [],
  );
}

/** The client's name, as a route's words say it. */
async function clientNameOf(product: Pick<Product, "clientId">): Promise<string> {
  return (await getClient(product.clientId))?.name ?? "its client";
}

/**
 * The reach of a repo's land use, or the refusal: the App must exist,
 * another client's product must not name the repo or (on a shared owner it
 * didn't come to first) its owner, a land use of the client's installation
 * must name the repo, and the installation must reach it, as GitHub last
 * said or, failing that, says now.
 */
export async function landReach(repo: Pick<ProductRepo, "name" | "remoteUrl" | "productId">, doFetch?: Fetch): Promise<LandReach> {
  const product = await getProduct(repo.productId);
  if (!product) throw new Error(`no product ${repo.productId} holds ${repo.name}`);
  const gr = githubRepoOf(repo.remoteUrl);
  if (!gr) throw new Error(`${repo.name}'s remote (${repo.remoteUrl ?? "none"}) isn't on GitHub, so afk's App doesn't reach it`);
  const clientName = await clientNameOf(product);
  if (anotherClientNames(product, repo.remoteUrl, await listProducts())) {
    throw new Error(`afk won't reach ${repo.name} through ${clientName}'s connections: another client's product names ${gr.owner}/${gr.repo} or its owner, and afk reaches one client's repos only for that client`);
  }
  const app = await readAppReady();
  if (!app) throw new Error(NO_APP);
  const routes = await readAppRoutes(product);
  if (!appLandOf(repo.remoteUrl, routes)) throw new Error(`no connection of ${clientName}'s lands ${repo.remoteUrl}`);
  const reach =
    landReachOf(repo.remoteUrl, routes, await installations({ app, doFetch })) ?? landReachOf(repo.remoteUrl, routes, await installations({ app, doFetch, fresh: true }));
  if (!reach) {
    throw new Error(`${clientName}'s installation of afk's App on ${gr.owner} doesn't reach ${gr.repo}: give it access to ${gr.repo} on GitHub`);
  }
  return reach;
}

/**
 * The reach of a repo through any installation its client holds, or the
 * refusal: the route of a repo that holds its push (the Overview's Push,
 * `catch_up_main` and the record reads behind them), a deploy pointer and
 * the delivery gate's read (AFK-9778's answer to Verify F1 on AFK-9812).
 * On main before AFK-9812 these reached a repo by the installation's reach
 * alone, never the opt-in list, so they need no land use now; the fence
 * holds as on every route.
 */
export async function claimReach(repo: Pick<ProductRepo, "name" | "remoteUrl" | "productId">, doFetch?: Fetch): Promise<LandReach> {
  const product = await getProduct(repo.productId);
  if (!product) throw new Error(`no product ${repo.productId} holds ${repo.name}`);
  const gr = githubRepoOf(repo.remoteUrl);
  if (!gr) throw new Error(`${repo.name}'s remote (${repo.remoteUrl ?? "none"}) isn't on GitHub, so afk's App doesn't reach it`);
  const clientName = await clientNameOf(product);
  if (anotherClientNames(product, repo.remoteUrl, await listProducts())) {
    throw new Error(`afk won't reach ${repo.name} through ${clientName}'s connections: another client's product names ${gr.owner}/${gr.repo} or its owner, and afk reaches one client's repos only for that client`);
  }
  const app = await readAppReady();
  if (!app) throw new Error(NO_APP);
  const ids = new Set((await clientInstallations(product.clientId)).map((h) => h.installationId));
  const held = (installs: Installation[]) => installs.filter((i) => ids.has(i.id));
  const reach = reachOf(repo.remoteUrl, held(await installations({ app, doFetch }))) ?? reachOf(repo.remoteUrl, held(await installations({ app, doFetch, fresh: true })));
  if (!reach) throw new Error(`no connection of ${clientName}'s reaches ${repo.remoteUrl}`);
  return reach;
}

/** How a call reaches the repo: through its land use (a landing, `push_main`), or any installation the client holds (`claimReach`). */
type Via = "land" | "claim";
const reachBy = (repo: Pick<ProductRepo, "name" | "remoteUrl" | "productId">, via: Via, doFetch?: Fetch) => (via === "land" ? landReach(repo, doFetch) : claimReach(repo, doFetch));

/** Push a repo's main to its git of record as the App: through its land use, or for a repo that holds its push, any installation its client holds. */
export async function pushMainThroughApp(repo: Pick<ProductRepo, "name" | "remoteUrl" | "localPath" | "productId">, opts: { to?: string | null; via?: Via } = {}): Promise<PushMainResult> {
  return pushMain(repo, await reachBy(repo, opts.via ?? "land"), fetch, { to: opts.to });
}

/** What `branch` names on a repo's git of record, read as the App. */
export async function recordHeadThroughApp(repo: Pick<ProductRepo, "name" | "remoteUrl" | "localPath" | "productId">, branch: string, via: Via = "land"): Promise<string | null> {
  return recordBranchHead(repo, await reachBy(repo, via), branch);
}

/** Fetch a repo's git of record's `branch` as the App. */
export async function fetchRecordThroughApp(repo: Pick<ProductRepo, "name" | "remoteUrl" | "productId">, gitDir: string, branch: string, into: string, via: Via = "land"): Promise<string | null> {
  return fetchRecordAsApp(await reachBy(repo, via), gitDir, branch, into);
}

/** Move a deploy pointer on a repo's git of record as the App, through any installation its client holds. */
export async function movePointerThroughApp(repo: Pick<ProductRepo, "name" | "remoteUrl" | "localPath" | "productId">, branch: string, sha: string, before: string | null): Promise<void> {
  return movePointerAsApp(repo, await claimReach(repo), branch, sha, before);
}

/** The record as the App reaches it through a repo's land use, for the release loop. */
export async function recordHostThroughApp(repo: Pick<ProductRepo, "name" | "remoteUrl" | "localPath" | "productId">, gitDir: string): Promise<RecordHost> {
  return recordHost(repo, await landReach(repo), gitDir);
}

/** The App's token for a repo's git of record, through any installation its client holds: the delivery gate's read (`delivery/reviewed-main.ts`). */
export async function landToken(repo: Pick<ProductRepo, "name" | "remoteUrl" | "productId">, doFetch: Fetch = fetch, fresh = false): Promise<{ owner: string; repo: string; token: string }> {
  return recordToken(await claimReach(repo, doFetch), doFetch, fresh);
}

/**
 * Clone a repo a product imports as the App, through an installation its
 * client holds, never one another client's product fences: false where none
 * reaches it, for the caller's plain clone to try.
 */
export async function cloneThroughClient(product: Product, remoteUrl: string, into: string): Promise<boolean> {
  if (!githubRepoOf(remoteUrl)) return false;
  if (anotherClientNames(product, remoteUrl, await listProducts())) return false;
  const held = await clientInstallations(product.clientId);
  if (held.length === 0) return false;
  return cloneAsApp(remoteUrl, into, { installationIds: held.map((h) => h.installationId) });
}

/** A publish target's head, read as the App through an installation the product's client holds. */
export async function publishedHeadFor(product: Product, to: string, branch: string, gitDir: string): Promise<string | null> {
  return publishedHead(to, branch, gitDir, await publishInstallations(product, to));
}

/** Publish to a publish target as the App, through an installation the product's client holds. */
export async function publishFor(product: Product, to: string, branch: string, sha: string, gitDir: string): Promise<void> {
  return publishAsApp(to, branch, sha, gitDir, await publishInstallations(product, to));
}

/** The installations a publish to `to` may go through: the client's, and none where another client's product names the place. */
async function publishInstallations(product: Product, to: string): Promise<number[]> {
  if (anotherClientNames(product, `https://github.com/${to}`, await listProducts())) {
    throw new Error(`afk won't publish to ${to} for ${await clientNameOf(product)}: another client's product names it or its owner`);
  }
  return (await clientInstallations(product.clientId)).map((h) => h.installationId);
}
