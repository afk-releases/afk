import { execFile } from "node:child_process";
import { tmpdir } from "node:os";
import { CHILD_OUTPUT_BYTES, rethrowNamed } from "../child-output";
import { existsSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { parse as parseYaml } from "yaml";
import { getCell } from "../store/bound/cells";
import { getClient } from "../store/bound/clients";
import { finishImageBuild, getImage, imageAttempts, imageOfInputs, interruptImageBuilds, latestImage, startImageBuild } from "../store/bound/images";
import { listProducts } from "../store/bound/products";
import type { InFlightKind } from "../takeover-types";
import type { AgentImage } from "../domain/delivery-chains";
import type { Product } from "../domain/products";
import type { CellSetup } from "../preambles";
import { bareRepoPath } from "../git-remote";
import { inputsOf } from "../agent-images/build";
import { composeFilesOf, DEFAULT_CONFIG_PATH, dockerfileSources, parseJsonc, type ServiceSpec, type ToolchainSpec } from "../agent-images/devcontainer";
import { offerTree, runGateway, withdrawTree } from "./checks";
import { failureLine, mayRetry } from "./build-failures";
import { askCell, awaitGatewayRoute } from "./ask";
import { cellSandbox } from "./sandbox";
import { BUILDKIT_WAIT_MS, type SidecarArgs, type ToolchainBuildArgs } from "./types";
import { log } from "../log";
import { mainRefOf } from "../main-ref";
import { OUTPUT_TAIL } from "../output-tail";

const exec = promisify(execFile);

/**
 * Products' toolchains in their clients' cells (AFK-1070), the hub's side.
 * AFK-641 built each product's toolchain on the M5, from the devcontainer.json
 * of the repo the product flags (`product_repos.toolchain`); on a hub, the
 * cell that serves the product's client builds it, and its sessions run on it.
 *
 * - **What is built.** The inputs at main of the toolchain repo, on afk's
 *   remote: the devcontainer.json's folder, the Compose files it names, and
 *   what every Dockerfile they build reads, hashed by git's own object ids as
 *   AFK-641's are, and keyed to the cell and the UTC day (AFK-10753). A build
 *   with the same inputs is never made twice; a landing that changes none of
 *   them builds nothing, and the day's first sweep builds each toolchain
 *   again, so a Dockerfile step keyed to `${localEnv:AFK_APT_DAY}`, which the
 *   builder sets to that day, takes Debian's fixes within a day.
 *   Inputs that failed are tried again after a back-off that doubles with
 *   each failure in a row, and the ops manager is woken at the third
 *   (`build-failures.ts`, AFK-2140).
 * - **How.** A `toolchain-build` task: the hub offers the cell the commit's
 *   tree, and the cell's agent runs the builder image (`images/builder/`) as a
 *   pod in the client's builds namespace. It answers with the digest, what
 *   afk reads from the devcontainer.json, the image's user and PATH and
 *   whether it has musl's loader, the services' images and their read-only
 *   files.
 * - **The record** is the `images` table's, as on the M5: a toolchain row
 *   named for its cell (`cell-<id>`), with all that in its detail.
 * - **When.** After a landing on the toolchain repo, by a sweep every ten
 *   minutes, and at a Do's dispatch, which waits for a build in flight so
 *   the Do runs on what main declares, unless the cell has already built
 *   main's files and only the day moved.
 */

/** Bumped when what a cell's build derives changes, so every cell's toolchain rebuilds once. */
export const CELL_BUILDER_VERSION = "2";
/** How long a build may take in its cell: room for the pool to come up, the images to pull and its turn on the BuildKit (AFK-4217). */
const BUILD_MS = 75 * 60_000 + BUILDKIT_WAIT_MS;
export const TOOLCHAIN_SWEEP_MS = 10 * 60_000;

/** The builder image a hub's cells build with, as its values name it in their Zot: `afk/builder:<tag>`. */
export function cellBuilderImage(): string | null {
  return process.env.AFK_CELL_BUILDER_IMAGE?.trim() || null;
}

/**
 * A product's toolchain row's name for a cell: a client moving cells builds
 * its toolchain there afresh. A sandboxed cell (AFK-1135) runs on x86 where
 * its pool may have been Arm, so its builds are a row of their own, and
 * turning the sandbox off finds the old row's builds again.
 */
export function cellImageName(cellId: string, sandbox: string | null | undefined = cellSandbox(cellId)): string {
  return sandbox ? `cell-${cellId}-sandboxed` : `cell-${cellId}`;
}

async function git(gitDir: string, args: string[]): Promise<string | null> {
  try {
    return (await exec("git", ["-C", gitDir, ...args], { cwd: tmpdir(), maxBuffer: CHILD_OUTPUT_BYTES, timeout: 60_000 }).catch(rethrowNamed)).stdout;
  } catch {
    return null;
  }
}

/** The repo paths a Dockerfile at `rev` reads: its COPY sources under its context, or the whole context. */
async function dockerfilePaths(gitDir: string, rev: string, dockerfile: string, context: string): Promise<string[]> {
  const text = await git(gitDir, ["show", `${rev}:${dockerfile}`]);
  const sources = text === null ? null : dockerfileSources(text);
  return [dockerfile, ...(sources ? sources.map((s) => path.normalize(path.join(/*turbopackIgnore: true*/ context, s))) : [context])];
}

const norm = (p: string) => path.normalize(p).replace(/^\.\/+/, "") || ".";

/**
 * Every repo path a toolchain build at `rev` reads, from the files alone,
 * without Compose: the config's folder, its Compose files, and each Dockerfile
 * the config or a Compose service builds, with what it copies. Null where the
 * repo has no devcontainer.json at `rev`.
 */
export async function toolchainPaths(gitDir: string, rev: string, config = DEFAULT_CONFIG_PATH): Promise<string[] | null> {
  const text = await git(gitDir, ["show", `${rev}:${config}`]);
  if (text === null) return null;
  const configDir = path.dirname(config);
  const paths = [configDir];
  let raw: Record<string, unknown> = {};
  try {
    raw = (parseJsonc(text) as Record<string, unknown>) ?? {};
  } catch {
    return paths;
  }
  const build = raw.build as { dockerfile?: string; context?: string } | undefined;
  if (build && typeof build === "object") {
    const context = norm(path.join(/*turbopackIgnore: true*/ configDir, String(build.context ?? ".")));
    paths.push(...(await dockerfilePaths(gitDir, rev, norm(path.join(/*turbopackIgnore: true*/ configDir, String(build.dockerfile ?? "Dockerfile"))), context)));
  } else if (typeof raw.dockerFile === "string") {
    const context = norm(path.join(/*turbopackIgnore: true*/ configDir, typeof raw.context === "string" ? raw.context : "."));
    paths.push(...(await dockerfilePaths(gitDir, rev, norm(path.join(/*turbopackIgnore: true*/ configDir, raw.dockerFile)), context)));
  }
  const composeFiles = composeFilesOf(text, config);
  paths.push(...composeFiles);
  // Compose resolves every file's paths against the first file's folder.
  const project = composeFiles.length > 0 ? path.dirname(composeFiles[0]) : ".";
  for (const file of composeFiles) {
    const yaml = await git(gitDir, ["show", `${rev}:${file}`]);
    let services: Record<string, { build?: unknown } | null> = {};
    try {
      services = (yaml === null ? null : (parseYaml(yaml) as { services?: typeof services } | null))?.services ?? {};
    } catch {
      services = {};
    }
    for (const svc of Object.values(services)) {
      const b = svc?.build;
      if (!b) continue;
      const context = norm(path.join(/*turbopackIgnore: true*/ project, typeof b === "string" ? b : String((b as { context?: string }).context ?? ".")));
      const dockerfile = typeof b === "string" ? "Dockerfile" : String((b as { dockerfile?: string }).dockerfile ?? "Dockerfile");
      paths.push(...(await dockerfilePaths(gitDir, rev, norm(path.join(/*turbopackIgnore: true*/ context, dockerfile)), context)));
    }
  }
  return [...new Set(paths)];
}

/** What a session in a cell runs its product on: its toolchain as the cell built it. */
export interface CellToolchain {
  /** In the cell's Zot, by digest: `products/<slug>/toolchain@sha256:…`. */
  image: string;
  uid: number;
  gid: number;
  path: string;
  /** It has musl's loader of its own (AFK-1052); a build from before the probe read it says false. */
  musl: boolean;
  spec: ToolchainSpec;
  serviceImages: Record<string, string>;
  /** Its services' read-only files, as the ConfigMap a Do's pod mounts them from; null where they have none. */
  files: { name: string; data: Record<string, string>; keys: Record<string, string> } | null;
  sha: string;
}

/** A cell's build of a product's toolchain, as the record keeps it. */
export function toolchainOf(image: AgentImage): CellToolchain | null {
  const d = image.detail as Record<string, any> | null;
  if (image.state !== "built" || !image.digest || !d?.spec || !d?.facts) return null;
  return {
    image: `${image.repository}@${image.digest}`,
    uid: Number(d.facts.uid),
    gid: Number(d.facts.gid),
    path: String(d.facts.path),
    musl: d.facts.musl === true,
    spec: d.spec as ToolchainSpec,
    serviceImages: (d.serviceImages ?? {}) as Record<string, string>,
    files: d.files ?? null,
    sha: image.sha,
  };
}

/** The newest toolchain a cell built for a product, where it has one. */
export async function cellToolchain(product: Product, cellId: string): Promise<CellToolchain | null> {
  const repo = product.repos.find((r) => r.toolchain);
  if (!repo) return null;
  const image = await latestImage({ kind: "toolchain", productId: product.id, repoName: repo.name, name: cellImageName(cellId) });
  return image ? toolchainOf(image) : null;
}

/** The files ConfigMap of a build: keys `f0`, `f1`… by source, so a key is always a ConfigMap key. */
export function filesOf(slug: string, digest: string, files: Record<string, string>): CellToolchain["files"] {
  const sources = Object.keys(files).sort();
  if (sources.length === 0) return null;
  const keys: Record<string, string> = {};
  const data: Record<string, string> = {};
  sources.forEach((s, i) => {
    keys[s] = `f${i}`;
    data[`f${i}`] = files[s];
  });
  const name = `toolchain-files-${slug}-${digest.replace(/^sha256:/, "").slice(0, 12)}`.slice(0, 56).replace(/-+$/, "");
  return { name, data, keys };
}

/**
 * A hub's toolchain builds in its cells (AFK-1070, AFK-2013), rows in
 * `images` as a Mac's builds are: one a previous lifetime was waiting on
 * never finished, so it is interrupted, and the sweep builds its inputs
 * again. A hub builds no other images, so every building row is one.
 */
export const cellToolchainsInFlight: InFlightKind = {
  name: "cells' toolchain builds",
  on: "hub",
  takeOver: async () => ({ resumed: 0, lost: await interruptImageBuilds() }),
};

/**
 * Build a product's toolchain in its client's cell, unless these inputs
 * already built, are building, or are backing off after failing (AFK-2140:
 * an hour after one failure, doubling to a day). One build per
 * product and cell at a time; a second caller waits on the first. The cell
 * is asked once its gateway carries the build's route, or after five minutes
 * of waiting for it (AFK-9982). Null where
 * the product flags no toolchain repo, its repo has no devcontainer.json at
 * main, or the hub names no builder image.
 */
export function buildInCell(product: Product, cellId: string): Promise<AgentImage | null> {
  return toolchainBuild(product, cellId).built;
}

/**
 * A build of a product's toolchain in a cell, as {@link buildInCell} starts
 * it: `built` what it built, and `behind` whether the cell's newest build
 * lacks main's files, which a Do waits for. It is false where only the day
 * moved (AFK-10753), since the newest build already runs what main declares,
 * and where nothing is due.
 */
export interface ToolchainBuild {
  built: Promise<AgentImage | null>;
  behind: Promise<boolean>;
}

const g = globalThis as unknown as { __afkCellToolchains?: Map<string, ToolchainBuild> };
const inFlight = (g.__afkCellToolchains ??= new Map());

export function toolchainBuild(product: Product, cellId: string): ToolchainBuild {
  const key = `${product.id}/${cellId}`;
  const running = inFlight.get(key);
  if (running) return running;
  let settle!: (behind: boolean) => void;
  const behind = new Promise<boolean>((r) => (settle = r));
  const built = building(product, cellId, settle).finally(() => {
    settle(false);
    inFlight.delete(key);
  });
  const b = { built, behind };
  inFlight.set(key, b);
  return b;
}

async function building(product: Product, cellId: string, behind: (b: boolean) => void): Promise<AgentImage | null> {
  const repo = product.repos.find((r) => r.toolchain);
  const builderImage = cellBuilderImage();
  if (!repo || !builderImage) return null;
  // Until the cell has reported, which architecture it builds for isn't known here.
  if (cellSandbox(cellId) === undefined) return null;
  const gitDir = bareRepoPath(product.slug, repo.name);
  if (!existsSync(/*turbopackIgnore: true*/ gitDir)) return null;
  // Only main's commits are built: checks run unlanded code, builds never do.
  const main = await mainRefOf(gitDir);
  if (!main) return null;
  const sha = (await git(gitDir, ["rev-parse", "--verify", `${main}^{commit}`]))?.trim();
  if (!sha) return null;
  const paths = await toolchainPaths(gitDir, sha);
  if (!paths) return null;
  // The files' inputs, as every build before AFK-10753 was keyed, and those and the day, as each is now.
  const fileInputs = await inputsOf(gitDir, paths, [`cell=${cellId}`, `cell-builder=${CELL_BUILDER_VERSION}`], sha);
  const inputs = await inputsOf(gitDir, paths, [`cell=${cellId}`, `cell-builder=${CELL_BUILDER_VERSION}`, `apt-day=${toolchainDay()}`], sha);
  const imageKey = { kind: "toolchain" as const, productId: product.id, repoName: repo.name, name: cellImageName(cellId) };
  const architectures = (await getCell(cellId))?.architectures ?? [];
  const latest = await latestImage(imageKey);
  behind(lacksMain(latest, fileInputs, architectures));
  const prior = await imageOfInputs(imageKey, inputs);
  // Built for every architecture the cell reports (AFK-5532), or built again for them, its inputs unchanged.
  if (prior?.state === "built" && coversArchitectures(prior, architectures)) return prior;
  if (prior?.state === "failed" && !mayRetry(await imageAttempts(imageKey, inputs))) return prior;
  const repository = `products/${product.slug}/toolchain`;
  const rec = await startImageBuild({ ...imageKey, inputs, sha, repository });
  // Asked for once every replica carries its route, as a session's start is
  // (AFK-2972): a client newly assigned to the cell is built for at once, and
  // its first request would meet the gateway's pending answer (AFK-9982).
  const cellName = (await getCell(cellId))?.name ?? cellId;
  await awaitGatewayRoute(cellId, cellName, { client: product.clientId, product: product.id, job: "build", account: null }, Date.now(), undefined, undefined, undefined, `${product.slug}'s toolchain build`, "it builds anyway");
  const tree = offerTree(cellId, gitDir, sha, BUILD_MS);
  try {
    // Its own way out through the cell's gateway (AFK-1457), logged under its image record.
    const gateway = runGateway({ job: "build", runId: rec.id, clientId: product.clientId, productId: product.id, ttlMs: BUILD_MS });
    const args: ToolchainBuildArgs = { clientId: product.clientId, product: product.slug, sha, tree, config: DEFAULT_CONFIG_PATH, builderImage, gateway };
    log.info("cells", `building ${product.slug}'s toolchain at ${sha.slice(0, 7)} in cell ${cellId}`);
    const r = await askCell(cellId, { action: "toolchain-build", args }, BUILD_MS);
    const digest = String(r.digest ?? "");
    if (!/^sha256:[0-9a-f]{64}$/.test(digest)) throw Object.assign(new Error("the cell named no digest"), { output: String(r.output ?? "") });
    const serviceImages = (r.serviceImages ?? {}) as Record<string, string>;
    for (const [name, ref] of Object.entries(serviceImages)) {
      if (ref.startsWith("products/") && !ref.startsWith(`${repository}/`)) throw new Error(`${name}'s image ${ref} is not under ${repository}`);
    }
    const platforms = Array.isArray(r.platforms) ? (r.platforms as unknown[]).filter((a): a is string => a === "amd64" || a === "arm64") : [];
    const detail = {
      cell: cellId,
      commit: sha,
      fileInputs,
      ...(platforms.length > 0 ? { platforms } : {}),
      spec: r.spec,
      facts: r.facts,
      serviceImages,
      files: filesOf(product.slug, digest, (r.files ?? {}) as Record<string, string>),
    };
    await finishImageBuild(rec.id, { state: "built", digest, detail, output: String(r.output ?? "").slice(-OUTPUT_TAIL) });
    log.info("cells", `built ${repository}@${digest} in cell ${cellId}`);
  } catch (e) {
    const err = e as Error & { output?: string };
    await finishImageBuild(rec.id, { state: "failed", output: `${err.output ?? ""}\n[afk] ${err.message}`.slice(-OUTPUT_TAIL) });
    log.warn("cells", `${product.slug}'s toolchain did not build in cell ${cellId}: ${failureLine(err.message, err.output)}`);
  } finally {
    withdrawTree(tree);
  }
  return getImage(rec.id);
}

/** The UTC day a toolchain's inputs name, as `YYYY-MM-DD`: the day the builder names in AFK_APT_DAY, as the release train's `aptDay` names its own. */
export function toolchainDay(now = new Date()): string {
  return now.toISOString().slice(0, 10);
}

/** Whether a cell's newest build lacks main's files or an architecture the cell reports, so a Do waits for the next (AFK-10753). */
function lacksMain(latest: AgentImage | null, fileInputs: string, architectures: string[]): boolean {
  return !latest || filesOfBuild(latest) !== fileInputs || !coversArchitectures(latest, architectures);
}

/** The files' inputs a build was made from: kept in its detail since AFK-10753, and its inputs before, when they were the files' alone. */
function filesOfBuild(image: Pick<AgentImage, "inputs" | "detail">): string {
  const kept = (image.detail as { fileInputs?: unknown } | null)?.fileInputs;
  return typeof kept === "string" ? kept : image.inputs;
}

/**
 * Whether a built toolchain runs on each architecture its cell reports
 * (AFK-5532). A cell naming the pool its sessions move to reports that
 * pool's architecture beside its own, and every toolchain is then built
 * again as one image for both, so the move itself rebuilds nothing. A build
 * from before platforms were kept was for its cell's one architecture, so
 * it covers a cell that reports no more than one.
 */
export function coversArchitectures(image: Pick<AgentImage, "detail">, architectures: string[]): boolean {
  const built = (image.detail as { platforms?: unknown } | null)?.platforms;
  if (!Array.isArray(built)) return architectures.length <= 1;
  return architectures.every((a) => built.includes(a));
}

/** The cell a product's client is served by, where it is served by one. */
export async function cellOfProduct(product: Product): Promise<string | null> {
  return (await getClient(product.clientId))?.cellId ?? null;
}

/** One sweep: each active product with a toolchain repo, in the cell that serves its client. */
export async function cellToolchainsTick(ready: (cellId: string) => boolean): Promise<void> {
  if (!cellBuilderImage()) return;
  for (const product of await listProducts("active")) {
    if (!product.repos.some((r) => r.toolchain)) continue;
    const cellId = await cellOfProduct(product);
    if (!cellId || !ready(cellId)) continue;
    await buildInCell(product, cellId).catch((e) => log.warn("cells", `${product.slug}'s toolchain`, e));
  }
}

// ---------------------------------------------------------------------------
// A Do's services, carved from its size.

const MiB = 1024 ** 2;
/**
 * What a service gets where its Compose file names no `mem_limit`, which is
 * the product's own value to set. No Do in Dev Squad's cell ran a service in
 * the 60 days to 24 Nov 2026 (`resource_use.sidecar_peaks`, AFK-8998), so
 * no reading yet works this out: each service's peak is kept as it runs
 * (`sidecarPeaks`), and is what would. A service past it is killed for
 * memory and started again in its pod, and the session's record keeps the
 * kill (`recordCellOomKills`), which tells the Do of a service's first kill
 * (AFK-9965).
 */
export const SIDECAR_MEMORY = 768 * MiB;
/**
 * What a Do's own session keeps at least, beside its services. Do lives in
 * Dev Squad's cell in the 30 days to 24 Nov 2026 peaked at 418 MiB at the
 * median and 3.3 GiB at the 75th percentile (`resource_use`, AFK-8998): the
 * floor keeps a median session four times over, and one that can't keep it
 * runs without its services, told why (`refused`), rather than short.
 */
export const SESSION_FLOOR = 2048 * MiB;
/**
 * What each sidecar asks of CPU, in millicores, as the cell agent writes it
 * (`sidecars` in `cell-agent/templates.mts`, whose pod `cell-agent/toolchains.test.ts`
 * pins to this). A Do's request is carved for them as its memory is
 * (AFK-13336), so a pod clamped at its node's CPU still fits it.
 */
export const SIDECAR_MILLIS = 50;
/**
 * The least a sidecar is given, as the cell agent floors it (`sidecars` in
 * `cell-agent/templates.mts`, which pins its copy to this one's type).
 * Carving less than that would make the pod ask more than admission counted,
 * and a quota filled to the byte refuses it (AFK-1291). 64 MiB is a floor
 * for a `mem_limit` written too low to start a process in, not a size.
 */
export const SIDECAR_FLOOR = 67_108_864;

/**
 * A Do's Compose services as its pod's sidecars (AFK-1070): each one's memory
 * its `mem_limit`, else {@link SIDECAR_MEMORY}, but never under
 * {@link SIDECAR_FLOOR}, taken out of the Do's own
 * size, so the pod's total is the size admission counted. Where that would
 * leave the session under {@link SESSION_FLOOR}, it runs without them, and
 * `refused` says why.
 */
export function sidecarsFor(t: CellToolchain, memoryBytes: number): { services: SidecarArgs[]; sessionBytes: number; refused: string | null } {
  const services = t.spec.services.map((s: ServiceSpec): SidecarArgs => ({
    name: s.name,
    image: t.serviceImages[s.name] ?? s.image ?? "",
    command: s.command,
    entrypoint: s.entrypoint,
    env: s.env,
    ports: s.ports,
    aliases: s.aliases,
    health: s.health,
    user: s.user,
    workingDir: s.workingDir,
    files: s.files.map((f) => ({ key: t.files?.keys[f.source] ?? "", target: f.target })).filter((f) => f.key),
    scratch: s.scratch,
    memoryBytes: Math.max(SIDECAR_FLOOR, Math.floor(s.memoryBytes ?? SIDECAR_MEMORY)),
  })).filter((s) => s.image);
  const taken = services.reduce((n, s) => n + s.memoryBytes, 0);
  if (services.length > 0 && memoryBytes - taken < SESSION_FLOOR) {
    return {
      services: [],
      sessionBytes: memoryBytes,
      refused: `its services (${services.map((s) => s.name).join(", ")}) need ${Math.round(taken / MiB)} MiB, which would leave the session under ${SESSION_FLOOR / MiB} MiB of its ${Math.round(memoryBytes / MiB)}`,
    };
  }
  return { services, sessionBytes: memoryBytes - taken, refused: null };
}

/** The lifecycle commands a session runs in its clone of its toolchain repo (AFK-4626), in devcontainer order. */
export function lifecycleOf(spec: ToolchainSpec): { create: string[]; start: string[] } {
  const flat = (c: unknown): string[] => {
    if (c === undefined || c === null) return [];
    if (typeof c === "string") return [c];
    if (Array.isArray(c)) return [c.map((a) => `'${String(a).replace(/'/g, `'\\''`)}'`).join(" ")];
    if (typeof c === "object") return Object.values(c as Record<string, unknown>).flatMap(flat);
    return [];
  };
  const l = spec.lifecycle ?? {};
  return { create: [...flat(l.onCreateCommand), ...flat(l.updateContentCommand), ...flat(l.postCreateCommand)], start: flat(l.postStartCommand) };
}

/**
 * The setup a session of this product runs in its own clone (AFK-4626), from
 * the newest build of its toolchain in the cell that serves its client: null
 * where it names no toolchain repo, or nothing has built it there yet.
 */
export async function cellSetupOf(product: Product): Promise<CellSetup | null> {
  const repo = product.repos.find((r) => r.toolchain);
  const cellId = repo ? await cellOfProduct(product) : null;
  const built = cellId ? await cellToolchain(product, cellId) : null;
  return repo && built ? { repo: repo.name, ...lifecycleOf(built.spec) } : null;
}
