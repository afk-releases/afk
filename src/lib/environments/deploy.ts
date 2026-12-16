import { randomUUID } from "node:crypto";
import { refuseUnmanaged } from "../unmanaged";
import { addEnvironmentInstall, getEnvironment, interruptEnvironmentDeploys, listEnvironments, redeployEnvironment, removeEnvironment, settleEnvironmentInstall, startEnvironmentDeploy, updateEnvironment } from "../store/bound/environments";
import { getProduct } from "../store/bound/products";
import { isLostTask } from "../dial-out/mailbox";
import type { InFlightKind } from "../takeover-types";
import type { Product, ProductRepo } from "../domain/products";
import type { EnvironmentInstall, ProductEnvironment } from "../domain/releases";
import { bareRepoPath } from "../git-remote";
import { nudge } from "../live";
import { onHub } from "../hub";
import { actInCell, deployInCell, execInCell, secretInCell, unreviewedEnvironment } from "../cells/environments";
import { inReleaseTurn, isAfkOwn, keepTaken, releaseForCopy, type ReleaseToolchain } from "../cells/release";
import { builtInCell, releaseAttempts, releaseBuildOf } from "../store/bound/release-builds";
import { getClient } from "../store/bound/clients";
import { CELL_KEPT_RELEASES, COPY_IMAGES, copyImageInputs, keptReleases, RELEASE_RUN_IMAGES, releaseToTakeFrom, takenLine, type ImagesAnswer, type TakeWorld } from "./taken-images";
import type { BuiltImage } from "../cells/types";
import { revokeGatewayTokens } from "../gateway/revocations";
import { run } from "../delivery/exec";
import { declaredEnvironment, environmentNames, type EnvironmentNames } from "./declared";
import { placeOfClientNow } from "./place";
import { isCopy, type ClusterSpec, type EnvironmentName } from "./spec";
import { log as serverLog } from "../log";
import { tailKeepingPeaks } from "../build-memory";
import { readStatus, type EnvironmentStatus } from "./troubles";
import { takenDown } from "./taken-down";
import type { EnvExecResult, EnvSecretArgs, EnvSecretResult } from "../cells/types";
import { OUTPUT_TAIL } from "../output-tail";
import { exists } from "../exists";

/**
 * Deploying a product's environments (AFK-637, ADR 0063), in the cell that
 * serves the product's client (AFK-814): the steps run there, as tasks on its
 * agent's connection (`cells/environments.ts`), and the acts below go there
 * too. A deploy takes an environment to one commit of the repo carrying
 * `.afk/environment.yaml`: its images built in the cell, then its chart or
 * manifests installed with every placeholder filled and rolled out.
 *
 * What it deploys is a Do's copy of a commit or of its branch (AFK-1851,
 * AFK-814): no product keeps a long-lived integration since AFK-10070, and
 * the acts that served one (a restart, a stop, a start, a reset, its logs
 * and services) went with AFK-10549. One deploy at a time per environment,
 * newest asked last.
 */

/** Whether this instance deploys environments: a hub, into its cells, and never the dev server (AFK-2282). */
export function environmentsEnabled(): boolean {
  if (process.env.AFK_ENVIRONMENTS === "1") return true;
  if (process.env.AFK_ENVIRONMENTS === "0" || process.env.VITEST) return false;
  return onHub();
}

function tail(text: string): string {
  return tailKeepingPeaks(text, OUTPUT_TAIL);
}

/** A command, never throwing: through delivery's `run`, which keeps a command that exits before reading its input from raising EPIPE (AFK-1118). */
async function sh(cmd: string, args: string[], opts: { input?: string; timeout?: number; cwd?: string } = {}): Promise<{ ok: boolean; out: string }> {
  return run(cmd, args, opts);
}


export class DeployError extends Error {
  constructor(message: string, readonly output = "") {
    super(message);
  }
}

async function must(step: Promise<{ ok: boolean; out: string }>, what: string): Promise<string> {
  const r = await step;
  if (!r.ok) throw new DeployError(`${what} failed`, r.out);
  return r.out;
}

/** The repo a commit of the declaration is read from, and the chart's when it lives elsewhere. */
function reposFor(product: Product, spec: ClusterSpec, fileRepo: ProductRepo): { chartRepo: ProductRepo | null } {
  const name = spec.deploy.repo;
  if (!name || name === fileRepo.name) return { chartRepo: null };
  const chartRepo = product.repos.find((r) => r.name === name);
  if (!chartRepo) throw new DeployError(`.afk/environment.yaml deploys from repo ${name}, which ${product.name} doesn't have`);
  return { chartRepo };
}

/** Main's head on afk's remote, for a repo. */
export async function mainOf(product: Product, repo: ProductRepo): Promise<string> {
  const r = await sh("git", ["rev-parse", "HEAD"], { cwd: bareRepoPath(product.slug, repo.name) });
  if (!r.ok) {
    const local = await sh("git", ["rev-parse", "HEAD"], { cwd: repo.localPath });
    if (!local.ok) throw new DeployError(`main of ${repo.name} could not be read`, r.out);
    return local.out;
  }
  return r.out;
}

/** A git directory holding a product repo's commits: afk's remote, or the shared checkout where there is none (the tier's fixture). Asked off the thread, since a hub's bare repos are on the replicas' shared volume (AFK-14252). */
export async function gitDirOf(product: Product, repo: ProductRepo): Promise<string> {
  const bare = bareRepoPath(product.slug, repo.name);
  return (await exists(bare)) ? bare : repo.localPath;
}

/** {@link gitDirOf} for each of a product's repos, read at once, for a caller that names a repo's directory without waiting; a repo it didn't read, such as an archived one, answers its checkout. */
export async function gitDirsOf(product: Product): Promise<(repo: ProductRepo) => string> {
  const dirs = new Map(await Promise.all(product.repos.map(async (r) => [r.name, await gitDirOf(product, r)] as const)));
  return (repo) => dirs.get(repo.name) ?? repo.localPath;
}

/**
 * Whether a deploy may run afk's release images rather than building its own
 * (AFK-1842, AFK-4392): a copy of afk on a hub, where the release builds
 * every image it declares. It runs its commit's release where
 * {@link releaseForCopy} finds one built, its slim cell's sessions on that
 * release's default toolchain; where none has, it builds as before, never
 * waiting for the train. The release's hub is built for arm64 and amd64
 * (AFK-12417), as its other images are, so the cell's nodes run either.
 */
export function runsRelease(product: Product, repo: ProductRepo, env: EnvironmentName, spec: ClusterSpec): boolean {
  if (!onHub() || !isCopy(env) || !isAfkOwn(product, repo)) return false;
  return spec.images.length > 0 && spec.images.every((i) => (RELEASE_RUN_IMAGES as readonly string[]).includes(i.name));
}

/**
 * The reads a copy of a branch at `head` makes to choose the release it
 * takes images from (AFK-4395): its merge-base with main, the product's
 * built releases in the cell serving it now, and each image's inputs at a
 * commit, read from afk's remote.
 */
function takeWorld(product: Product, repo: ProductRepo, head: string): TakeWorld {
  const gitDir = gitDirOf(product, repo);
  const inputs = new Map<string, Promise<Awaited<ReturnType<TakeWorld["inputs"]>>>>();
  let main: Promise<string> | null = null;
  const mainNow = () => (main ??= mainOf(product, repo));
  // The releases the cell's Zot keeps: what built() and kept() both read (AFK-8983).
  const keptNow = async () => {
    const cellId = (await getClient(product.clientId))?.cellId ?? null;
    return { rows: await builtInCell(product.id, cellId, CELL_KEPT_RELEASES), cellId };
  };
  return {
    base: async () => {
      const r = await sh("git", ["merge-base", head, await mainNow()], { cwd: await gitDir });
      return r.ok && /^[0-9a-f]{40}$/.test(r.out.trim()) ? r.out.trim() : null;
    },
    row: (sha) => releaseBuildOf(product.id, sha),
    built: async () => (await keptNow()).rows,
    carried: async (sha) => (await sh("git", ["merge-base", "--is-ancestor", sha, await mainNow()], { cwd: await gitDir })).ok,
    cellId: async () => (await getClient(product.clientId))?.cellId ?? null,
    kept: async () => {
      const { rows, cellId } = await keptNow();
      return keptReleases(rows, cellId);
    },
    inputs: (rev) => {
      if (!inputs.has(rev)) inputs.set(rev, gitDir.then((dir) => copyImageInputs(dir, rev)));
      return inputs.get(rev)!;
    },
  };
}

/** A release's default toolchain as the `${install.cells-toolchain-*}` values a copy's slim cell is given (AFK-4392), in place of the installation's. */
export function toolchainValues(t: ReleaseToolchain): Record<string, string> {
  return { "cells-toolchain-image": t.image, "cells-toolchain-uid": String(t.uid), "cells-toolchain-gid": String(t.gid), "cells-toolchain-path": t.path };
}

/* ---------- one deploy ---------- */

/**
 * Refuses a copy whose release the train has dropped from its cell's Zot
 * (AFK-10721), whose pods could no longer pull what the copy takes from it.
 * The train drops every row of a commit together, so any built row marked
 * dropped says so.
 */
async function releaseStillKept(productId: string, sha: string): Promise<void> {
  if (!(await releaseAttempts(productId, sha)).some((r) => r.state === "built" && r.droppedAt)) return;
  throw new DeployError(`afk ${sha.slice(0, 7)}'s release was dropped from its cell's Zot while this copy deployed, so its pods can't pull what the copy takes from it: ask for the copy again, which takes from a release its cell keeps`);
}

/**
 * What one deploy asks its cell to install, the copy's default toolchain
 * included (AFK-11168): added to the row by id before the ask, whatever the
 * row names by then, and in place of the older sets once the install
 * returns, so the cell's Zot keeps whatever its pods may run.
 */
function installRecord(rowId: string, sha: string, release: string | null, toolchain: string | undefined) {
  const deploy = randomUUID();
  const set = (images: Record<string, string>): EnvironmentInstall => ({ deploy, sha, release, images: { ...images, ...(toolchain ? { default: toolchain } : {}) } });
  return {
    installing: (images: Record<string, string>) => addEnvironmentInstall(rowId, set(images)),
    settled: (images: Record<string, string>) => settleEnvironmentInstall(rowId, set(images)),
  };
}

/**
 * One deploy of the commit its row names. It writes the row only while the row
 * still names that commit (AFK-7942): a later request re-aims the row at once
 * and queues behind this deploy, which runs on to its end in the cell and
 * leaves the row, its steps and its end, to the deploy queued behind it.
 */
async function deployOnce(product: Product, env: EnvironmentName, rec: ProductEnvironment): Promise<void> {
  const log: string[] = [];
  const onlyAt = rec.sha!;
  // The release a copy takes from, as an `afk copy images:` line, which `heldInZot` reads off a deploying row so the train's drop keeps it (AFK-10721):
  // written last on every write while the copy deploys, since the build's output pushes anything earlier out of the stored tail, until the deploy's own line takes its place.
  let hold: string | null = null;
  const stored = () => tail([...log, ...(hold ? [hold] : [])].join("\n"));
  const step = async (s: string) => {
    log.push(`▶ ${s}`);
    await updateEnvironment(rec.id, { step: s, output: stored() }, { onlyAt });
    nudge();
  };
  const superseded = (how: string) =>
    serverLog.info("environments", `${product.slug} ${env} ${how} ${onlyAt.slice(0, 7)}, but a later request had re-aimed it, so its row is left to the deploy queued behind it`);
  try {
    const declared = await declaredEnvironment(product);
    if (!declared) throw new DeployError(`${product.name} declares no environment (.afk/environment.yaml)`);
    if (!declared.spec) throw new DeployError(`.afk/environment.yaml in ${declared.repo.name}: ${declared.error}`);
    const spec = declared.spec;
    if (spec.kind !== "cluster") throw new DeployError(`${product.name}'s environment is a process on the Mac, not the cluster`);
    const { chartRepo } = reposFor(product, spec, declared.repo);
    const sha = rec.sha!;
    const place = await placeOfClientNow(product.clientId);
    if (place.kind === "none") throw new DeployError(`${product.name}'s environments run nowhere: ${place.why}`);
    const names = environmentNames(product, env)!;

    await step(`deploying ${sha.slice(0, 7)} in its cell, as ${names.host}`);
    const count = Number((await must(sh("git", ["rev-list", "--count", sha], { cwd: await gitDirOf(product, declared.repo) }), "counting commits")).trim()) || 0;
    const chart = chartRepo ? { repo: chartRepo, sha: await mainOf(product, chartRepo) } : null;
    let prebuilt: Record<string, BuiltImage> | undefined;
    let install: Record<string, string> | undefined;
    let answer: ImagesAnswer | null = null;
    if (isCopy(env) && runsRelease(product, declared.repo, env, spec)) {
      const world = takeWorld(product, declared.repo, sha);
      const ownRelease = await releaseForCopy(product, sha);
      // Only while the cell's Zot keeps it, as for a branch's (AFK-4395).
      const keeps = !("why" in ownRelease) && (await world.kept()).has(ownRelease.sha);
      const taken = "why" in ownRelease || keeps ? ownRelease : { why: `afk ${ownRelease.sha.slice(0, 7)}'s release is no longer kept in its cell's Zot` };
      if (!("why" in taken)) {
        prebuilt = Object.fromEntries(Object.entries(taken.images).filter(([n]) => (COPY_IMAGES as readonly string[]).includes(n)));
        // A commit that changes only docs/store/ runs the release that carries it (AFK-6172).
        const carried = taken.sha === sha ? "" : `, which carries it: ${sha.slice(0, 7)} changes only docs/store/ past it`;
        answer = { built: {}, taken: {}, release: { sha: taken.sha, chosen: "commit" } };
        log.push(`runs afk ${taken.sha.slice(0, 7)}'s release${carried}, building nothing: ${Object.values(prebuilt).map((i) => i.ref).join(", ")}`);
        install = toolchainValues(taken.toolchain);
        log.push(`its slim cell's sessions run ${taken.toolchain.image} as ${taken.toolchain.uid}:${taken.toolchain.gid}`);
      } else {
        // A branch's head has no release: it takes what a built release leaves the same (AFK-4395).
        const from = await releaseToTakeFrom(sha, world);
        if (!from) {
          answer = { built: {}, taken: {} };
          log.push(`builds its own images: ${taken.why}, and no built release main carries has any of its images the same`);
        } else {
          const declaredNames = new Set(spec.images.map((i) => i.name));
          prebuilt = Object.fromEntries(Object.entries(from.taken).filter(([n]) => declaredNames.has(n)));
          if (from.toolchain) install = toolchainValues(from.toolchain);
          const short = from.release.sha.slice(0, 7);
          answer = { built: {}, taken: {}, release: { sha: from.release.sha, chosen: from.chosen } };
          const neither = from.notTaken.default ? { default: `${from.notTaken.default}, so its slim cell runs the installation's toolchain and this copy doesn't prove the branch's default` } : null;
          if (neither) answer.neither = neither;
          log.push(
            `takes ${Object.keys(from.taken).join(" and ") || "nothing"} from afk ${short}'s release, ${from.chosen === "base" ? "built at the branch's base" : "which main carries"}: ${Object.values(from.taken).map((i) => i.ref).join(", ")}`,
            ...Object.entries(from.notTaken).map(([n, why]) => `${n}: ${why}`),
          );
        }
      }
    }
    if (answer?.release) {
      const release = answer.release;
      // Shown while a round of the train between builds runs ahead of this step (AFK-10747).
      await step(`keeping afk ${release.sha.slice(0, 7)}'s release in its cell's Zot`);
      const toolchain = install?.["cells-toolchain-image"];
      hold = takenLine({ ...answer, taken: { ...Object.fromEntries(Object.entries(prebuilt ?? {}).map(([n, i]) => [n, i.ref])), ...(toolchain ? { default: toolchain } : {}) } });
      // In the train's turn, so no round reads the holds before this write and then takes the tag off or drops the release after it.
      const kept = await inReleaseTurn(async () => {
        await updateEnvironment(rec.id, { output: stored() }, { onlyAt });
        // Tagged `_held-` while held, so Zot's retention can't take it once newer builds pass it (AFK-10747).
        const line = await keepTaken(product, release.sha);
        // A drop that read the holds before this write fails the copy now, not after its build.
        await releaseStillKept(product.id, release.sha);
        return line;
      });
      if (kept) log.push(kept);
    }
    // Ended while it got this far (AFK-10922): nothing is in its cell yet, so nothing goes there.
    await mustStand(product, env, rec);
    const record = installRecord(rec.id, sha, answer?.release?.sha ?? null, install?.["cells-toolchain-image"]);
    const images = await deployInCell({ product, env, spec, names, fileRepo: declared.repo, sha, count, chart, step, log, gitDir: await gitDirsOf(product), runId: rec.id, prebuilt, install, installing: record.installing });
    await record.settled(images);
    if (answer?.release) await releaseStillKept(product.id, answer.release.sha);
    await updateEnvironment(rec.id, { images }, { onlyAt });
    if (answer) {
      // What the copy runs, as the tools' answers name it (AFK-4395): last, so the output's tail keeps it.
      const toolchain = install?.["cells-toolchain-image"];
      const all = { ...images, ...(toolchain ? { default: toolchain } : {}) };
      for (const [n, ref] of Object.entries(all)) (prebuilt?.[n] || (n === "default" && toolchain) ? answer.taken : answer.built)[n] = ref;
      log.push(takenLine(answer));
    }
    log.push(`✓ ${env} runs ${sha.slice(0, 7)} at ${names.host}`);
    if (await updateEnvironment(rec.id, { state: "deployed", output: tail(log.join("\n")) }, { onlyAt })) serverLog.info("environments", `${product.slug} ${env} deployed ${sha.slice(0, 7)} in its cell`);
    else superseded("deployed");
  } catch (e) {
    const err = e as DeployError;
    log.push(`${err.output ?? ""}`.trim(), `✗ ${err.message}`);
    // A task the cell's agent lost judged nothing (AFK-1210), as a deploy afk restarted under didn't (AFK-2013).
    if (await updateEnvironment(rec.id, { state: isLostTask(e) ? "interrupted" : "failed", output: tail(log.filter(Boolean).join("\n")) }, { onlyAt })) serverLog.warn("environments", `${product.slug} ${env} failed: ${err.message}`);
    else superseded(`failed (${err.message}) at`);
  } finally {
    await takeDownEnded(product, env, rec);
    nudge();
  }
}

/** Fails the deploy where the row it runs for is gone: an end removes it (`removeEnvironmentNow`). */
async function mustStand(product: Product, env: EnvironmentName, rec: ProductEnvironment): Promise<void> {
  if ((await getEnvironment(product.id, env))?.id !== rec.id) throw new DeployError(`${env} was ended while it deployed`);
}

/**
 * An environment ended while it deployed (AFK-10922): the end removed its row
 * and its namespace, but an install already under way in its cell carried on
 * and made the namespace again, which no clock ends without a row. So once the
 * deploy is over, where no row of its name stands, its namespace goes again.
 * A store that can't be read leaves it.
 */
async function takeDownEnded(product: Product, env: EnvironmentName, rec: ProductEnvironment): Promise<void> {
  const row = await getEnvironment(product.id, env).catch(() => undefined);
  if (row !== null) return;
  try {
    await takeDownEnvironment(product, env);
    serverLog.info("environments", `${product.slug} ${env} was ended while it deployed ${rec.sha?.slice(0, 7) ?? ""}, so its namespace is taken down again`);
  } catch (e) {
    serverLog.warn("environments", `${product.slug} ${env} was ended while it deployed, but its namespace wasn't taken down: ${(e as Error).message}`);
  }
}

/* ---------- asking for one ---------- */

const g = globalThis as unknown as { __afkEnvQueues?: Map<string, Promise<unknown>> };
const queues = (g.__afkEnvQueues ??= new Map());

/**
 * Environments' deploys in flight (AFK-637, AFK-1118, AFK-2013): one a
 * previous lifetime was running never finished, and is interrupted. Left
 * deploying, an ended Do's environment is never torn down.
 */
export const environmentDeploysInFlight: InFlightKind = {
  name: "environments' deploys",
  on: "both",
  takeOver: async () => ({ resumed: 0, lost: await interruptEnvironmentDeploys() }),
};

/**
 * Deploy an environment at a commit (main's head of the file's repo when
 * none is given). Recorded at once as deploying; the work runs on the
 * environment's own queue. Resolves with the row once the deploy has ended.
 *
 * A request for the commit a deploy in flight already runs shares its run.
 * One with `again` doesn't (AFK-9213): a client's move to another cell, which
 * the deploy in flight doesn't follow, since it read its cell at its start.
 * At its turn it deploys
 * however the one ahead ended, unless the row has moved to another commit or
 * been stopped.
 */
export async function deployEnvironment(
  product: Product,
  env: EnvironmentName,
  opts: { sha?: string | null; requestedBy: string; holder?: string; follows?: string; again?: boolean },
): Promise<{ queued: ProductEnvironment; done: Promise<ProductEnvironment> }> {
  refuseUnmanaged(product, "deploys an environment of it");
  const declared = await declaredEnvironment(product);
  if (!declared?.spec) throw new Error(declared ? `.afk/environment.yaml in ${declared.repo.name}: ${declared.error}` : `${product.name} declares no environment`);
  if (declared.spec.kind !== "cluster") throw new Error(`${product.name}'s environment is a process on the Mac`);
  if (!environmentsEnabled()) throw new Error("this instance of afk doesn't deploy environments (AFK_ENVIRONMENTS)");
  const sha = opts.sha ? await resolveSha(product, declared.repo, opts.sha) : await mainOf(product, declared.repo);
  await placeOfClientNow(product.clientId);
  const queued = await startEnvironmentDeploy(product.id, env, {
    namespace: environmentNames(product, env)?.namespace ?? null,
    sha,
    requestedBy: opts.requestedBy,
    holder: opts.holder,
    follows: opts.follows,
    afresh: takenDown,
  });
  nudge();
  const key = `${product.id}/${env}`;
  const done = (queues.get(key) ?? Promise.resolve())
    .catch(() => {})
    .then(async () => {
      // A later request may have overtaken this one while it queued: deploy what the row asks for now.
      let now = await getEnvironment(product.id, env);
      // The deploy ahead ended at this commit where this one must run again: the row reads deploying for it,
      // unless a stop or another commit's request took the row since.
      if (now && now.state !== "deploying" && opts.again && (await redeployEnvironment(now.id, sha))) {
        nudge();
        now = await getEnvironment(product.id, env);
      }
      if (now && now.state === "deploying" && now.sha === sha) await deployOnce((await getProduct(product.id)) ?? product, env, now);
      return (await getEnvironment(product.id, env))!;
    });
  queues.set(key, done.catch(() => {}));
  return { queued, done };
}

/** A short sha or a ref, as the full commit in the declaration's repo. */
export async function resolveSha(product: Product, repo: ProductRepo, ref: string): Promise<string> {
  for (const cwd of [bareRepoPath(product.slug, repo.name), repo.localPath]) {
    const r = await sh("git", ["rev-parse", "--verify", `${ref}^{commit}`], { cwd });
    if (r.ok && r.out) return r.out.trim();
  }
  throw new Error(`${ref} is not a commit of ${repo.name}`);
}

/* ---------- acting on one ---------- */

/** Where an environment runs, in its cell: its names there and whether it is virtual. Throws where it runs nowhere. */
async function inCell(product: Product, env: EnvironmentName): Promise<{ names: EnvironmentNames; virtual: boolean }> {
  const place = await placeOfClientNow(product.clientId);
  const names = environmentNames(product, env);
  if (!names) throw new Error(`${product.name}'s environments run nowhere: ${place.kind === "none" ? place.why : ""}`);
  const d = await declaredEnvironment(product);
  return { names, virtual: d?.spec?.kind === "cluster" && d.spec.virtual };
}

/**
 * Take an environment down for good, and forget it: a Do's own once its
 * landing lands (AFK-814). Its namespace goes, and with it everything in it.
 */
export async function removeEnvironmentNow(product: Product, env: EnvironmentName): Promise<void> {
  const row = await takeDownEnvironment(product, env);
  if (row) await removeEnvironment(row.id);
  nudge();
}

/**
 * Its namespace gone, and everything in it, but its row kept: what a stuck
 * environment is left as (AFK-4808, `stuck-sweep.ts`), so its Do still reads why.
 * The row as it was, or null where there was none.
 */
export async function takeDownEnvironment(product: Product, env: EnvironmentName): Promise<ProductEnvironment | null> {
  const row = await getEnvironment(product.id, env);
  const cell = await inCell(product, env).catch(() => null);
  if (cell) await actInCell(cell.names, product, env, "env-remove");
  // A Do's environment's gateway tokens name its record (AFK-1562): none outlives it.
  if (row && cell && unreviewedEnvironment(env)) await revokeGatewayTokens(row.id);
  return row;
}

/** One command in a workload of it (AFK-4977), as its deployer: whose environment it is, the caller has checked. */
export async function execInEnvironment(
  product: Product,
  env: EnvironmentName,
  run: { workload: string; container: string | null; command: string[]; limitMs: number },
): Promise<EnvExecResult> {
  const cell = await inCell(product, env);
  return execInCell(cell.names, product, env, { ...run, virtual: cell.virtual });
}

/** Its pods' logs (AFK-13434), as its cell's agent reads them: whose environment it is, the caller has checked. */
export async function environmentLogs(
  product: Product,
  env: EnvironmentName,
  ask: { pod?: string; sinceSeconds: number; tailLines: number },
): Promise<Record<string, unknown>> {
  const cell = await inCell(product, env);
  return actInCell(cell.names, product, env, "env-logs", { ...ask, virtual: cell.virtual });
}

/** Values into one Secret of a Do's own copy, in its cell (AFK-7610). */
export async function putSecretInEnvironment(
  product: Product,
  env: EnvironmentName,
  put: Omit<EnvSecretArgs, "clientId" | "product" | "env" | "virtual">,
): Promise<EnvSecretResult> {
  const cell = await inCell(product, env);
  return secretInCell(cell.names, product, env, { ...put, virtual: cell.virtual });
}

/**
 * Each of its pods that can't come up by itself (AFK-4808), as its cell's
 * agent reads them: an image that won't pull, a container that keeps
 * crashing; and how many Deployments and StatefulSets it still runs
 * (AFK-13556). Null where it can't be said: an environment in no cell, which
 * holds no cell's room, or a cell that couldn't be asked; each field null
 * where an agent older than it sent none.
 */
export async function environmentStatus(product: Product, env: EnvironmentName): Promise<EnvironmentStatus | null> {
  const cell = await inCell(product, env).catch(() => null);
  if (!cell) return null;
  const r = await actInCell(cell.names, product, env, "env-status", { virtual: cell.virtual }).catch(() => null);
  return r ? readStatus(r) : null;
}

/** How long a cell's report of an environment stands before a read asks again. */
const CELL_REPORT_MS = 20_000;

const g3 = globalThis as unknown as { __afkCellReports?: Map<string, { at: number; report: Record<string, string> | null }> };
const cellReports = (g3.__afkCellReports ??= new Map());

/**
 * What an environment in a cell says of itself (AFK-1368): its
 * `afk-environment-report` ConfigMap's data, read by the cell's agent, held
 * for {@link CELL_REPORT_MS}. Null where it has written none, or
 * isn't in a cell; throws where the cell couldn't be asked, an agent older
 * than afk-cell 0.1.52 included.
 */
export async function environmentReport(product: Product, env: EnvironmentName): Promise<Record<string, string> | null> {
  const cell = await inCell(product, env);
  if (!cell) return null;
  const key = `${product.id}/${env}`;
  const hit = cellReports.get(key);
  if (hit && Date.now() - hit.at < CELL_REPORT_MS) return hit.report;
  const r = await actInCell(cell.names, product, env, "env-report", { virtual: cell.virtual });
  const report = (r.report as Record<string, string> | null) ?? null;
  cellReports.set(key, { at: Date.now(), report });
  return report;
}

/** Every environment row of a product. */
export function environmentsOf(productId: string): Promise<ProductEnvironment[]> {
  return listEnvironments(productId);
}
