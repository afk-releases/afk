import { createHash } from "node:crypto";
import type { Product } from "../domain/products";
import { fencedBy } from "../fence";
import { githubRepoOf, installations, OPT_IN_SETTING, parseOptIn, readAppReady, type Installation } from "../git-of-record";
import { log } from "../log";
import { outsideRequest } from "../request-note";
import { outsideCount } from "../store/connection";
import { outsideReads } from "../store/reads";
import { putMoved } from "../store/bound/connections";
import { claimGitHubInstallation } from "../store/bound/github-bindings";
import { listProducts } from "../store/bound/products";
import { deleteSetting, getSetting, setSetting } from "../store/bound/settings";
import type { MovedConnection } from "../store/connections";
import { writeConnectionCredential } from "./credential";
import { syncExpiries } from "./connect";

/**
 * The move of afk's App's installations (AFK-9812): each installation on
 * an owner a product names becomes a connection of one client, with the
 * `land` uses the opt-in list (`git_of_record_repos`) made, so a repo that
 * landed as the App before the deploy lands as the App after, with no
 * person's act. Each claim restates a binding an Admin at All clients
 * already made through the opt-in.
 *
 * - The installation goes to the client whose products name repos under
 *   its owner; where several clients' do, to the one the fence's
 *   first-come rule gives the owner to (`fencedBy`). Where none holds it,
 *   the fence already shuts every client out, and it stays unclaimed.
 * - Its land uses are written from the opt-in list, or where the setting is
 *   absent from every repo the installation reaches, as `parseOptIn` reads
 *   it, leaving out each repo another client's product names. A product's
 *   repos go in a use of its own; repos no product names go in one use
 *   serving every product of the client.
 * - An installation on an owner no product names stays unclaimed, as afk
 *   acts on none today: All clients lists it from GitHub's reading.
 *
 * Each id is derived from the installation, so a second run, or two servers
 * at once, write nothing twice. The mark names the build that ran the move,
 * and the setting stays while that build runs, so a hub rolled back from it
 * still lands through the App. The first boot at any other build deletes it
 * (AFK-10557): an installation can upgrade past several releases at once, so
 * the move stays its last reader. A mark with no build counts as an earlier
 * build's.
 */

/** The settings key saying the move ran, with the build that ran it. */
export const MARK = "git_of_record_moved";

const thisBuild = () => process.env.NEXT_PUBLIC_AFK_VERSION ?? "unknown";

/** An id the move derives, in a uuid's form, so a run again names the same row. */
export function appMovedId(...parts: (string | number)[]): string {
  const h = createHash("sha256").update(`app-move:${parts.join(":")}`).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
}

/** A client standing in as a product with no repos of its own, so only its products' checkouts open a shared owner (as `refuseFenced` reads it). */
const standIn = (clientId: string) => ({ clientId, repos: [], archivedRepos: [] }) as unknown as Product;

const urlOf = (owner: string, repo: string) => `https://github.com/${owner}/${repo}`;

/**
 * The client an owner's installation goes to: the one client whose products
 * name repos under it, or of several, the one the first-come rule gives it
 * to. Null where none names it, or none holds the first-come exemption.
 */
export function holderOf(owner: string, products: Product[]): string | null {
  const o = owner.toLowerCase();
  const naming = products.filter((p) => [...p.repos, ...(p.archivedRepos ?? [])].some((r) => githubRepoOf(r.remoteUrl)?.owner.toLowerCase() === o));
  const clients = [...new Set(naming.map((p) => p.clientId))];
  if (clients.length <= 1) return clients[0] ?? null;
  // A repo name no product holds, so only the owner is read.
  return clients.find((c) => fencedBy(standIn(c), urlOf(owner, "\u0000"), products) === null) ?? null;
}

/** What the move makes of one installation: its connection and land uses, or null where it stays unclaimed. */
export function planAppMove(inst: Installation, products: Product[], optIn: Set<string> | null, slug: string): MovedConnection | null {
  const clientId = holderOf(inst.owner, products);
  if (!clientId) return null;
  const owner = inst.owner.toLowerCase();
  const wanted = (optIn === null ? inst.repos.map((r) => r.toLowerCase()) : [...optIn].filter((k) => k.startsWith(`${owner}/`)).map((k) => k.slice(owner.length + 1)))
    // The same repo another client's product names is never this client's to land (AFK-7629).
    .filter((r) => fencedBy(standIn(clientId), urlOf(inst.owner, r), products) === null);
  const ours = products.filter((p) => p.clientId === clientId);
  const named = new Set<string>();
  const uses: MovedConnection["uses"] = [];
  const id = appMovedId(inst.id);
  for (const product of ours) {
    const repos = product.repos.flatMap((r) => {
      const gr = githubRepoOf(r.remoteUrl);
      return gr && gr.owner.toLowerCase() === owner && wanted.includes(gr.repo.toLowerCase()) ? [gr.repo.toLowerCase()] : [];
    });
    if (repos.length === 0) continue;
    for (const r of repos) named.add(r);
    uses.push({ id: appMovedId(inst.id, product.id), productId: product.id, purpose: "land", scope: [...new Set(repos)].map((r) => `${inst.owner}/${r}`).join(", ") });
  }
  const leftover = [...new Set(wanted.filter((r) => !named.has(r)))];
  if (leftover.length) uses.push({ id: appMovedId(inst.id, "*"), productId: null, purpose: "land", scope: leftover.map((r) => `${inst.owner}/${r}`).join(", ") });
  return {
    connection: {
      id,
      clientId,
      tool: "github-app",
      reach: inst.owner,
      name: null,
      identity: { kind: "app", name: slug },
      // Written where the record of the installation goes, once the plan is taken.
      credentialRef: "",
      lapsesAt: null,
      installationId: inst.id,
      hostKey: null,
      fixture: false,
    },
    uses,
  };
}

/** Move every installation, once, and at a later build delete the list the move read. Returns how many it made connections of. */
export async function moveAppInstallations(build = thisBuild()): Promise<number> {
  const mark = await getSetting(MARK);
  if (mark) {
    await dropOptIn(mark, build).catch((e) => log.warn("app-move", `the setting ${OPT_IN_SETTING} wasn't deleted yet`, (e as Error).message));
    return 0;
  }
  const app = await readAppReady();
  let moved = 0;
  if (app) {
    // Every owner a product names, read from GitHub now: the move never stands on a cached reading.
    const installs = await installations({ app, fresh: true });
    const products = await listProducts();
    const optIn = parseOptIn(await getSetting(OPT_IN_SETTING));
    const touched = new Set<string>();
    for (const inst of installs) {
      const plan = planAppMove(inst, products, optIn, app.slug);
      if (!plan) {
        log.info("app-move", `afk's App's installation on ${inst.owner} stays unclaimed: several clients' products name it, and none came first`);
        continue;
      }
      const clientId = plan.connection.clientId!;
      const holder = await claimGitHubInstallation(inst.id, clientId, inst.owner);
      if (holder !== clientId) {
        log.warn("app-move", `afk's App's installation on ${inst.owner} is claimed by another client already, so it wasn't moved`);
        continue;
      }
      plan.connection.credentialRef = await writeConnectionCredential(clientId, plan.connection.id, { installationId: String(inst.id), owner: inst.owner });
      await putMoved([plan]);
      touched.add(clientId);
      moved++;
      log.info("app-move", `afk's App's installation on ${inst.owner} is now a connection of client ${clientId}, with ${plan.uses.length} land use${plan.uses.length === 1 ? "" : "s"}`);
    }
    for (const clientId of touched) {
      await syncExpiries(clientId).catch((e) => log.warn("app-move", `the expiry register of client ${clientId} wasn't brought in step`, (e as Error).message));
    }
  }
  await setSetting(MARK, JSON.stringify({ at: new Date().toISOString(), moved, build }));
  return moved;
}

/** The build the mark names, or null where it names none: a mark written before AFK-10557, by an earlier build. */
function markBuild(raw: string): string | null {
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && typeof parsed.build === "string" ? parsed.build : null;
  } catch {
    return null;
  }
}

/** Delete the opt-in list once a build other than the move's runs (AFK-10557). */
async function dropOptIn(mark: string, build: string): Promise<void> {
  if (markBuild(mark) === build) return;
  if ((await getSetting(OPT_IN_SETTING)) === null) return;
  await deleteSetting(OPT_IN_SETTING);
  log.info("app-move", `deleted the setting ${OPT_IN_SETTING}, which the move an earlier build ran read into land uses`);
}

const g = globalThis as { __afkAppMoved?: Promise<void> };

/**
 * The move, run once a process and waited on by every read of an App
 * route: a repo's route is never read before its installation moved. A
 * failed move (GitHub didn't answer, afk's own secrets still sealed) is
 * tried again at the next read, which throws meanwhile.
 */
export function appInstallsMoved(): Promise<void> {
  g.__afkAppMoved ??= moveAppInstallations().then(
    () => undefined,
    (e) => {
      g.__afkAppMoved = undefined;
      throw e;
    },
  );
  return g.__afkAppMoved;
}

/** Start the move off a request that won't wait on it (Verification standard 2.23), as Another host's is. */
export function startAppMove(): void {
  outsideReads(() =>
    outsideRequest(() =>
      outsideCount(() => void appInstallsMoved().catch((e) => log.warn("app-move", "afk's App's installations didn't move yet", (e as Error).message))),
    ),
  );
}

/** Forget that the move ran in this process, so a test runs it again. */
export function resetAppMoveForTests(): void {
  g.__afkAppMoved = undefined;
}
