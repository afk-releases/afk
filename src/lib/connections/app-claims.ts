import { randomUUID } from "node:crypto";
import type { Product } from "../domain/products";
import { anotherClientNames } from "../fence";
import { forgetInstallations, githubRepoOf, installations, installationsElsewhere, readAppReady, type Installation } from "../git-of-record";
import { getClient } from "../store/bound/clients";
import { getConnection, listAllConnections, listClientConnections, listLandUses, listUses, putUse, deleteUse } from "../store/bound/connections";
import { getProduct, listProducts, listProductsForClient } from "../store/bound/products";
import type { ClientConnectionRow, UseRow } from "../store/connections";
import { appInstallsMoved } from "./app-move";
import { appRoutesOf } from "./app-routes";
import { connectAppInstallation } from "./connect";
import { placeRepos } from "./place";
import { ConnectionRefused } from "./types";

/**
 * What a person does with installations of afk's GitHub App (AFK-9812):
 * an Admin at All clients gives an unclaimed one to a client, and a
 * client's Admin presses *Land through it*, which writes a product repo's
 * `land` use. The rulesets script's opt-in writes the same use.
 */

/** An installation's repos a client's products name and could land through it, which no land use names yet: what *Land through it* lists. */
export interface Landable {
  productId: string;
  productName: string;
  productSlug: string;
  repo: string;
  /** `owner/repo` on GitHub. */
  github: string;
}

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** The client's App connection, or the refusal that never names whose it is. */
async function appConnectionOf(clientId: string, connectionId: string): Promise<ClientConnectionRow> {
  const row = await getConnection(connectionId);
  if (!row || row.clientId !== clientId || row.tool !== "github-app" || row.installationId === null) throw new ConnectionRefused("No such installation of afk's GitHub App on this client.");
  return row;
}

/**
 * The repos of a client's products under an installation's owner that the
 * installation reaches, outside the fence, and that no land use of the
 * product names yet (on any connection), as GitHub last said.
 */
export function landablesOf(row: Pick<ClientConnectionRow, "id" | "reach" | "installationId">, products: Product[], allProducts: Product[], installs: Installation[], landed: Set<string>): Landable[] {
  const inst = installs.find((i) => i.id === row.installationId);
  if (!inst) return [];
  const out: Landable[] = [];
  for (const product of products) {
    if (product.managed === false || product.status === "archived") continue;
    for (const repo of product.repos) {
      const gr = githubRepoOf(repo.remoteUrl);
      if (!gr || !same(gr.owner, row.reach) || !inst.repos.some((r) => same(r, gr.repo))) continue;
      const github = `${gr.owner}/${gr.repo}`;
      if (landed.has(`${product.id}\n${github.toLowerCase()}`) || anotherClientNames(product, repo.remoteUrl, allProducts)) continue;
      out.push({ productId: product.id, productName: product.name, productSlug: product.slug, repo: repo.name, github });
    }
  }
  return out;
}

/**
 * Each App connection of a client, with what *Land through it* lists under
 * it, from the reading of GitHub the server holds: a look never waits on
 * GitHub, and reads none where no reading is held yet.
 */
export async function landablesByConnection(clientId: string, installs: Installation[]): Promise<Map<string, Landable[]>> {
  const all = await listClientConnections(clientId);
  const rows = all.filter((c) => c.tool === "github-app");
  const out = new Map<string, Landable[]>();
  if (rows.length === 0) return out;
  const [products, allProducts, uses] = await Promise.all([listProductsForClient(clientId), listProducts(), listUses(clientId)]);
  const landed = landedKeys(uses, all, products);
  for (const row of rows) out.set(row.id, landablesOf(row, products, allProducts, installs, landed));
  return out;
}

/** Every `productId\nowner/repo` a land use names, on GitHub, through any connection; a use for every product names it for each of them. */
function landedKeys(uses: UseRow[], conns: ClientConnectionRow[], products: Pick<Product, "id">[]): Set<string> {
  const reachOf = new Map(conns.map((c) => [c.id, c]));
  const keys = new Set<string>();
  for (const u of uses) {
    if (u.purpose !== "land") continue;
    const c = reachOf.get(u.connectionId);
    if (!c) continue;
    const names = placeRepos(u.scope).flatMap((s) => {
      const gr = githubRepoOf(/^https?:/.test(s) ? s : `https://github.com/${s}`);
      return gr ? [`${gr.owner}/${gr.repo}`.toLowerCase()] : [];
    });
    for (const productId of u.productId ? [u.productId] : products.map((p) => p.id)) for (const n of names) keys.add(`${productId}\n${n}`);
  }
  return keys;
}

/**
 * *Land through it* on a client's App row (AFK-9812): a `land` use of the
 * connection for one of the client's managed products' repos. AFK-9808's
 * terms: the connection is this client's (term 1), the repo this client's
 * product's (term 2), and outside the fence (term 7); the installation must
 * reach it, and no land use of the product may already name it.
 */
export async function landThrough(clientId: string, connectionId: string, productId: string, repoName: string): Promise<UseRow> {
  const row = await appConnectionOf(clientId, connectionId);
  const product = await getProduct(productId);
  if (!product || product.clientId !== clientId) throw new ConnectionRefused("No such product on this client.");
  if (product.managed === false) throw new ConnectionRefused(`${product.name} is a product another team runs: afk never lands into it.`);
  const repo = product.repos.find((r) => r.name === repoName);
  if (!repo) throw new ConnectionRefused(`${product.name} has no repo ${repoName}.`);
  const gr = githubRepoOf(repo.remoteUrl);
  if (!gr || !same(gr.owner, row.reach)) throw new ConnectionRefused(`${repoName}'s remote isn't under ${row.reach}, which this installation reaches, so afk won't land it there.`);
  if (anotherClientNames(product, repo.remoteUrl, await listProducts())) {
    throw new ConnectionRefused(`Another client's product names ${gr.owner}/${gr.repo} or its owner, and afk writes one client's repos only for that client.`);
  }
  const app = await readAppReady();
  if (!app) throw new ConnectionRefused("afk has no GitHub App yet: an Admin at All clients creates it in Settings › Apps and integrations.");
  const reached = (installs: Installation[]) => installs.find((i) => i.id === row.installationId)?.repos.some((r) => same(r, gr.repo)) ?? false;
  if (!reached(await installations({ app })) && !reached(await installations({ app, fresh: true }))) {
    throw new ConnectionRefused(`The installation on ${row.reach} doesn't reach ${gr.repo}: give afk's GitHub App access to it on GitHub first.`);
  }
  const lands = await listLandUses(clientId, productId);
  const github = `${gr.owner}/${gr.repo}`;
  const landedAlready = lands.some((u) => u.purpose === "land" && placeRepos(u.scope).some((s) => same(s.replace(/^https:\/\/github\.com\//i, "").replace(/\.git$/, ""), github)));
  if (landedAlready) throw new ConnectionRefused(`${product.name} already lands ${github} through a connection: stop that use first.`);
  const put = await putUse({ id: randomUUID(), connectionId, productId, purpose: "land", scope: github, public: false });
  if (!put) throw new ConnectionRefused("That installation was disconnected meanwhile, so nothing was changed.");
  return put.row;
}

/**
 * *Give to a client…* on an unclaimed installation, under All clients ›
 * Apps and integrations (AFK-9812): an Admin at All clients' act alone
 * (AFK-9808's term 2). The installation must still stand on GitHub.
 */
export async function giveInstallation(installationId: number, clientId: string): Promise<ClientConnectionRow> {
  await appInstallsMoved();
  const app = await readAppReady();
  if (!app) throw new ConnectionRefused("afk has no GitHub App yet.");
  if (!(await getClient(clientId))) throw new ConnectionRefused("Choose a client.");
  const held = (await listAllConnections()).find((c) => c.tool === "github-app" && c.installationId === installationId);
  if (held) throw new ConnectionRefused("That installation is a client's already, so nothing was changed.");
  const reading = await installations({ app, fresh: true });
  const inst = reading.find((i) => i.id === installationId);
  const owner = inst?.owner;
  if (!owner) {
    // An installation on an owner no product names yet is listed without its repos (AFK-8605).
    const elsewhere = installationsElsewhere().find((e) => e.id === installationId);
    if (!elsewhere) throw new ConnectionRefused("GitHub no longer lists that installation of afk's GitHub App.");
    return given(await connectAppInstallation(clientId, { installationId, owner: elsewhere.owner }, app.slug));
  }
  return given(await connectAppInstallation(clientId, { installationId, owner }, app.slug));
}

/** The owner is one afk reads repos on from now, so the next look reads GitHub again rather than a reading that listed it elsewhere. */
function given(row: ClientConnectionRow): ClientConnectionRow {
  forgetInstallations();
  return row;
}

/**
 * The rulesets script's opt-in, after the move (AFK-9812): for each
 * `owner/repo`, a land use for the product that names it, on its client's
 * installation on the owner. Refuses a repo no product holds, or whose
 * client holds no installation there; one already landing is left as is.
 */
export async function optInThroughUses(githubNames: string[]): Promise<string[]> {
  await appInstallsMoved();
  const products = (await listProducts()).filter((p) => p.status === "active");
  const written: string[] = [];
  for (const name of githubNames) {
    const found = products.flatMap((p) => p.repos.map((r) => ({ product: p, repo: r }))).find(({ repo }) => {
      const gr = githubRepoOf(repo.remoteUrl);
      return !!gr && same(`${gr.owner}/${gr.repo}`, name);
    });
    if (!found) throw new ConnectionRefused(`No product holds ${name}.`);
    const { product, repo } = found;
    const lands = appRoutesOf(await listLandUses(product.clientId, product.id), "");
    const gr = githubRepoOf(repo.remoteUrl)!;
    if (lands.some((l) => same(l.owner, gr.owner) && l.repos.includes(gr.repo.toLowerCase()))) continue;
    const conn = (await listClientConnections(product.clientId)).find((c) => c.tool === "github-app" && same(c.reach, gr.owner));
    if (!conn) throw new ConnectionRefused(`${(await getClient(product.clientId))?.name ?? "Its client"} holds no installation of afk's GitHub App on ${gr.owner}, so ${name} can't land through it.`);
    await landThrough(product.clientId, conn.id, product.id, repo.name);
    written.push(`${gr.owner}/${gr.repo}`);
  }
  return written;
}

/**
 * What a remote move does to the land uses of afk's App that name the
 * repo (AFK-1045, AFK-9812): the old `owner/repo` moves to the new one where
 * the use's installation is on the new owner, or leaves the use otherwise.
 * Null where no App land use of the product names the current remote.
 */
export async function landUseMove(product: Pick<Product, "id" | "clientId">, current: string | null, proposed: string | null): Promise<{ from: string; to: string | null } | null> {
  const from = githubRepoOf(current);
  if (!from) return null;
  const lands = appRoutesOf(await listLandUses(product.clientId, product.id), "");
  const use = lands.find((l) => same(l.owner, from.owner) && l.repos.includes(from.repo.toLowerCase()));
  if (!use) return null;
  const to = githubRepoOf(proposed);
  const key = `${from.owner}/${from.repo}`.toLowerCase();
  const next = to && same(to.owner, use.owner) ? `${to.owner}/${to.repo}`.toLowerCase() : null;
  return next === key ? null : { from: key, to: next };
}

/** Carry the App's land uses with an accepted remote move, as {@link landUseMove} reads it. */
export async function carryLandUses(productId: string, current: string | null, proposed: string | null): Promise<{ from: string; to: string | null } | null> {
  const product = await getProduct(productId);
  if (!product) return null;
  const move = await landUseMove(product, current, proposed);
  if (!move) return null;
  for (const u of await listLandUses(product.clientId, product.id)) {
    if (u.connection.tool !== "github-app" || u.purpose !== "land") continue;
    const names = placeRepos(u.scope);
    if (!names.some((n) => same(n, move.from))) continue;
    const kept = names.filter((n) => !same(n, move.from));
    const next = move.to && !kept.some((n) => same(n, move.to!)) ? [...kept, move.to] : kept;
    if (next.length === 0) await deleteUse(u.useId);
    else await putUse({ id: u.useId, connectionId: u.connection.id, productId: u.productId, purpose: "land", scope: next.join(", "), public: false }, u.useId);
  }
  return move;
}
