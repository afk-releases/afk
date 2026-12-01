import type { Product } from "./domain/products";
import { githubRepoOf } from "./git-of-record";
import { remoteOf } from "./git-hosts";
import { listProducts } from "./store/bound/products";

/**
 * The client fence on a repo afk reaches with a credential of its own
 * (AFK-7629): whether another client's product names it. Below every route
 * that reads or writes a git of record (`push-route.ts`) and every use of a
 * client's connection (`connections/place.ts`, AFK-9810), so both ask it.
 */

/**
 * Whether another client's product names the place this remote points at,
 * which afk's App or a client's git connection must never read or write for
 * this one (AFK-7571, AFK-7629). The App's owners are install-wide, and one
 * host can hold several clients' repos, so without this an Admin of one
 * client could add another client's repo by URL, then clone it or push to
 * it as afk (AFK-9808's term 7).
 *
 * The same repo, in use or archived, always counts. On GitHub its owner
 * counts too, since the App reaches a whole owner, except where this client
 * named that owner first: one of its repos there holds a checkout and was
 * added before any other client's. One GitHub account can hold several
 * clients' repos, and the client that came first keeps the App's route to
 * its own. A row only typed, or left by a failed add, holds no checkout, and
 * a repo cloned once another client named the owner came too late, so
 * neither opens the owner to a client that never had it. Archived repos
 * count, since the App's installation on their owner stays.
 */
export function anotherClientNames(product: Product, remoteUrl: string | null, products: Product[]): boolean {
  return fencedBy(product, remoteUrl, products) !== null;
}

/** What {@link anotherClientNames} fences on: another client's `repo`, or on GitHub its `owner`, else null (AFK-9810 words which). */
export function fencedBy(product: Product, remoteUrl: string | null, products: Product[]): "repo" | "owner" | null {
  const gr = githubRepoOf(remoteUrl);
  const remote = remoteOf(remoteUrl);
  const sameRepo = (url: string | null) => {
    if (gr) {
      const other = githubRepoOf(url);
      return !!other && other.owner.toLowerCase() === gr.owner.toLowerCase() && other.repo.toLowerCase() === gr.repo.toLowerCase();
    }
    const r = remoteOf(url);
    return !!remote && !!r && r.host === remote.host && r.path.toLowerCase() === remote.path.toLowerCase();
  };
  const sameOwner = (url: string | null) => !!gr && githubRepoOf(url)?.owner.toLowerCase() === gr.owner.toLowerCase();
  const reposOf = (ps: Product[]) => ps.flatMap((p) => [...p.repos, ...(p.archivedRepos ?? [])]);
  const theirs = reposOf(products.filter((p) => p.clientId !== product.clientId));
  if (theirs.some((r) => sameRepo(r.remoteUrl))) return "repo";
  if (!theirs.some((r) => sameOwner(r.remoteUrl))) return null;
  const first = Math.min(...theirs.filter((r) => sameOwner(r.remoteUrl)).map((r) => Date.parse(r.createdAt)));
  const ours = reposOf([product, ...products.filter((p) => p.clientId === product.clientId)]);
  return ours.some((r) => sameOwner(r.remoteUrl) && r.cloned && Date.parse(r.createdAt) < first) ? null : "owner";
}

/**
 * Refuse moving a repo row onto a remote that {@link anotherClientNames}
 * fences for this client, read as the rows stand before the move (AFK-7629).
 * The fence's owner exemption reads when a row was added, and a row keeps
 * that date when its remote changes, so a row comes to name a shared owner
 * only when it is added, or where the fence already lets this client in.
 * set_repo's remote_url and add_repo's take-up of an uncloned row ask this
 * before anything is written.
 */
export async function refuseFencedRemote(product: Product, name: string, url: string | null, products?: Product[]): Promise<void> {
  if (!url || !anotherClientNames(product, url, products ?? (await listProducts()))) return;
  const gr = githubRepoOf(url);
  const place = gr ? `the GitHub owner ${gr.owner}` : "that repo";
  throw new Error(`afk won't point ${name} at ${url}: another client's product names ${place}, and afk reaches one client's repos only for that client.`);
}

