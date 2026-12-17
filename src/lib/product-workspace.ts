import { execFile } from "node:child_process";
import { tmpdir } from "node:os";
import { promisify } from "node:util";
import { existsSync, mkdirSync, renameSync } from "node:fs";
import { mkdir, rename } from "node:fs/promises";
import path from "node:path";
import { createProduct, createProductRepo, getProduct, getProductRepo, todosByIds, relocateProductRepo, setProductRepoArchived, setProductRole, updateProduct, updateProductRepo } from "./store/bound/products";
import { sessionsByIds } from "./store/bound/sessions";
import { switchOnLanderRoles, type ArchitectKickOff } from "./lander-roles";
import { cloneCandidates, productRepoPath, repoDirName } from "./repo-path";
import { type Product, type ProductRepo } from "./domain/products";
import { isLiveStatus, type HarnessSession } from "./domain/sessions";
import { AFK_COMMITTER, commitDomain, noreplyAt } from "./commit-identity";
import { removeTree } from "./remove-tree";
import { exists } from "./exists";
import { bareRepoPath, moveBare } from "./git-remote";
import { keptByRefs, refusedByGit } from "./ref-stamp";
import { appCloneRefusal, githubRepoOf, reachOf } from "./git-of-record";
import { cloneThroughClient, fetchRecordThroughApp, pushMainThroughApp, recordHeadThroughApp } from "./connections/app-routes";
import { checkPin, checkRouteHost, connectionWords, gitAsHost, hostOf, remoteOf, scrubHost, unreachable, type HostRoute, type Remote } from "./git-hosts";
import { pushMainThroughConnection, readLandRoutes } from "./connections/land-routes";
import { ConnectionRefused } from "./connections/types";
import { realRouteReads, type RouteReads } from "./push-route";
import { anotherClientNames, refuseFencedRemote } from "./fence";
import { withinRecordRead } from "./record-deadline";
import { checkoutHead, originRefFromFiles, upstreamFromFiles } from "./git-head";
import { unpushedRange } from "./unpushed-shas";
import { KEPT_MAX_MS, KEPT_WAIT_MS, keep, refreshKept } from "./releases-kept";
import type { CheckoutRefusal } from "./product-workspace-types";
import { mainRefOf } from "./main-ref";
export type { CheckoutRefusal } from "./product-workspace-types";

const execFileAsync = promisify(execFile);

/**
 * Product workspaces, outside the store: the store owns rows, this module
 * owns the directories the rows derive. A workspace is a *container* — one
 * directory per repo — and each repo inside it is born either local
 * (`git init`, no forge, no URL) or cloned from a URL. A product with no
 * remote anywhere is a first-class state; `workspaceReady` derives from the
 * filesystem the same way a repo's `cloned` does.
 */

/**
 * `git init` a repo directory if it isn't one yet, and give its `main` an
 * empty root commit if it has none (AFK-1208). An unborn `main` is a repo
 * nobody can push a first branch to: afk's remote mirrors the checkout's
 * main into its bare repo, and a branch needs a main to land onto. The root
 * commit is afk's, at its no-reply address, never the Mac's `~/.gitconfig`.
 * Idempotent, and it repairs a checkout an earlier `git init` left unborn.
 */
async function initRepo(localPath: string): Promise<void> {
  if (!existsSync(/*turbopackIgnore: true*/ path.join(/*turbopackIgnore: true*/ localPath, ".git"))) {
    mkdirSync(localPath, { recursive: true });
    await execFileAsync("git", ["init", "--quiet", "--initial-branch=main"], { cwd: localPath });
  }
  try {
    await execFileAsync("git", ["rev-parse", "--verify", "--quiet", "HEAD"], { cwd: localPath });
    return;
  } catch {
    // unborn: make its root commit below
  }
  const email = noreplyAt(await commitDomain());
  await execFileAsync("git", ["commit", "--quiet", "--allow-empty", "--no-verify", "--no-gpg-sign", "-m", "Root commit"], {
    cwd: localPath,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: AFK_COMMITTER,
      GIT_AUTHOR_EMAIL: email,
      GIT_COMMITTER_NAME: AFK_COMMITTER,
      GIT_COMMITTER_EMAIL: email,
    },
  });
}

/**
 * Make a checkout's `origin` the repo's recorded remote (AFK-1208): added
 * where it has none, repointed where it differs, removed where the remote
 * was cleared. The lander's `own` route pushes `origin`, so a remote set
 * after the repo was born must reach the checkout too. A repo with no
 * checkout yet is left alone; its clone or `git init` comes later.
 */
export async function syncRepoOrigin(repo: Pick<ProductRepo, "localPath" | "remoteUrl">): Promise<void> {
  if (!existsSync(/*turbopackIgnore: true*/ path.join(/*turbopackIgnore: true*/ repo.localPath, ".git"))) return;
  let current: string | null = null;
  try {
    current = (await execFileAsync("git", ["remote", "get-url", "origin"], { cwd: repo.localPath })).stdout.trim();
  } catch {
    current = null;
  }
  const want = repo.remoteUrl?.trim() || null;
  if (current === want) return;
  if (!want) await execFileAsync("git", ["remote", "remove", "origin"], { cwd: repo.localPath });
  else if (current === null) await execFileAsync("git", ["remote", "add", "origin", want], { cwd: repo.localPath });
  else await execFileAsync("git", ["remote", "set-url", "origin", want], { cwd: repo.localPath });
}

/** What cloneRepo reads besides git (AFK-7629, AFK-9786), given here so a test can stand in for the App and the hosts. */
export interface CloneReads {
  /** Every product, of every client, for the fence on another client's repos. */
  products(): Promise<Product[]>;
  /** Clone as afk's App, through an installation the product's client holds (AFK-9812): false where none reaches the repo, as {@link cloneThroughClient}. */
  asApp(product: Product, url: string, into: string): Promise<boolean>;
  /** The client's name, for the words that send a person to its Connections. */
  clientName(product: Product): Promise<string>;
  /** The product's land and import routes: its client's git connections (AFK-9811). */
  hosts(product: Product): Promise<HostRoute[]>;
  /** Clone through a connection, as {@link gitAsHost} carries its credential; throws git's words. */
  asHost(route: HostRoute, remote: Remote, url: string, into: string): Promise<void>;
}

const realCloneReads: CloneReads = {
  products: () => realRouteReads.products(),
  asApp: (product, url, into) => cloneThroughClient(product, url, into),
  clientName: (product) => realRouteReads.clientName(product),
  hosts: (product) => readLandRoutes(product),
  asHost: async (route, remote, url, into) => {
    if (remote.transport === "ssh") await checkPin(route, remote, undefined, (await checkRouteHost(route, remote))?.address ?? null);
    await gitAsHost(route, remote, ["clone", "--quiet", url, into], path.dirname(into));
  },
};

/**
 * Clone a repo into its place in the container. A GitHub repo an installation
 * of afk's App reaches is cloned as the App (AFK-2672), since a hub's git
 * holds no login; then a repo a land or import use of the product names is
 * cloned through its client's git connection (AFK-9786, AFK-9811), as its
 * push goes; neither where another client's product names it
 * ({@link anotherClientNames}, AFK-7629).
 * Anything else tries each transport the URL implies (cloneCandidates), as
 * whatever login this machine's git has: a URL scheme is not an auth
 * decision. That clone never prompts, and where it fails, the error names
 * the fence, the connection and what its host said, or on GitHub the App and the
 * owner to install it on, rather than git's own.
 */
export async function cloneRepo(product: Product, url: string, localPath: string, reads: CloneReads = realCloneReads): Promise<void> {
  if (existsSync(/*turbopackIgnore: true*/ path.join(/*turbopackIgnore: true*/ localPath, ".git"))) return;
  mkdirSync(path.dirname(localPath), { recursive: true });
  const gr = githubRepoOf(url);
  const remote = remoteOf(url);
  const entry = remote ? hostOf(url, await reads.hosts(product)) : null;
  const fenced = (!!gr || !!entry) && anotherClientNames(product, url, await reads.products());
  try {
    if (!fenced && (await reads.asApp(product, url, localPath))) return;
  } catch (e) {
    await removeTree(localPath);
    throw e;
  }
  let entryFailed: string | null = null;
  if (entry && remote && !fenced) {
    entryFailed = unreachable(entry, remote);
    if (!entryFailed) {
      try {
        await reads.asHost(entry, remote, url, localPath);
        return;
      } catch (e) {
        await removeTree(localPath);
        // A host term 4 refuses (AFK-9808) is said in its own words, never as git's.
        if (e instanceof ConnectionRefused) throw new Error(e.message);
        const err = e as { stderr?: string; message?: string };
        entryFailed = scrubHost((err.stderr || err.message || String(e)).trim().split("\n").filter(Boolean).pop() ?? "") || "git failed";
      }
    }
  }
  let last: unknown;
  for (const candidate of cloneCandidates(url)) {
    try {
      await execFileAsync("git", ["clone", candidate, localPath], { cwd: tmpdir(), env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });
      return;
    } catch (e) {
      last = e;
      await removeTree(localPath);
    }
  }
  if (fenced) {
    throw new Error(`afk won't clone ${url} with its credential: another client's product names ${gr ? `the GitHub owner ${gr.owner}` : url}, and afk reads one client's repos only for that client. A clone without afk's credential failed too.`);
  }
  if (entry && entryFailed) throw new Error(`afk couldn't clone ${url} through ${connectionWords(entry)}: ${entryFailed}`);
  const refusal = await appCloneRefusal(url, { clientName: await reads.clientName(product) });
  if (refusal) throw new Error(refusal);
  throw last instanceof Error ? last : new Error(`could not clone ${url}`);
}

/** Fetch the git of record's `branch` into `refs/remotes/origin/<branch>` of `gitDir`; false where it couldn't be read. */
export type ReadRecordMain = (repo: ProductRepo, gitDir: string, branch: string) => Promise<boolean>;

const recordMainAsApp: ReadRecordMain = (repo, gitDir, branch) =>
  fetchRecordThroughApp(repo, gitDir, branch, `refs/remotes/origin/${branch}`, "claim").then((sha) => sha !== null, () => false);

/**
 * Give a repo row that has none its checkout back from afk's own remote
 * (AFK-3943): a clone of the bare repo's main, never of the git of record.
 * The bare repo mirrors the checkout's main (`prepareBare`), so it holds
 * every landing, a held push's included, which the git of record may lack;
 * a repo with no remote has no other copy at all. A hub carried the bare
 * repos at the switch and no checkouts.
 *
 * Cloned beside its place, on the same volume, under a name no repo can take
 * (`repoDirName` strips a leading dot), and renamed in, so a half-made clone
 * never reads as `cloned`. Only main comes, the branch the bare's HEAD
 * names as the lander reads it (`mainRefOf`), so a repo whose line is
 * `master` gets `master` (AFK-4232), with no `s/<ref>/` branches. Origin
 * becomes the row's remote, and the record's branch of that name is read
 * from it as the App where it can, so a repo that
 * holds its push still counts what it holds; where it can't, `@{u}` doesn't
 * resolve, which reads as "can't say", never as nothing held. Where the
 * record's main was read and shares no history with the bare's, the bare is
 * likely another repo's, left at this name by a rename or a move, which
 * leave the bare behind: nothing is made.
 *
 * null once made (or where a checkout already stands), else why not.
 */
export async function checkoutFromBare(
  repo: ProductRepo,
  bare: string,
  readRecord: ReadRecordMain = recordMainAsApp,
): Promise<CheckoutRefusal | null> {
  if (await exists(path.join(/*turbopackIgnore: true*/ repo.localPath, ".git"))) return null;
  if (!(await exists(path.join(/*turbopackIgnore: true*/ bare, "HEAD")))) return { reason: "no-main" };
  const main = await mainRefOf(bare);
  if (!main?.startsWith("refs/heads/")) return { reason: "no-main" };
  const born = await execFileAsync("git", ["rev-parse", "--verify", "--quiet", `${main}^{commit}`], { cwd: bare }).then(
    () => true,
    () => false,
  );
  if (!born) return { reason: "no-main" };
  const branch = main.slice("refs/heads/".length);
  const upstream = `refs/remotes/origin/${branch}`;
  const temp = path.join(/*turbopackIgnore: true*/ path.dirname(repo.localPath), `.afk-checkout-${path.basename(repo.localPath)}`);
  await removeTree(temp);
  await mkdir(path.dirname(repo.localPath), { recursive: true });
  try {
    await execFileAsync("git", ["clone", "--quiet", "--single-branch", "--branch", branch, "--no-tags", bare, temp], { cwd: tmpdir() });
    await execFileAsync("git", ["update-ref", "-d", upstream], { cwd: temp });
    await syncRepoOrigin({ localPath: temp, remoteUrl: repo.remoteUrl });
    if (repo.remoteUrl && (await readRecord(repo, temp, branch))) {
      const related = await execFileAsync("git", ["merge-base", main, upstream], { cwd: temp }).then(
        () => true,
        () => false,
      );
      if (!related) {
        await removeTree(temp);
        return { reason: "unrelated" };
      }
    }
    if (await exists(repo.localPath)) throw new Error(`${repo.localPath} is there, and isn't a checkout`);
    await rename(temp, repo.localPath);
    return null;
  } catch (e) {
    await removeTree(temp);
    return { reason: "failed", error: e instanceof Error ? e.message : String(e) };
  }
}

/** Give a repo row its checkout: a clone of its remote, or a `git init`. */
async function materialise(product: Product, repo: ProductRepo): Promise<void> {
  if (repo.remoteUrl) await cloneRepo(product, repo.remoteUrl, repo.localPath);
  else await initRepo(repo.localPath);
}

/**
 * Add a repo to a product and make it exist: a clone when a URL is given
 * (importing a codebase that already stands), a `git init` when it isn't.
 * The row is written first, the same order createProductWithWorkspace uses,
 * so a failed clone leaves a repo whose `cloned` is false.
 *
 * Adding that name again is the retry (AFK-17): a live row with no checkout
 * is taken up rather than refused as a duplicate, with whatever url
 * this call brings — a clone that failed on a mistyped URL is retried with
 * the right one. A row that has its checkout is still a collision.
 */
export async function addProductRepo(
  productId: string,
  name: string,
  opts: {
    url?: string | null;
    /** Wraps the row's write: how add_repo spends the stored card's Accept for its url in that write's transaction (AFK-2452). */
    spend?: <T>(write: () => Promise<T>) => Promise<T>;
    /** The architect's kick-off where the repo brings the lander roles (`switchOnLanderRoles`). */
    kickOff?: ArchitectKickOff;
  } = {},
): Promise<ProductRepo> {
  const product = await getProduct(productId);
  if (!product) throw new Error(`no product ${productId}`);
  const url = opts.url?.trim() || null;
  const pending = product.repos.find((r) => r.name === repoDirName(name) && !r.cloned);
  if (pending && url && url !== pending.remoteUrl) await refuseFencedRemote(product, pending.name, url);
  const write = async () =>
    pending
      ? (await updateProductRepo(product.id, pending.name, url ? { remoteUrl: url } : {}))!
      : await createProductRepo(product.id, name, { remoteUrl: url });
  const repo = opts.spend ? await opts.spend(write) : await write();
  await materialise(product, repo);
  // On a hub a new repo starts on the lander (AFK-1427), which brings the product's lander roles (AFK-3330).
  if (repo.lander && !pending?.lander) await switchOnLanderRoles(product.id, [repo.name], opts.kickOff);
  // Re-read: `cloned` was derived before the directory existed, and returning
  // the pre-clone copy would report a repo that was just made as absent.
  return (await getProductRepo(product.id, repo.name))!;
}

/**
 * Archive a repo, or restore one (AFK-147). Nothing about the directory
 * changes either way — a checkout on disk stays exactly where it is — which
 * is the point: a repo is retired from its product, not removed from the
 * machine. The store is what refuses an archive: a repo it does not have,
 * or a product's last repo in use.
 */
export async function archiveProductRepo(
  productId: string,
  name: string,
  opts: { restore?: boolean } = {},
): Promise<{ repo: ProductRepo }> {
  const before = await getProduct(productId);
  if (!before) throw new Error(`no product ${productId}`);
  return { repo: await setProductRepoArchived(before.id, name, !opts.restore) };
}

/** One repo a product is born with — add_repo's arguments, as a value. */
export interface StartingRepo {
  name: string;
  url?: string | null;
}

/**
 * Which sessions are working a product right now — the live map's view, not
 * the rows, which lag (`withLiveStatus`). Imported when asked, because
 * `live-status.ts` reaches this module at load, through the harness tools'
 * catalogue.
 */
async function liveSessionsIn(productId: string): Promise<HarnessSession[]> {
  const [{ liveSessions }, { liveStatus }] = await Promise.all([import("./live-sessions"), import("./live-status")]);
  // The live map's rows in one read, not the product's whole history (AFK-721).
  const rows = [...(await sessionsByIds(liveSessions.listLive().map((s) => s.id))).values()];
  const todos = await todosByIds(rows.filter((s) => s.altitude === "todo").map((s) => s.attachId));
  const mine = rows.filter((s) =>
    s.altitude === "product" ? s.attachId === productId : s.altitude === "todo" && todos.get(s.attachId)?.productId === productId,
  );
  return (await liveStatus.withLiveStatus(mine)).filter((s) => isLiveStatus(s.status));
}

/**
 * Rename a repo, move it to another product, or both (AFK-18). The row and
 * the directory it derives change together, since a path is never stored: a
 * row moved alone would point the repo at nothing.
 *
 * Refused while any other session is live on the repo's product, because a
 * session works in a worktree whose git links point into this checkout, and
 * moving it breaks git under that session mid-task — whereas a refusal costs
 * a retry. `exceptSessionId` is the caller: its cwd is the workspace
 * container, not the repo. The destination directory must not exist, so a
 * move never merges two checkouts. A repo with no checkout moves as a row.
 *
 * The row moves first, so the store's refusals (a name taken, the source's
 * last repo) take nothing down; then the directory, whose failure puts the
 * row back. The repo's bare repo on
 * afk's remote follows the checkout (AFK-4000), so main and every `s/`
 * branch answer at the new address and the old answers 404; its failure
 * puts the checkout and the row back, and a bare already standing at the
 * new address refuses the move as a directory there does. `git worktree
 * repair` then points any leftover linked worktrees back at the moved
 * checkout.
 */
export async function relocateRepo(
  productId: string,
  name: string,
  to: { productId?: string; name?: string },
  opts: {
    exceptSessionId?: string;
    liveSessions?: (productId: string) => Promise<HarnessSession[]>;
  } = {},
): Promise<{ repo: ProductRepo; from: string }> {
  const source = await getProduct(productId);
  if (!source) throw new Error(`no product ${productId}`);
  const target = to.productId ? await getProduct(to.productId) : source;
  if (!target) throw new Error(`no product with id ${to.productId}`);
  const live = (await (opts.liveSessions ?? liveSessionsIn)(source.id)).filter(
    (s) => s.id !== opts.exceptSessionId,
  );
  if (live.length > 0) {
    const names = live.map((s) => s.ref ?? s.title).join(", ");
    throw new Error(
      `${source.name} has ${live.length} live session${live.length === 1 ? "" : "s"} (${names}) that may be working in this checkout — move it once they have ended`,
    );
  }
  const fromPath = productRepoPath(source.slug, name);
  const toPath = productRepoPath(target.slug, to.name ?? name);
  const hasCheckout = existsSync(/*turbopackIgnore: true*/ fromPath);
  // A name the target has registered is the store's refusal to word — it says
  // which repo holds it; this one is for a directory nothing accounts for.
  const registered = [...target.repos, ...target.archivedRepos].some(
    (r) => r.name === repoDirName(to.name ?? name),
  );
  if (hasCheckout && !registered && existsSync(/*turbopackIgnore: true*/ toPath) && toPath !== fromPath) {
    throw new Error(`${toPath} already exists — move or remove it first`);
  }
  // The bare repo on afk's remote moves with the checkout (AFK-4000), so a
  // stray one at the new address is refused as a stray directory is.
  const fromBare = bareRepoPath(source.slug, name);
  const toBare = bareRepoPath(target.slug, to.name ?? name);
  if (!registered && toBare !== fromBare && existsSync(/*turbopackIgnore: true*/ toBare)) {
    throw new Error(`afk's remote already holds a bare repo at ${toBare} — move or remove it first`);
  }
  const repo = await relocateProductRepo(source.id, name, to);
  const putBack = () =>
    relocateProductRepo(repo.productId, repo.name, { productId: source.id, name: repoDirName(name) });
  if (hasCheckout) {
    try {
      mkdirSync(path.dirname(toPath), { recursive: true });
      renameSync(fromPath, toPath);
    } catch (e) {
      await putBack();
      throw e;
    }
  }
  try {
    await moveBare(fromBare, toBare);
  } catch (e) {
    try {
      if (hasCheckout) renameSync(toPath, fromPath);
    } finally {
      await putBack();
    }
    throw e;
  }
  if (hasCheckout) {
    try {
      await execFileAsync("git", ["worktree", "repair"], { cwd: toPath });
    } catch {
      // Not a git checkout, or nothing to repair — the move itself stands.
    }
  }
  return { repo: (await getProductRepo(repo.productId, repo.name))!, from: fromPath };
}

/** A new product's Security lead passes weekly (AFK-2864), as the migration gives every active product. */
export const NEW_PRODUCT_SECURITY_PASS_DAYS = 7;

/**
 * Create a product and scaffold its workspace, so "new product → first
 * session working" has zero setup steps.
 *
 * `repos` says what it starts with (AFK-17). Omitted, it is born with one
 * empty repo named for it — a genuinely new codebase wants somewhere to
 * write. A list is exactly those repos instead, cloned or `git init`ed in
 * order; `[]` is a product with none yet, for one created to hold repos that
 * already stand elsewhere, which the briefing and the product list both
 * report until add_repo gives it one.
 *
 * The list is checked before anything is written — two entries that share a
 * directory, or a gate with nowhere to push — so a refusal leaves nothing
 * behind. A clone that fails after that keeps the product and the rows, and
 * the error names both: the repo reads as uncloned, and adding it again
 * retries it.
 *
 * Every product a person or a session makes is born with a Security lead
 * (AFK-2864), on a weekly pass, so its first pass drafts the product's
 * Security standard on the user's card and every held change has a standard
 * to be judged by. The store's bare `createProduct`, which fixtures, probes
 * and seeds call, stays roleless: a throwaway brings no scans.
 *
 * A product another team runs (`managed: false`, AFK-2647) is born with no
 * repos and no workspace: nothing is scaffolded, since afk never writes its
 * code, and its repos come from where it lives (AFK-2649). Its Security lead
 * is on as any product's is, and its ops manager is on to draft its Working
 * agreement (AFK-2654).
 */
export async function createProductWithWorkspace(
  name: string,
  opts: {
    ask?: string;
    clientId?: string;
    todoPrefix?: string | null;
    creatorSessionId?: string | null;
    repos?: StartingRepo[];
    managed?: boolean;
    /** The team that runs an unmanaged product (AFK-14294), one of its client's; absent, a new one of its name. */
    teamId?: string;
    /** The architect's kick-off where the repos bring the lander roles (`switchOnLanderRoles`). */
    kickOff?: ArchitectKickOff;
  } = {},
): Promise<Product> {
  const { repos, kickOff, ...productOpts } = opts;
  const managed = opts.managed !== false;
  if (!managed && repos && repos.length > 0) {
    throw new Error(`${name.trim()} is unmanaged: afk adds no repos to it, since another team keeps its code. Nothing was done.`);
  }
  const seen = new Set<string>();
  for (const repo of repos ?? []) {
    const dir = repoDirName(repo.name);
    if (seen.has(dir)) throw new Error(`two repos would both be named "${dir}"`);
    seen.add(dir);
  }
  const product = await createProduct(name, productOpts);
  await setProductRole(product.id, "security_lead", true);
  // Its ops manager holds the Working agreement, and drafts it as the product is added (AFK-2654).
  if (!managed) await setProductRole(product.id, "ops_manager", true);
  await updateProduct(product.id, { securityPassIntervalDays: NEW_PRODUCT_SECURITY_PASS_DAYS });
  const starting = !managed ? [] : (repos ?? [{ name: product.slug }]);
  // Every row before any clone, so one that fails partway still leaves the
  // whole list declared and each missing checkout visible as uncloned.
  const rows = await Promise.all(starting.map(async (repo) =>
    await createProductRepo(product.id, repo.name, {
      remoteUrl: repo.url?.trim() || null,
    }),
  ));
  const failed: string[] = [];
  for (const row of rows) {
    try {
      await materialise(product, row);
    } catch (e) {
      failed.push(`${row.name} (${(e instanceof Error ? e.message : String(e)).trim()})`);
    }
  }
  // On a hub each starts on the lander (AFK-1427), which brings the product's lander roles (AFK-3330).
  await switchOnLanderRoles(product.id, rows.filter((row) => row.lander).map((row) => row.name), kickOff);
  if (failed.length > 0) {
    throw new Error(
      `created product "${product.name}" (${product.id}), but ${failed.length === 1 ? "a repo" : "some repos"} did not clone: ${failed.join("; ")}. The product stands; add each repo again with add_repo to retry.`,
    );
  }
  return (await getProduct(product.id))!;
}

/**
 * The staleness meter's numerator: commits since the last codebase pass,
 * summed across the product's repos (all commits in a repo no pass has ever
 * touched). A pass looks at the whole codebase, so the number that decides
 * whether one is due is the whole codebase's drift.
 *
 * null when nothing could be counted at all — an unborn meter, not a zero.
 * A single repo that can't answer (empty, or a stamp rebased away) contributes
 * nothing rather than poisoning the sum.
 *
 * Each repo's count is kept until its refs move (`keptByRefs`, AFK-2349), so
 * the product's page, which asks on every recompute, forks nothing between.
 */
export async function commitsSinceArchPass(product: Product): Promise<number | null> {
  const counts = await Promise.all(
    product.repos.map(async (repo) => {
      if (!repo.cloned) return null;
      const range = repo.lastArchPassCommit ? `${repo.lastArchPassCommit}..HEAD` : "HEAD";
      return keptByRefs("commits-since", repo.localPath, range, async () => {
        try {
          const { stdout } = await execFileAsync("git", ["rev-list", "--count", range], {
            cwd: repo.localPath,
          });
          return Number(stdout.trim());
        } catch (e) {
          // Empty repo (no HEAD yet), or a recorded commit rebased away: git's
          // own answer, kept with the stamp. A git that never answered stands a minute.
          if (refusedByGit(e)) return null;
          throw e;
        }
      }).catch(() => null);
    }),
  );
  const counted = counts.filter((c): c is number => c !== null);
  return counted.length === 0 ? null : counted.reduce((a, b) => a + b, 0);
}

/**
 * What each holding repo has not pushed yet, keyed by repo name — the readout
 * behind the Overview's unpushed badge and its Push button.
 *
 * Only the repos that hold: an auto-pushing repo's count answers nothing the
 * row should be carrying, and asking git about every repo on every poll of the
 * detail endpoint is work spent to render nothing.
 *
 * `@{u}..HEAD` is read without fetching. The remote-tracking ref only moves
 * when this machine talks to the forge, so it can be stale about what someone
 * else pushed — but it is exact about this checkout's own unpushed commits,
 * and those are the ones the button would send. A poll of a dashboard is not
 * the place to reach over the network.
 *
 * null, not 0, when the range cannot be resolved — a branch with no upstream,
 * or a repo with no commits. Those are different from "nothing waiting", and
 * a hold that cannot say what it is holding is worth showing.
 *
 * Kept by the checkout's refs (`keptByRefs`, AFK-2349): the stamp covers HEAD,
 * the upstream's ref and the config that names it.
 */
export async function unpushedByRepo(product: Product): Promise<Record<string, number | null>> {
  const entries = await Promise.all(
    product.repos
      .filter((repo) => !repo.autoPush && repo.cloned)
      .map(async (repo) => {
        // From the push branch where it has one (AFK-10294).
        const range = await unpushedRange(repo);
        const count = await keptByRefs("unpushed-count", repo.localPath, range, async () => {
          try {
            const { stdout } = await execFileAsync("git", ["rev-list", "--count", range], {
              cwd: repo.localPath,
            });
            const count = Number(stdout.trim());
            return Number.isFinite(count) ? count : null;
          } catch (e) {
            // No upstream configured, or no HEAD yet: git's answer, kept.
            if (refusedByGit(e)) return null;
            throw e;
          }
        }).catch(() => null);
        return [repo.name, count] as const;
      }),
  );
  return Object.fromEntries(entries);
}

/* ---------------------------------------------------------------------------
 * The two counts a product's Overview and header show, kept (AFK-2962, rule
 * 2.14), as `declaredOn` in `journeys-read.ts` keeps main's declarations: one
 * reading per product, served at once while every input its git takes in
 * reads as it did (`beside`: each counted repo's path, its HEAD and upstream
 * read from files, and the row's own fields), so a look forks nothing until
 * a commit, a push, a fetch, a pass or a switched hold moves one. Then the
 * look serves the last count marked refreshing and the late read nudges. A
 * cold look waits for git, which answers in milliseconds, so the first look
 * draws no false "no upstream" or "Meter unavailable". A reading holding a
 * null (git failed, or no upstream) stands a minute rather than for good.
 * Push and the hold switch refresh it before they answer (Q2).
 * ------------------------------------------------------------------------- */

/** How long a look with nothing held waits for the counts' git. */
const COUNTS_COLD_WAIT_MS = 3000;
/** How long a person's act waits for the counts it refreshed. */
const COUNTS_ACT_WAIT_MS = 10_000;
/** How long a reading holding a null stands. */
const COUNTS_NULL_MS = 60_000;

const countsTag = (productId: string) => `workspace-counts:${productId}`;

/** What a held repo's count reads from, from the files: its upstream, and its push branch's ref where it has one (AFK-10294). */
async function countedFrom(r: ProductRepo): Promise<string | null> {
  const up = await upstreamFromFiles(r.localPath);
  return r.pushBranch ? `${up} ${await originRefFromFiles(r.localPath, r.pushBranch)}` : up;
}

/** The counted repos' inputs, read from files: `row` names what else of a row its read takes. */
async function besideOf(repos: ProductRepo[], upstream: boolean, row: (r: ProductRepo) => string): Promise<string> {
  const lines = await Promise.all(
    repos.map(async (r) => {
      const [head, up] = await Promise.all([
        r.cloned ? checkoutHead(r.localPath) : null,
        upstream && r.cloned ? countedFrom(r) : null,
      ]);
      return [r.name, r.localPath, r.cloned, row(r), head, up].join(" ");
    }),
  );
  return lines.join("\n");
}

/** `commitsSinceArchPass`, kept: null where nothing could be counted, as it says. */
export async function keptCommitsSinceArchPass(product: Product, waitMs = KEPT_WAIT_MS, coldWaitMs = COUNTS_COLD_WAIT_MS): Promise<number | null> {
  const kept = await keep({
    key: `workspace-arch:${product.id}`,
    ttlMs: KEPT_MAX_MS,
    ttlOf: (n: number | null) => (n === null ? COUNTS_NULL_MS : KEPT_MAX_MS),
    // The row read again, so a refresh after a pass or a hold reads what it wrote.
    read: async () => commitsSinceArchPass((await getProduct(product.id)) ?? product),
    beside: await besideOf(product.repos, false, (r) => r.lastArchPassCommit ?? "-"),
    tags: [countsTag(product.id)],
  }, waitMs, coldWaitMs);
  return kept?.value ?? null;
}

/** `unpushedByRepo`, kept: empty until the first reading is in, where git took longer than the cold wait. */
export async function keptUnpushed(product: Product, waitMs = KEPT_WAIT_MS, coldWaitMs = COUNTS_COLD_WAIT_MS): Promise<Record<string, number | null>> {
  const kept = await keep({
    key: `workspace-unpushed:${product.id}`,
    ttlMs: KEPT_MAX_MS,
    ttlOf: (counts: Record<string, number | null>) => (Object.values(counts).some((n) => n === null) ? COUNTS_NULL_MS : KEPT_MAX_MS),
    read: async () => unpushedByRepo((await getProduct(product.id)) ?? product),
    beside: await besideOf(product.repos, true, (r) => `${r.autoPush} ${r.pushBranch ?? "-"}`),
    tags: [countsTag(product.id)],
  }, waitMs, coldWaitMs);
  return kept?.value ?? {};
}

/**
 * Read both counts again after a person's act on the product's repos — a
 * Push, a hold switched — and wait for them, so the reply and the next look
 * show what the act did: the unpushed counts as they now stand.
 */
export async function refreshWorkspaceCounts(productId: string): Promise<Record<string, number | null>> {
  await refreshKept(countsTag(productId));
  const product = await getProduct(productId);
  if (!product) return {};
  const [unpushed] = await Promise.all([
    keptUnpushed(product, COUNTS_ACT_WAIT_MS, COUNTS_ACT_WAIT_MS),
    keptCommitsSinceArchPass(product, COUNTS_ACT_WAIT_MS, COUNTS_ACT_WAIT_MS),
  ]);
  return unpushed;
}

/**
 * How the Push button reaches a repo's git of record (AFK-7571): the same
 * adapters the lander pushes an auto-push repo with, given here so a test can
 * stand in for GitHub and the host.
 */
export interface PushRoutes extends RouteReads {
  /** What GitHub's `branch` names now, as afk's App reads it: null where there is no such branch (AFK-9150). */
  recordHead(repo: ProductRepo, branch: string): Promise<string | null>;
  asApp(repo: ProductRepo): Promise<{ repo: string; branch: string; pushed: string; upToDate: boolean }>;
  toHost(repo: ProductRepo): Promise<{ repo: string; branch: string; pushed: string; upToDate: boolean }>;
}

const realPushRoutes: PushRoutes = {
  ...realRouteReads,
  // A repo that holds its push goes through any installation its client holds, as it went by the App's reach alone before (Verify F1 on AFK-9812).
  recordHead: (repo, branch) => recordHeadThroughApp(repo, branch, "claim"),
  // With a release branch (AFK-1060) or a push branch (AFK-10294), that branch, as the lander pushes it.
  asApp: (repo) => pushMainThroughApp(repo, { to: repo.releaseBranch ?? repo.pushBranch, via: "claim" }),
  toHost: (repo) => pushMainThroughConnection(repo),
};

/** Whom a person asks where the git of record holds commits afk's main lacks, a release commit say (AFK-9150). */
function catchUpWords(product: Product): string {
  return `a session on ${product.name} to bring afk's main up to the git of record's`;
}

/**
 * Where a person pushes a held repo by hand when afk can't: their own
 * Terminal on it (AFK-1124). Its checkout reaches back to what the git of
 * record held as it opened (AFK-9150), so the push carries only what the
 * record lacks; where the record has since gained commits afk's main lacks,
 * the push is refused with `fetch first`.
 */
function shellRoute(product: Product, repo: ProductRepo, branch = "main"): string {
  const gr = githubRepoOf(repo.remoteUrl);
  const push = `git push ${repo.remoteUrl?.trim() ?? "<remote>"} HEAD:refs/heads/${branch}`;
  const refused = ` If that is refused with \`fetch first\`, ${branch} there has commits afk's main lacks. Ask ${catchUpWords(product)}, then open the Terminal again and push.`;
  return gr
    ? `Push it from the repo's Terminal instead: sign in with \`gh auth login\` and \`gh auth setup-git\`, then run \`${push}\`.${refused}`
    : `Push it from the repo's Terminal instead, with a credential of your own for that host: \`${push}\`.${refused}`;
}

/** Git saying it had no credential, or the remote refused the one it had. */
const NO_CREDENTIAL = /could not read (Username|Password)|terminal prompts disabled|Authentication failed|Permission denied \(publickey|Host key verification failed|Invalid username or (password|token)|returned error: 40[13]/i;
/** GitHub refusing the App a workflow file, for want of the `workflows` permission. */
const WORKFLOW_REFUSED = /refusing to allow a GitHub App to create or update workflow/i;
/** The git of record's main having moved past the checkout's. */
const NOT_FAST_FORWARD = /non-fast-forward|\(fetch first\)|\[rejected\]|Updates were rejected/i;

/**
 * The workflow files the commits a push would carry touch: those HEAD holds
 * and the git of record's `record` lacks, all of HEAD's where the record has
 * no such branch (AFK-9150). Never the checkout's upstream, which moves only
 * when afk pushes, so after a person's push by hand it names commits the
 * record already holds.
 */
async function unpushedWorkflows(repo: ProductRepo, record: string | null): Promise<string[]> {
  try {
    const { stdout } = await execFileAsync("git", ["log", "--format=", "--name-only", "HEAD", ...(record ? [`^${record}`] : []), "--", ".github/workflows/"], { cwd: repo.localPath });
    return [...new Set(stdout.split("\n").filter(Boolean))].sort();
  } catch {
    return [];
  }
}

/** Whether the checkout's HEAD holds `sha` in its history, so a push of HEAD would be a fast-forward of it. */
async function headHolds(repo: ProductRepo, sha: string): Promise<boolean> {
  try {
    await execFileAsync("git", ["merge-base", "--is-ancestor", sha, "HEAD"], { cwd: repo.localPath });
    return true;
  } catch {
    return false;
  }
}

/** The branch the checkout is on, which the App pushes where the repo sets no release or push branch. */
async function checkoutBranch(repo: ProductRepo): Promise<string> {
  try {
    const { stdout } = await execFileAsync("git", ["symbolic-ref", "--quiet", "--short", "HEAD"], { cwd: repo.localPath });
    return stdout.trim() || "main";
  } catch {
    return "main";
  }
}

/**
 * Push one repo, by hand, from the app — what the Overview's Push button does
 * for a repo that has been holding its commits.
 *
 * By the lander's routes, as if the repo pushed itself (AFK-7571): as afk's
 * GitHub App where an installation the client holds reaches the repo
 * (AFK-9812; the press is the opt-in, so no land use is asked), else through
 * the client's git connection whose land use names it (AFK-9811), else a
 * plain `git push` with the checkout's own remote, which on a hub holds no
 * credential and on a person's own machine may. Every route pushes to the
 * repo's push branch where it has one (AFK-10294), never main. Neither afk
 * route writes a place another client's product names.
 *
 * Fast-forward only on every route: no fetch, no rebase, no force, no lease.
 * A refused push means main moved under this checkout, and resolving that is
 * a session's job with the working tree in front of it, not a button's on a
 * checkout several sessions share. A failure comes back in words a person can
 * act on, naming the Terminal route where afk itself can't push; git's own
 * stderr is kept only where it says something those words don't.
 */
export async function pushRepo(
  product: Product,
  repoName: string,
  routes: PushRoutes = realPushRoutes,
): Promise<{ ok: true; pushed: string } | { ok: false; error: string }> {
  const repo = product.repos.find((r) => r.name === repoName);
  if (!repo) return { ok: false, error: `no repo "${repoName}" in ${product.name}` };
  if (!repo.cloned) return { ok: false, error: `"${repoName}" has no checkout to push` };
  // A push branch (AFK-10294) is what every arm pushes, so its words name it where git's don't.
  const to = repo.releaseBranch ?? repo.pushBranch;
  const said = (e: unknown) => {
    const err = e as { stderr?: string; message?: string };
    const why = (err.stderr || err.message || "git push failed").trim();
    return repo.pushBranch && !why.includes(repo.pushBranch) ? `${why} (afk pushes ${repo.name} to ${repo.pushBranch} in place of main)` : why;
  };

  const gr = githubRepoOf(repo.remoteUrl);
  const installs = await routes.installs();
  // An Admin's press is the opt-in (AFK-7571): any installation the client holds that reaches the repo pushes it (Verify F1 on AFK-9812).
  const held = new Set(await routes.held(product));
  const reach = reachOf(repo.remoteUrl, installs.filter((i) => held.has(i.id)));
  const hosts = await routes.hosts(product);
  if ((reach || hostOf(repo.remoteUrl, hosts)) && anotherClientNames(product, repo.remoteUrl, await routes.products())) {
    return { ok: false, error: `afk won't push ${repo.name} through ${await routes.clientName(product)}'s connections: another client's product names ${gr ? `the GitHub owner ${gr.owner}` : repo.remoteUrl}, and afk writes one client's repos only for that client. ${shellRoute(product, repo, to ?? "main")}` };
  }
  if (gr && reach) {
    const branch = to ?? (await checkoutBranch(repo));
    const behind = `GitHub's ${branch} for ${gr.owner}/${gr.repo} has commits ${repo.name}'s checkout lacks, a release commit say, so the push wouldn't be a fast-forward, and afk never forces one. afk's main must take them first: ask ${catchUpWords(product)}; then press Push again.`;
    // GitHub's own head, not the checkout's upstream (AFK-9150); unread or late, the push says what it finds.
    const record = await withinRecordRead(routes.recordHead(repo, branch)).then((sha) => ({ sha }), () => null);
    if (record?.sha && !(await headHolds(repo, record.sha))) return { ok: false, error: behind };
    const mayWorkflows = installs.find((i) => i.id === reach.installationId)?.permissions?.workflows === "write";
    const workflows = mayWorkflows || !record ? [] : await unpushedWorkflows(repo, record.sha);
    const workflowWords = (files: string) =>
      `afk's GitHub App can't push ${repo.name}: its commits change a workflow file (${files}), and GitHub lets an App write workflows only with the workflows permission, which afk's App doesn't hold there. ${shellRoute(product, repo, branch)}`;
    if (workflows.length) return { ok: false, error: workflowWords(workflows.join(", ")) };
    try {
      const r = await routes.asApp(repo);
      return { ok: true, pushed: `${r.repo} ${r.branch} → ${r.pushed.slice(0, 7)} as afk's App${r.upToDate ? " (already there)" : ""}` };
    } catch (e) {
      const why = said(e);
      if (WORKFLOW_REFUSED.test(why)) return { ok: false, error: workflowWords(".github/workflows") };
      if (NOT_FAST_FORWARD.test(why)) return { ok: false, error: behind };
      return { ok: false, error: why };
    }
  }

  if (hostOf(repo.remoteUrl, hosts)) {
    try {
      const r = await routes.toHost(repo);
      await alignUpstream(repo, r.branch, r.pushed);
      return { ok: true, pushed: `${r.repo} ${r.branch} → ${r.pushed.slice(0, 7)} as afk${r.upToDate ? " (already there)" : ""}` };
    } catch (e) {
      return { ok: false, error: said(e) };
    }
  }

  try {
    const args = repo.pushBranch ? ["push", "origin", `HEAD:refs/heads/${repo.pushBranch}`] : ["push"];
    await execFileAsync("git", args, { cwd: repo.localPath, timeout: 300_000, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });
    return { ok: true, pushed: repo.pushBranch ? `${repo.pushBranch} on the checkout's own remote` : "the checkout's own remote" };
  } catch (e) {
    const why = said(e);
    if (/No configured push destination|'origin' does not appear to be a git repository/i.test(why)) {
      return { ok: false, error: `${repo.name} has no remote, so there is no git of record to push it to${repo.pushBranch ? ` (afk pushes it to ${repo.pushBranch} in place of main)` : ""}. Give the repo its remote first; then press Push again.` };
    }
    if (!NO_CREDENTIAL.test(why)) return { ok: false, error: why };
    return {
      ok: false,
      error: `afk has no way of its own to push ${repo.name}: no connection of ${await routes.clientName(product)}'s lands ${repo.remoteUrl ?? "its remote"}, and the checkout's remote holds no credential. ${shellRoute(product, repo, repo.pushBranch || undefined)}`,
    };
  }
}

/** Move the checkout's `origin/<branch>` to what a host push left there, where origin is that host's repo, so the count settles. */
async function alignUpstream(repo: ProductRepo, branch: string, sha: string): Promise<void> {
  try {
    const { stdout } = await execFileAsync("git", ["remote", "get-url", "origin"], { cwd: repo.localPath });
    if (stdout.trim() !== repo.remoteUrl?.trim()) return;
    await execFileAsync("git", ["update-ref", `refs/remotes/origin/${branch}`, sha], { cwd: repo.localPath });
  } catch {
    // No origin, or a ref git won't move: the next fetch settles the count.
  }
}

/** Each repo's HEAD, for stamping a completed codebase pass. */
export async function headsByRepo(product: Product): Promise<Record<string, string>> {
  const heads: Record<string, string> = {};
  for (const repo of product.repos) {
    if (!repo.cloned) continue;
    try {
      const { stdout } = await execFileAsync("git", ["rev-parse", "HEAD"], {
        cwd: repo.localPath,
      });
      heads[repo.name] = stdout.trim();
    } catch {
      // No HEAD yet — nothing to stamp.
    }
  }
  return heads;
}
