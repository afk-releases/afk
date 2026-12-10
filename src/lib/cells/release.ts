import { execFile } from "node:child_process";
import { tmpdir } from "node:os";
import { CHILD_OUTPUT_BYTES } from "../child-output";
import { existsSync } from "node:fs";
import { promisify } from "node:util";
import type { ProductEnvironment } from "../domain/releases";
import type { ClockSpec } from "../clock";
import { getCell } from "../store/bound/cells";
import { getClient } from "../store/bound/clients";
import { getProduct, listProducts } from "../store/bound/products";
import { listDeliveryTargets } from "../store/bound/deliveries";
import { listEnvironments } from "../store/bound/environments";
import { dropPlanRows, dropReleaseBuilds, finishReleaseBuild, listReleaseBuilds, releaseAttempts, releaseBuildOf, releaseBuildsBuilding, startReleaseBuild } from "../store/bound/release-builds";
import { isLostTask } from "../dial-out/mailbox";
import type { InFlightKind } from "../takeover-types";
import type { ReleaseBuild } from "../domain/delivery-chains";
import type { Product, ProductRepo } from "../domain/products";
import { bareRepoPath } from "../git-remote";
import { onHub } from "../hub";
import { isPlatformProduct } from "../history/reach";
import { type BuildAttempt, failureLine, mayRetry, retryWaitMs } from "./build-failures";
import { CHART_PATH, compareVersions, stampedTree } from "./chart-version";
import { openBaoSigning, signRelease, type SignedRelease } from "../release-signing";
import { askCell } from "./ask";
import { readK3sPin, type K3sPin, type K3sPinRead } from "./k3s-pin";
import { buildInCellImages } from "./images";
import { BUILDKIT_WAIT_MS, type BuiltImage, type ImageBuildArgs, type ReleaseDropArgs, type ReleaseKeepArgs } from "./types";
import { log } from "../log";
import { tailKeepingPeaks } from "../build-memory";
import { runsItsImages } from "../environments/taken-down";
import { CELL_KEPT_RELEASES, readTakenLine, rowImage, rowToolchain, type ReleaseToolchain } from "../environments/taken-images";
import { docsOnlyPast, isAncestor } from "../delivery/verdicts";
import { releaseJsonPath } from "../delivery/release-json";
import { OUTPUT_TAIL } from "../output-tail";
import { landedIncidents } from "../store/bound/landings";

const exec = promisify(execFile);

/**
 * afk's release train on a hub, its first half (AFK-638, H12 of AFK-805's
 * plan): after every landing on afk's own repo, the cell that serves afk's
 * client builds the release from the landed commit with its BuildKit, into
 * its own Zot under `release/`:
 *
 * - `hub`, afk's server, from `images/hub/` for the hub's own nodes;
 * - `runner`, `default`, `builder` and `shell`, the platform images every
 *   cell and the hub's shells run, for arm64 and amd64 (a cell on OVH has
 *   no Arm nodes), as `deploy/cell/platform-images.sh` built them by hand;
 * - `agent`, the cell agent's own image from `cell-agent/` (AFK-4677), for
 *   both, which the agent packaging the chart stamps into it where the
 *   chart names it and the agent says it stamps;
 * - the cell chart, packaged from a tree whose Chart.yaml carries the
 *   version stamped at the commit (AFK-2563, `chart-version.ts`).
 *
 * One build at a time. Landings that stack up while one runs build only the
 * newest main once it ends. A commit that changes only `docs/store/` past
 * the newest release built or building, the lander's export of the store,
 * builds nothing: that release carries it (AFK-6172, `carryingRelease`).
 * A sweep builds main's head where nothing has
 * (a hub that restarted mid-build, a cell that joined late). A hub that
 * restarted mid-build asks its cell for that build again first, and the
 * agent joins the one it still runs (AFK-5290); a build the agent lost to
 * its own restart is `interrupted` rather than failed, so the sweep builds
 * it again at once. Nothing here
 * publishes: the hub's own Zot gets a release only through a judged `hub`
 * delivery, which Install now prepares (`release-train.ts`).
 *
 * afk's integration on the hub runs the release's hub and runner rather than
 * building its own (AFK-1842), so a landing builds its commit once.
 *
 * The images are built only for afk's own product and repo, slug and name
 * `afk`, as the Mac builds the runner (`agent-images/sweep.ts`).
 */

// Its turn on the cell's BuildKit may be waited for first (AFK-4217), and its ask and gateway token allow for that wait.
const BUILD_MS = 120 * 60_000 + BUILDKIT_WAIT_MS;
const FOLLOW_MS = 10 * 60_000;
const SIGN_MS = 5 * 60_000;

/**
 * The platforms every image is built for: a cell's nodes may be Arm, as Dev
 * Squad's are, or amd64, and an installation's hub either (AFK-12417). The
 * hub's own runs `next build` once, on the builder's platform, and takes only
 * its natives and base per platform (images/hub/Dockerfile), since a Next
 * build under QEMU is hours.
 */
const PLATFORMS = ["linux/arm64", "linux/amd64"];

/**
 * What a release builds, at a commit. Held to `images/` and `deploy/cell/platform-images.sh` by a test.
 * The train builds only afk's main, which the lander's `types` has passed, so
 * the hub's `next build` skips its own copy of that check (AFK-3133).
 *
 * The hub, default, builder and shell images each end in an `apt-get upgrade` keyed to
 * `AFK_APT_DAY`, the UTC day of the build (AFK-7910): a day's first release
 * takes what Debian has shipped by then, and the rest that day reuse it. Keyed
 * to the commit, as AFK-7781 had it, every release spent minutes upgrading.
 */
export function releaseImages(sha: string, now = new Date(), k3s: K3sPin | null = null): ImageBuildArgs["images"] {
  const day = aptDay(now);
  return [
    { name: "hub", dockerfile: "images/hub/Dockerfile", context: ".", target: "hub", args: { AFK_BUILD_VERSION: sha.slice(0, 12), AFK_BUILD_COMMIT: sha, AFK_BUILD_SKIP_TYPES: "1", AFK_APT_DAY: day }, platforms: PLATFORMS },
    { name: "runner", dockerfile: "images/runner/Dockerfile", context: ".", target: null, args: {}, platforms: PLATFORMS },
    { name: "default", dockerfile: "images/default/Dockerfile", context: "images/default", target: null, args: { AFK_APT_DAY: day }, platforms: PLATFORMS },
    { name: "builder", dockerfile: "images/builder/Dockerfile", context: ".", target: null, args: { AFK_APT_DAY: day }, platforms: PLATFORMS },
    { name: "shell", dockerfile: "images/shell/Dockerfile", context: ".", target: null, args: { AFK_APT_DAY: day }, platforms: PLATFORMS },
    // From its own directory alone, which afk-cell's version counts, so every change to it moves the chart (AFK-4677).
    { name: "agent", dockerfile: "cell-agent/Dockerfile", context: "cell-agent", target: null, args: {}, platforms: PLATFORMS },
    ...(k3s ? [k3sUpgradeImage(k3s)] : []),
  ];
}

/**
 * The k3s upgrade image (AFK-13696), where the release target's afk-deploy
 * pins k3s (`readK3sPin`): the pinned binary, fetched and refused unless its
 * sha256 is the pin's, for each platform the pin gives a sha256.
 */
export function k3sUpgradeImage(pin: K3sPin): ImageBuildArgs["images"][number] {
  return {
    name: "k3s-upgrade",
    dockerfile: "images/k3s-upgrade/Dockerfile",
    context: ".",
    target: null,
    args: { K3S_VERSION: pin.version, K3S_SHA256_AMD64: pin.sha256.amd64 ?? "", K3S_SHA256_ARM64: pin.sha256.arm64 ?? "" },
    platforms: PLATFORMS.filter((p) => !!pin.sha256[p.slice("linux/".length) as keyof K3sPin["sha256"]]),
  };
}

/** The pin a release builds its k3s upgrade image from, or none, and the line its output says it in. */
async function k3sFor(product: Product, read: ReleaseBuildWorld["k3s"]): Promise<{ pin: K3sPin | null; lines: string[] }> {
  let r: K3sPinRead | null;
  try {
    r = read ? await read(product) : null;
  } catch (e) {
    return { pin: null, lines: [`✗ k3s-upgrade: the k3s pin couldn't be read, so none is built: ${(e as Error).message.split("\n")[0]}`] };
  }
  if (!r) return { pin: null, lines: [] };
  if ("why" in r) return { pin: null, lines: [`✗ k3s-upgrade: ${r.file}${r.commit ? ` at ${r.commit.slice(0, 12)}` : ""} pins nothing to build: ${r.why}`] };
  return { pin: r.pin, lines: [`k3s-upgrade: k3s ${r.pin.version} as ${r.file} pins it at ${r.commit.slice(0, 12)}`] };
}

/** The UTC day an image's `apt-get upgrade` is keyed to, as `YYYY-MM-DD`. */
export function aptDay(now: Date): string {
  return now.toISOString().slice(0, 10);
}

/** Whether a repo is afk's own, whose landings build a release. */
export function isAfkOwn(product: Pick<Product, "slug">, repo: Pick<ProductRepo, "name">): boolean {
  return isPlatformProduct(product) && repo.name === "afk";
}

/** The first afk-cell whose agent takes `image-build`. */
export const IMAGE_BUILD_CHART = "0.1.26";

/** Whether a cell's chart is at least `min`; false where it hasn't said. */
export function chartAtLeast(version: string | null | undefined, min: string): boolean {
  return !!version && compareVersions(version, min) >= 0;
}

/**
 * The oldest afk-cell a hub serves at all (AFK-3358): 0.2.147, the first
 * stamped chart carrying AFK-3154 (ec5c8bb), before which an agent deletes
 * the namespaces of every client its hub doesn't name, as a restored board's
 * hub may not. Raise it with any later change an agent must carry before it
 * may be served.
 */
export const SERVED_CHART = "0.2.147";

/**
 * Why a hub refuses a cell's agent, or null where it serves it: only where
 * the hub names a chart, so a cell can upgrade to it, and the agent's is
 * below {@link SERVED_CHART}. A hub that names none (afk-integration, whose
 * slim cell runs the tier's own agent and says no chart) serves every agent.
 */
export function refusedChart(version: string | null | undefined, named: { version: string } | null): string | null {
  if (!named || chartAtLeast(version, SERVED_CHART)) return null;
  return `this hub serves afk-cell ${SERVED_CHART} or later, and this cell runs ${version ?? "a chart it doesn't name"}: it is sent nothing to do until it upgrades to ${named.version}, the chart this hub names`;
}

async function cellTakesBuilds(cellId: string): Promise<boolean> {
  return chartAtLeast((await getCell(cellId))?.chartVersion, IMAGE_BUILD_CHART);
}

interface TrainState {
  running: Promise<void> | null;
  /** The newest commit asked for while a build ran. */
  next: { product: Product; repo: ProductRepo; sha: string } | null;
  /** Builds a previous lifetime left running, asked of their cell again before anything new (AFK-5290). */
  resume?: { product: Product; repo: ProductRepo; row: ReleaseBuild }[];
  /** The products whose {@link releaseRound} the clock asked for, each run once nothing builds (AFK-10747). */
  rounds?: Map<string, Product>;
}

const g = globalThis as unknown as { __afkReleaseTrain?: TrainState };
const train: TrainState = (g.__afkReleaseTrain ??= { running: null, next: null });

/**
 * The chart names exactly the image this build made, at the commit's tag, where the build asked for one (AFK-4677), and none where it
 * didn't: any other fails the build, and so does a chart that names none where one was asked, since it renders no agent (AFK-7337).
 */
export function checkStamp(chart: { agentImage?: string }, image: string | null, sha: string, images: Record<string, { digest: string }>, output: string): void {
  const stampedAs = chart.agentImage;
  if (image && stampedAs === undefined) throw new Error(`the cell's chart names no agent image, where this build asked for the ${image} image it made: its agent doesn't stamp, and a chart naming none runs no agent:\n${output}`);
  if (stampedAs !== undefined && (!image || stampedAs !== agentImageRef(image, sha, images[image]?.digest ?? ""))) throw new Error(`the cell's chart names ${stampedAs}, not the ${image ?? "no"} image this build made:\n${output}`);
}

/** The cell serving a product's client now, or null. */
export async function cellServing(product: Product): Promise<string | null> {
  return (await getClient(product.clientId))?.cellId ?? null;
}

/** What {@link buildRelease} reads and asks, a test's to give. */
export interface ReleaseBuildWorld {
  buildInCellImages: typeof buildInCellImages;
  cellOf: (p: Product) => Promise<string | null>;
  takesBuilds?: (cellId: string) => Promise<boolean>;
  stamp?: typeof stampedTree;
  sign?: (release: Pick<ReleaseBuild, "sha" | "images" | "chart">, cellId: string) => Promise<SignedRelease>;
  keep?: (cellId: string, tag: string, release: Pick<ReleaseBuild, "images" | "chart">) => Promise<string>;
  carrier?: (product: Product, repo: ProductRepo, sha: string) => Promise<ReleaseBuild | null>;
  held?: (product: Product, sha: string) => Promise<CellLost | null>;
  /** The k3s pin the upgrade image is built from (AFK-13696); absent, none is read or built. */
  k3s?: (product: Product) => Promise<K3sPinRead | null>;
}

/**
 * What a new build of `sha` answers without asking its cell: a release of
 * the commit built or building, the release that carries it (AFK-6172), or
 * nothing while its cell's run of lost builds holds it (AFK-12629), which a
 * landing's order meets here as the tick's does. Null where it goes on.
 */
async function answeredBefore(product: Product, repo: ProductRepo, sha: string, world: ReleaseBuildWorld): Promise<{ answer: ReleaseBuild | null } | null> {
  const already = await releaseBuildOf(product.id, sha);
  if (already?.state === "built" || already?.state === "building") return { answer: already };
  const carrier = already ? null : await world.carrier?.(product, repo, sha);
  if (carrier) {
    log.info("release", `afk ${sha.slice(0, 12)} changes only docs/store/ past ${carrier.sha.slice(0, 12)}, whose release carries it, so nothing is built`);
    return { answer: carrier };
  }
  return world.held && (await world.held(product, sha)) ? { answer: null } : null;
}

/**
 * The cell a build of `sha` runs in, or what it answers where none takes it
 * now: a resumed build whose client another cell serves now is interrupted,
 * and a cell whose agent predates `image-build` (a hub delivered before its
 * cells upgraded themselves) is waited for, the sweep asking again.
 */
async function cellToBuildIn(product: Product, sha: string, world: ReleaseBuildWorld, resume?: ReleaseBuild): Promise<{ cellId: string } | { answer: ReleaseBuild | null }> {
  const cellId = await world.cellOf(product);
  if (resume && cellId !== resume.cellId) {
    await finishReleaseBuild(resume.id, { state: "interrupted", output: "the hub restarted while it built, and its client is served by another cell now, so it is built again" });
    return { answer: await releaseBuildOf(product.id, sha) };
  }
  if (!cellId) {
    log.warn("release", `${product.slug} is served by no cell, so ${sha.slice(0, 7)} isn't built`);
    return { answer: null };
  }
  if (world.takesBuilds && !(await world.takesBuilds(cellId))) {
    if (resume) await finishReleaseBuild(resume.id, { state: "interrupted", output: `the hub restarted while it built, and its cell no longer runs afk-cell ${IMAGE_BUILD_CHART} or later` });
    log.info("release", `afk ${sha.slice(0, 7)} waits for its cell to run afk-cell ${IMAGE_BUILD_CHART} or later`);
    return { answer: null };
  }
  return { cellId };
}

/**
 * Build one commit's release in the cell, recording it. With `resume`, a
 * build a previous lifetime started (AFK-5290): asked of the cell with
 * `adopt` on that build's own row, so the agent joins the build it still
 * runs, or answers lost, and the row ends `interrupted`.
 */
export async function buildRelease(
  product: Product,
  repo: ProductRepo,
  sha: string,
  world: ReleaseBuildWorld = {
    buildInCellImages,
    cellOf: cellServing,
    takesBuilds: cellTakesBuilds,
    stamp: stampedTree,
    sign: signInCell,
    keep: keepInCell,
    carrier: carryingRelease,
    held: (p, s) => cellLostHold(p, s),
    k3s: readK3sPin,
  },
  resume?: ReleaseBuild,
): Promise<ReleaseBuild | null> {
  const before = resume ? null : await answeredBefore(product, repo, sha, world);
  if (before) return before.answer;
  const cell = await cellToBuildIn(product, sha, world, resume);
  if ("answer" in cell) return cell.answer;
  const cellId = cell.cellId;
  const gitDir = bareRepoPath(product.slug, repo.name);
  const row = resume ?? (await startReleaseBuild({ productId: product.id, sha, cellId }));
  log.info("release", resume ? `asking afk ${sha.slice(0, 12)}'s build of its cell again, which a previous lifetime started` : `building afk ${sha.slice(0, 12)} in its cell`);
  try {
    // The cell packages the chart from the tree it is offered, so the hub offers one already stamped.
    const stamped = await (world.stamp ?? stampedTree)(gitDir, sha);
    const image = stamped.image;
    const k3s = await k3sFor(product, world.k3s);
    const wanted = releaseImages(sha, new Date(), k3s.pin);
    const r = await world.buildInCellImages(
      cellId,
      {
        clientId: product.clientId,
        product: product.slug,
        purpose: "release",
        sha,
        gitDir,
        offer: stamped.tree,
        images: wanted,
        chart: { path: CHART_PATH, files: stamped.files, ...(image ? { image } : {}) },
        ...(resume ? { adopt: true } : {}),
      },
      BUILD_MS,
    );
    if (r.lost) {
      await finishReleaseBuild(row.id, { state: "interrupted", output: `the hub restarted while it built, and its cell's agent couldn't be asked to join it (${r.lost}), so it is built again` });
      log.info("release", `afk ${sha.slice(0, 7)}'s build wasn't held by its cell: ${r.lost}`);
      return releaseBuildOf(product.id, sha);
    }
    const images = Object.fromEntries(Object.entries(r.images).map(([name, i]) => [name, { repository: i.repository, digest: i.digest, tag: i.tag, ...(i.config ? { config: i.config } : {}) }]));
    const missing = wanted.map((i) => i.name).filter((n) => !images[n]?.digest);
    if (missing.length > 0 || !r.chart) throw new Error(`the cell built no ${[...missing, ...(r.chart ? [] : ["chart"])].join(", ")}:\n${r.output}`);
    checkStamp(r.chart, image, sha, images, r.output);
    // Signed where this hub can sign, and built unsigned, saying why, where it can't (AFK-1874).
    const signed = world.sign ? await world.sign({ sha, images, chart: r.chart }, cellId) : null;
    const built = { images: signed?.images ?? images, chart: signed?.chart ?? r.chart };
    // Kept by a tag that only a release built in full carries, so no later build's tags push it out of the cell's Zot (AFK-4096).
    const kept = world.keep ? await world.keep(cellId, builtTag(sha), built) : null;
    const output = [r.output, ...k3s.lines, ...(signed ? [`${signed.signed ? "✓" : "✗"} ${signed.note}`] : []), ...(kept ? [kept] : [])].join("\n");
    await finishReleaseBuild(row.id, { state: "built", images: built.images, chart: built.chart, output: tailKeepingPeaks(output, OUTPUT_TAIL) });
    log.info("release", `afk ${sha.slice(0, 12)} built in its cell${signed ? `, ${signed.note.split(":")[0]}` : ""}`);
    if (signed && !signed.signed) log.warn("release", `afk ${sha.slice(0, 12)} is ${signed.note}`);
  } catch (e) {
    // A build its cell's agent lost to a restart failed no step (AFK-5290): BuildKit cancelled it with the agent's connection, and the sweep builds it again.
    const lost = isLostTask(e);
    await finishReleaseBuild(row.id, { state: lost ? "interrupted" : "failed", output: tailKeepingPeaks((e as Error).message, OUTPUT_TAIL) });
    log.warn("release", `afk ${sha.slice(0, 7)} ${lost ? "was lost by its cell" : "failed to build"}: ${failureLine((e as Error).message)}`);
  }
  return releaseBuildOf(product.id, sha);
}

/**
 * A full copy's images (AFK-3161): what a release builds, at the holder's
 * commit, in the cell serving the product, and nothing more. No
 * `release_builds` row is made, nothing is signed and nothing kept by a
 * built tag, so a branch's build is never a release the train, staging or
 * production can take: only the copy that asked for it is handed its
 * digests, as the entries a hub's release.json names, and the cell's Zot
 * prunes it as any untagged build. The build pushes to the cell's
 * `release/` repositories at the commit's tag, as the agent builds a
 * release, which it does for no other purpose that packages the chart.
 */
export async function buildCopyImages(
  product: Product,
  repo: ProductRepo,
  sha: string,
  world: { buildInCellImages: typeof buildInCellImages; cellOf: (p: Product) => Promise<string | null>; stamp?: typeof stampedTree } = {
    buildInCellImages,
    cellOf: cellServing,
    stamp: stampedTree,
  },
): Promise<{ cellId: string; entries: CopyImageEntry[]; output: string }> {
  const cellId = await world.cellOf(product);
  if (!cellId) throw new Error(`${product.slug} is served by no cell, so no copy's images are built`);
  const gitDir = bareRepoPath(product.slug, repo.name);
  const stamped = await (world.stamp ?? stampedTree)(gitDir, sha);
  // Stamped as a release is, so the copy's install copies the agent's image into its cell's Zot (AFK-10081).
  const image = stamped.image;
  const r = await world.buildInCellImages(
    cellId,
    { clientId: product.clientId, product: product.slug, purpose: "release", sha, gitDir, offer: stamped.tree, images: releaseImages(sha), chart: { path: CHART_PATH, files: stamped.files, ...(image ? { image } : {}) } },
    BUILD_MS,
  );
  if (r.lost) throw new Error(`the cell lost the build: ${r.lost}`);
  const pathOf = (repository: string) => repository.split("/").slice(1).join("/");
  const missing = releaseImages(sha).map((i) => i.name).filter((n) => !r.images[n]?.digest);
  if (missing.length > 0 || !r.chart) throw new Error(`the cell built no ${[...missing, ...(r.chart ? [] : ["chart"])].join(", ")}:\n${r.output}`);
  checkStamp(r.chart, image, sha, r.images, r.output);
  const entries: CopyImageEntry[] = Object.entries(r.images).map(([name, i]) => ({ name, from: pathOf(i.repository), digest: i.digest, to: `afk/${name}`, tag: i.tag }));
  entries.push({ name: "chart", from: pathOf(r.chart.repository), digest: r.chart.manifest, to: `afk/charts/${r.chart.name}`, tag: r.chart.version, version: r.chart.version, sha256: r.chart.digest });
  return { cellId, entries, output: r.output };
}

/** One image or chart a full copy runs, as a hub's release.json names it, by name; the chart's version and package sha256 beside it. */
export interface CopyImageEntry {
  name: string;
  from: string;
  digest: string;
  to: string;
  tag: string;
  version?: string;
  sha256?: string;
}

/** How a chart names the agent's image it was stamped with (AFK-4677): in the cell's Zot under afk/, as a hub delivery copies it, by the release's tag and digest. */
export function agentImageRef(name: string, sha: string, digest: string): string {
  return `afk/${name}:${sha.slice(0, 12)}@${digest}`;
}

/** Sign a release with this hub's OpenBao, its cell attaching the signatures beside what it built. */
async function signInCell(release: Pick<ReleaseBuild, "sha" | "images" | "chart">, cellId: string): Promise<SignedRelease> {
  return signRelease(release, openBaoSigning(async (signatures) => (await askCell(cellId, { action: "release-sign", args: { signatures } }, SIGN_MS)).signatures));
}

/** The tag a release built in full is kept by in its cell's Zot (AFK-4096). */
export function builtTag(sha: string): string {
  return `_built-${sha.slice(0, 12)}`;
}

/** The tag the one release a hub has prepared is kept by, moved by each preparation (AFK-4096). */
export const PREPARED_TAG = "_prepared";

/** A release's artefacts as `release-keep` takes them: each image, and the chart by its manifest, with its signature where it is signed. */
export function keptArtefacts(release: Pick<ReleaseBuild, "images" | "chart">): ReleaseKeepArgs["artefacts"] {
  const images = Object.values(release.images).map((i) => ({ repository: i.repository, digest: i.digest, signature: i.signature ?? null }));
  const c = release.chart;
  return c ? [...images, { repository: c.repository, digest: c.manifest, signature: c.signature ?? null }] : images;
}

/**
 * Tag a release in the cell that built it, so its Zot keeps it (AFK-4096),
 * answering a line for its output. An agent that predates `release-keep`
 * keeps nothing, which the line says rather than failing the release:
 * the cell takes it once it runs a chart carrying it.
 */
export async function keepInCell(cellId: string, tag: string, release: Pick<ReleaseBuild, "images" | "chart">, ask: typeof askCell = askCell): Promise<string> {
  return keepArtefacts(cellId, tag, keptArtefacts(release), ask);
}

/** {@link keepInCell} for artefacts no release row names, such as a full copy's build (AFK-10747). */
export async function keepArtefacts(cellId: string, tag: string, artefacts: ReleaseKeepArgs["artefacts"], ask: typeof askCell = askCell): Promise<string> {
  try {
    const { kept } = await ask(cellId, { action: "release-keep", args: { tag, artefacts } }, SIGN_MS);
    return `✓ kept as ${tag} in its cell's Zot: ${kept} manifests`;
  } catch (e) {
    if (/no such task: release-keep/.test((e as Error).message)) return `✗ not kept as ${tag}: its cell's agent predates release-keep, so the cell's Zot may prune it`;
    if (/is not a tag a release is kept by/.test((e as Error).message)) return `✗ not kept as ${tag}: its cell's agent predates the tag, so the cell's Zot may prune it`;
    throw e;
  }
}

/**
 * The tag the release a rehearsal hub copies is kept by (AFK-7102): moved
 * onto the release that a target with `release.from` names in its
 * release.json at its repo's main, so neither builds after it nor a prepare
 * moving {@link PREPARED_TAG} take it from the cell's Zot before that
 * target's delivery copies it (`delivery/release-copy.ts`).
 */
export const PINNED_TAG = "_pinned";

/**
 * A file at main of one of the product's repos on this hub's remote; null
 * where main has no such file. Throws where git can't say (no repo here, no
 * main, or git failing), which {@link pinnedRead} counts as unread.
 */
export async function atMain(product: Product, repo: string, file: string): Promise<string | null> {
  const gitDir = bareRepoPath(product.slug, repo);
  if (!existsSync(/*turbopackIgnore: true*/ gitDir)) throw new Error(`${repo} has no repo on this hub`);
  try {
    return (await exec("git", ["-C", gitDir, "show", `HEAD:${file}`], { cwd: tmpdir(), maxBuffer: CHILD_OUTPUT_BYTES })).stdout;
  } catch (e) {
    if (/does not exist in 'HEAD'|exists on disk, but not in 'HEAD'/.test(String((e as { stderr?: unknown }).stderr ?? ""))) return null;
    throw e;
  }
}

/**
 * The afk commits pinned for a copy: each that a helm target with
 * `release.from` names in `<hub directory>/release.json` at its repo's
 * main, at the path {@link releaseJsonPath} gives the copy too. A target
 * whose main names none, as after a take-down, pins nothing.
 */
export async function pinnedShas(product: Product, world: { targets: typeof listDeliveryTargets; read: typeof atMain } = { targets: listDeliveryTargets, read: atMain }): Promise<string[]> {
  return (await pinnedRead(product, world)).shas;
}

/**
 * {@link pinnedShas}, with each target whose `release.json` git couldn't
 * show or that didn't parse, by name in `unread` (AFK-10747): a pin it
 * can't read may still hold a release, so {@link keepHeld} takes no tag off
 * that round.
 */
export async function pinnedRead(product: Product, world: { targets: typeof listDeliveryTargets; read: typeof atMain } = { targets: listDeliveryTargets, read: atMain }): Promise<{ shas: string[]; unread: string[] }> {
  const shas = new Set<string>();
  const unread: string[] = [];
  for (const t of await world.targets(product.id)) {
    if (t.spec.kind !== "helm" || !t.spec.release?.from) continue;
    const file = releaseJsonPath(t.spec.script);
    if (!file) continue;
    let text: string | null;
    try {
      text = await world.read(product, t.spec.repo, file);
    } catch (e) {
      log.warn("release", `${t.name}'s ${file} can't be read, so it pins nothing: ${(e as Error).message.split("\n")[0]}`);
      unread.push(t.name);
      continue;
    }
    if (text === null) continue;
    try {
      const commit = (JSON.parse(text) as { commit?: unknown }).commit;
      if (typeof commit === "string" && /^[0-9a-f]{40}$/.test(commit)) shas.add(commit);
    } catch {
      log.warn("release", `${t.name}'s ${file} isn't JSON, so it pins nothing`);
      unread.push(t.name);
    }
  }
  return { shas: [...shas], unread };
}

/**
 * The release each cell last kept as {@link PINNED_TAG}, so the train asks
 * again only once the pin moves. On globalThis, as the train's state is:
 * the train's clock and the prepare route each load this module, and a
 * copy of its own in one would skip a keep the other had moved away.
 */
function pinnedIn(): Map<string, string> {
  const h = globalThis as unknown as { __afkPinnedIn?: Map<string, string> };
  return (h.__afkPinnedIn ??= new Map());
}

/**
 * Keep the pinned release as {@link PINNED_TAG} in the cell that built it
 * (AFK-7102), asked between builds and before each prepare. One tag holds
 * one release per cell: where pins name several, the newest built is kept
 * by it, and the line names the others, which the drop still spares.
 * Answers a line where it kept or failed to keep, null where nothing moved.
 */
export async function keepPinned(
  product: Product,
  world: { pinned: (p: Product) => Promise<string[]>; build: (productId: string, sha: string) => Promise<ReleaseBuild | null>; keep: typeof keepInCell } = { pinned: pinnedShas, build: releaseBuildOf, keep: keepInCell },
): Promise<string | null> {
  const builds = (await Promise.all((await world.pinned(product)).map((sha) => world.build(product.id, sha)))).filter((b): b is ReleaseBuild => b?.state === "built" && !b.droppedAt);
  if (builds.length === 0) return null;
  const lines: string[] = [];
  for (const cellId of new Set(builds.map((b) => b.cellId))) {
    const [newest, ...others] = builds.filter((b) => b.cellId === cellId).sort((a, b) => (b.endedAt ?? b.createdAt).localeCompare(a.endedAt ?? a.createdAt));
    if (others.length) lines.push(`✗ afk ${others.map((o) => o.sha.slice(0, 7)).join(", ")} pinned too, and only afk ${newest.sha.slice(0, 7)} is kept as ${PINNED_TAG}`);
    if (pinnedIn().get(cellId) === newest.sha) continue;
    const kept = await world.keep(cellId, PINNED_TAG, newest);
    if (kept.startsWith("✓")) pinnedIn().set(cellId, newest.sha);
    lines.push(`afk ${newest.sha.slice(0, 7)} ${kept}`);
  }
  if (lines.length === 0) return null;
  const line = lines.join("; ");
  if (line.includes("✗")) log.warn("release", line);
  else log.info("release", line);
  return line;
}

/**
 * The tag a release something holds is kept by in the cell that built it
 * (AFK-10747): an environment, a copy deploying or deployed, or a rehearsal
 * pin, as {@link heldInZot} reads them. Zot's retention keeps every such
 * tag, however many builds come after it (`templates/zot.yaml`), until
 * {@link releaseRound} takes it off once nothing holds the release.
 */
export function heldTag(sha: string): string {
  return `_held-${sha.slice(0, 12)}`;
}

/** The tag a digest {@link heldInZot} holds outside every held release is kept by, a full copy's build's (AFK-3161): its own, by the digest's first twelve. */
export function heldDigestTag(digest: string): string {
  return `_held-${digest.slice("sha256:".length, "sha256:".length + 12)}`;
}

/**
 * Run `fn` once every round and copy's step asked before it has ended
 * (AFK-10747): a {@link releaseRound} reads the holds, keeps, takes tags
 * off and drops on that one read, and a copy writes its hold, keeps its
 * release and reads it still kept, so neither falls between the other's
 * read and its act. On globalThis, as the train's state is: the train's
 * clock and the `pinned_copy` route each load this module. It orders one
 * process only, so a leader that hands over while a copy still deploys can
 * tag after the new leader's round, which its next round's keep repairs.
 */
export function inReleaseTurn<T>(fn: () => Promise<T>): Promise<T> {
  const h = globalThis as unknown as { __afkReleaseTurn?: Promise<unknown> };
  const run = (h.__afkReleaseTurn ?? Promise.resolve()).then(fn, fn);
  h.__afkReleaseTurn = run.catch(() => undefined);
  return run;
}

/**
 * The `_held-` tags this process has put on in each cell, so a round asks
 * a keep only of what is new (AFK-10747). On globalThis, as
 * {@link pinnedIn} is; a new process starts empty and keeps each again.
 */
function heldIn(cellId: string): Set<string> {
  const h = globalThis as unknown as { __afkHeldIn?: Map<string, Set<string>> };
  const all = (h.__afkHeldIn ??= new Map());
  let mine = all.get(cellId);
  if (!mine) all.set(cellId, (mine = new Set()));
  return mine;
}

/** Keep `artefacts` as `tag` in a cell, unless this process already has: a line, `✗` where it kept nothing. */
async function keepHeldOnce(cellId: string, tag: string, artefacts: ReleaseKeepArgs["artefacts"], ask: typeof askCell): Promise<string | null> {
  if (heldIn(cellId).has(tag)) return null;
  let kept: string;
  try {
    kept = await keepArtefacts(cellId, tag, artefacts, ask);
  } catch (e) {
    kept = `✗ not kept as ${tag}: ${(e as Error).message.split("\n")[0]}`;
  }
  if (kept.startsWith("✓")) heldIn(cellId).add(tag);
  return kept;
}

/** A held commit's release that a `_held-` tag can keep: built, and not dropped. */
async function heldRelease(product: Product, sha: string, build: (productId: string, sha: string) => Promise<ReleaseBuild | null>): Promise<ReleaseBuild | null> {
  const row = await build(product.id, sha);
  return row?.state === "built" && !row.droppedAt ? row : null;
}

/**
 * Keep the release a copy took its images from as {@link heldTag} in the
 * cell that built it (AFK-10747), called in {@link inReleaseTurn} once the
 * copy's hold is written, so a build that ends while the copy deploys can't
 * leave its release to Zot's retention before the train's next round.
 * Answers the copy's line, null where `sha` has no release built and kept.
 * An agent that predates the tag keeps nothing, which the line says: Zot's
 * retention then takes it as it did before.
 */
export async function keepTaken(product: Product, sha: string, world: { build: (productId: string, sha: string) => Promise<ReleaseBuild | null>; ask: typeof askCell } = { build: releaseBuildOf, ask: askCell }): Promise<string | null> {
  const row = await heldRelease(product, sha, world.build);
  if (!row) return null;
  const tag = heldTag(row.sha);
  return `afk ${row.sha.slice(0, 7)} ${(await keepHeldOnce(row.cellId, tag, keptArtefacts(row), world.ask)) ?? `✓ kept as ${tag} in its cell's Zot already`}`;
}

/**
 * One round of the train between builds (AFK-10747), in
 * {@link inReleaseTurn}: read what {@link heldInZot} holds once, keep each held
 * release as {@link heldTag} in the cell that built it and each digest held
 * outside them as {@link heldDigestTag}, take `_held-` off every other
 * release in the cell serving the product, then drop the superseded builds
 * on the same read ({@link dropSuperseded}). Zot's retention keeps a tagged
 * release whatever builds after it, and takes one untagged at its next GC
 * once it is `untaggedDelay` old from its push. The unhold names what to
 * leave, so a tag a restart forgot goes too; a round with a pin it couldn't
 * read takes nothing off, and one whose holds can't be read at all does
 * nothing. An agent that predates the tag or `release-unhold` keeps or
 * takes off nothing, which the line says, and Zot's retention then takes a
 * held release as it did before. Answers a line, null where nothing moved.
 */
export async function releaseRound(
  product: Product,
  world: {
    cellOf: (p: Product) => Promise<string | null>;
    rows: (cellId: string, now: number) => Promise<ReleaseBuild[]>;
    held: (p: Product, host: string) => Promise<Held>;
    build: (productId: string, sha: string) => Promise<ReleaseBuild | null>;
    ask: typeof askCell;
    drop: (p: Product, held: Held) => Promise<string | null>;
    now: () => number;
  } = {
    cellOf: cellServing,
    rows: (cellId, now) => dropRows(product.id, cellId, now),
    held: heldInZot,
    build: releaseBuildOf,
    ask: askCell,
    drop: (p, held) => dropSuperseded(p, { ...dropWorld(p), held: async () => held }),
    now: Date.now,
  },
): Promise<string | null> {
  return inReleaseTurn(async () => {
    const cellId = await world.cellOf(product);
    if (!cellId) return null;
    const rows = await world.rows(cellId, world.now());
    const host = rows.flatMap((r) => Object.values(r.images).map((i) => i.repository.split("/release/")[0]))[0];
    if (!host) return null;
    const held = await world.held(product, host);
    const releases = (await Promise.all([...held.shas].map((sha) => heldRelease(product, sha, world.build)))).filter((r): r is ReleaseBuild => r !== null);
    const inReleases = new Set(releases.flatMap((r) => artefactsOf(r).map((a) => `${a.repository}@${a.digest}`)));
    // Each tag a cell keeps, with what it names: a release by its commit, a digest held outside every release by its own.
    const tags = [
      ...releases.map((r) => ({ cellId: r.cellId, tag: heldTag(r.sha), artefacts: keptArtefacts(r), what: `afk ${r.sha.slice(0, 7)}` })),
      ...[...new Map(held.digests.filter((d) => !inReleases.has(`${d.repository}@${d.digest}`)).map((d) => [`${d.repository}@${d.digest}`, d])).values()].map((d) => ({
        cellId,
        tag: heldDigestTag(d.digest),
        artefacts: [{ repository: d.repository, digest: d.digest, signature: null }],
        what: `${d.repository.split("/release/")[1]}@${d.digest.slice(0, 19)}`,
      })),
    ];
    const lines: string[] = [];
    for (const t of tags) {
      const kept = await keepHeldOnce(t.cellId, t.tag, t.artefacts, world.ask);
      if (kept) lines.push(`${t.what} ${kept}`);
    }
    if (held.unread.length > 0) lines.push(`✗ took no _held- tag off: ${held.unread.join(", ")}'s pin couldn't be read, so it counts as held`);
    else {
      const keep = tags.filter((t) => t.cellId === cellId).map((t) => t.tag);
      // Every repository a release of the cell's is in, its chart's too: where a `_held-` tag can be.
      const repositories = [...new Set([...rows.flatMap((r) => artefactsOf(r).map((a) => a.repository)), ...held.digests.map((d) => d.repository)])];
      // Forgotten before the ask, whose outcome a timeout leaves unknown: a tag it may have taken off is kept again once held again.
      for (const t of [...heldIn(cellId)]) if (!keep.includes(t)) heldIn(cellId).delete(t);
      try {
        const { untagged } = await world.ask(cellId, { action: "release-unhold", args: { keep: [...new Set(keep)], repositories } }, SIGN_MS);
        if (untagged > 0) lines.push(`took ${untagged} _held- tags off releases nothing holds`);
      } catch (e) {
        if (!/no such task: release-unhold/.test((e as Error).message)) throw e;
        lines.push("✗ took no _held- tag off: its cell's agent predates release-unhold");
      }
    }
    const dropped = await world.drop(product, held);
    if (dropped) lines.push(dropped);
    if (lines.length === 0) return null;
    const line = lines.join("; ");
    if (line.includes("✗")) log.warn("release", line);
    else log.info("release", line);
    return line;
  });
}

/**
 * The release that carries `sha` without a build of its own (AFK-6172): the
 * newest release built or building in the cell serving the product now,
 * where `sha` changes only `docs/store/` past it, as the lander's export of
 * the store does. No image or chart takes anything from there. A failed or
 * interrupted build carries nothing, and nor does a release built in another
 * cell, which integration and copies can't take. Null where `sha` is built
 * itself.
 */
export async function carryingRelease(
  product: Product,
  repo: ProductRepo,
  sha: string,
  world: { builds: (productId: string) => Promise<ReleaseBuild[]>; cellOf: (p: Product) => Promise<string | null>; docsOnly: (base: string, commit: string) => Promise<boolean> } = {
    builds: async (id) => carrierRows(id, await cellServing(product)),
    cellOf: cellServing,
    docsOnly: (base, commit) => docsOnlyPast(bareRepoPath(product.slug, repo.name), base, commit),
  },
): Promise<ReleaseBuild | null> {
  const cellId = await world.cellOf(product);
  if (!cellId) return null;
  const newest = (await world.builds(product.id)).find((b) => (b.state === "built" || b.state === "building") && b.cellId === cellId);
  if (!newest || newest.sha === sha) return null;
  return (await world.docsOnly(newest.sha, sha)) ? newest : null;
}

/** The cell's newest build that built or builds, asked for alone (AFK-8983): the one a docs-only commit can carry, however many failed since. */
export const carrierRows = (productId: string, cellId: string | null) => listReleaseBuilds(productId, { cellId, states: ["built", "building"], limit: 1 });

/** Queue a build: one at a time, and only the newest commit asked for while one runs. */
export function orderRelease(product: Product, repo: ProductRepo, sha: string): void {
  train.next = { product, repo, sha };
  runTrain();
}

/** Ask a cell again for a build a previous lifetime left running (AFK-5290), ahead of anything ordered since. */
export function resumeRelease(product: Product, repo: ProductRepo, row: ReleaseBuild): void {
  (train.resume ??= []).push({ product, repo, row });
  runTrain();
}

function runTrain(): void {
  if (train.running) return;
  train.running = (async () => {
    for (;;) {
      const resumed = train.resume?.shift();
      if (resumed) {
        await buildRelease(resumed.product, resumed.repo, resumed.row.sha, undefined, resumed.row).catch((e) => log.warn("release", "release", e));
        continue;
      }
      if (!train.next) {
        // The clock's round while nothing builds (AFK-10747): copies deployed before this lifetime, or whose tag failed, kept within a tick.
        const due = train.rounds?.values().next().value;
        if (!due) break;
        train.rounds!.delete(due.id);
        await releaseRound(due).catch((e) => log.warn("release", `keeping the held releases and dropping superseded ones: ${(e as Error).message}`));
        continue;
      }
      const { product: p, repo: r, sha: s } = train.next;
      train.next = null;
      await buildRelease(p, r, s).catch((e) => log.warn("release", "release", e));
      await keepPinned(p).catch((e) => log.warn("release", `keeping the pinned release: ${(e as Error).message}`));
      // Between builds, so none of the train's is under way while its cell deletes (AFK-7309).
      train.rounds?.delete(p.id);
      await releaseRound(p).catch((e) => log.warn("release", `keeping the held releases and dropping superseded ones: ${(e as Error).message}`));
    }
  })().finally(() => {
    train.running = null;
  });
}

/** What the lander calls after a landing reached main, on a hub. */
export function releaseAfterLanding(product: Product, repo: ProductRepo, sha: string): void {
  if (!onHub() || !isAfkOwn(product, repo)) return;
  orderRelease(product, repo, sha);
}

/** main of afk's repo on this hub's remote, where it has one. */
async function mainOf(product: Product, repo: ProductRepo): Promise<string | null> {
  const gitDir = bareRepoPath(product.slug, repo.name);
  if (!existsSync(/*turbopackIgnore: true*/ gitDir)) return null;
  const out = await exec("git", ["-C", gitDir, "rev-parse", "--verify", "HEAD^{commit}"]).catch(() => null);
  const sha = out?.stdout.trim();
  return sha && /^[0-9a-f]{40}$/.test(sha) ? sha : null;
}

/** How many builds of one commit lost in a row (AFK-5290) before the sweep waits as after a failure, so an agent that dies on every build doesn't loop. */
export const LOST_IN_A_ROW = 3;

/**
 * Whether the sweep builds a commit, given its builds newest first: none, one
 * a restart cut off (the hub's, or its cell agent's), or a failure whose
 * back-off is over (AFK-2140: an hour after one failure, doubling to a day),
 * as a toolchain's is. {@link LOST_IN_A_ROW} cut off in a row wait an hour.
 */
export function followsAgain(attempts: BuildAttempt[], now = Date.now()): boolean {
  const newest = attempts[0];
  if (!newest) return true;
  if (newest.state === "interrupted") {
    const run = attempts.slice(0, LOST_IN_A_ROW);
    if (run.length < LOST_IN_A_ROW || run.some((a) => a.state !== "interrupted")) return true;
    const ended = newest.endedAt ? Date.parse(newest.endedAt) : now;
    return now >= ended + retryWaitMs(1);
  }
  if (newest.state !== "failed") return false;
  return mayRetry(attempts, now);
}

/** A cell's newest builds lost in a row that hold its next build (AFK-12629), and when it builds again. */
export interface CellLost {
  cellId: string;
  lost: ReleaseBuild[];
  until: number;
}

/**
 * The run of {@link LOST_IN_A_ROW} builds lost in a row that holds a cell's
 * next build, whatever their commits, given its newest builds, newest first:
 * an hour from the newest loss, as {@link followsAgain} waits for one commit.
 * A build that built, failed or still builds breaks the run. Null where none
 * holds.
 */
export function lostRun(cellId: string, rows: ReleaseBuild[], now = Date.now()): CellLost | null {
  const run = rows.slice(0, LOST_IN_A_ROW);
  if (run.length < LOST_IN_A_ROW || run.some((r) => r.state !== "interrupted")) return null;
  const ended = run[0].endedAt ? Date.parse(run[0].endedAt) : now;
  const until = ended + retryWaitMs(1);
  return now < until ? { cellId, lost: run, until } : null;
}

/** The runs whose wait the train has logged, by cell and newest loss, so it logs each once. */
const lostTold: Set<string> = ((globalThis as unknown as { __afkLostTold?: Set<string> }).__afkLostTold ??= new Set());

/**
 * Whether the cell serving afk holds a build of `sha` (AFK-12629): where its
 * agent lost its last {@link LOST_IN_A_ROW} builds, whatever their commits,
 * so docs exports landing behind a code commit don't each kill it again,
 * until an hour has passed since the newest loss. A build that carries the
 * landed commit of a todo marked incident, open or closed, goes past it
 * until a release built in that cell carries that commit too, as an
 * incident's landed fix goes past the ops manager's hold (`pastTheHold`):
 * the fix for an agent-killing fault never waits behind the fault. Logs the
 * wait once a run. The hold, or null where the build goes ahead.
 */
export async function cellLostHold(
  product: Product,
  sha: string,
  world: {
    cellOf: (p: Product) => Promise<string | null>;
    rows: (productId: string, cellId: string) => Promise<ReleaseBuild[]>;
    built: (productId: string, cellId: string) => Promise<ReleaseBuild | null>;
    incidents: typeof landedIncidents;
    carries: (product: Product, commit: string, version: string) => Promise<boolean>;
  } = {
    cellOf: cellServing,
    rows: (id, cellId) => listReleaseBuilds(id, { cellId, limit: LOST_IN_A_ROW }),
    built: async (id, cellId) => (await listReleaseBuilds(id, { cellId, built: true, limit: 1 }))[0] ?? null,
    incidents: landedIncidents,
    carries: (p, commit, version) => isAncestor(bareRepoPath(p.slug, "afk"), commit, version).catch(() => false),
  },
  now = Date.now(),
): Promise<CellLost | null> {
  const cellId = await world.cellOf(product);
  if (!cellId) return null;
  const run = lostRun(cellId, await world.rows(product.id, cellId), now);
  if (!run) return null;
  const built = await world.built(product.id, cellId);
  for (const fix of (await world.incidents(product.id)).filter((l) => l.repoName === "afk")) {
    if (!(await world.carries(product, fix.landedSha, sha))) continue;
    if (built && (await world.carries(product, fix.landedSha, built.sha))) continue;
    log.info("release", `afk ${sha.slice(0, 12)} carries ${fix.ref}'s fix ${fix.landedSha.slice(0, 7)}, so it builds past the wait on its cell's lost builds`);
    return null;
  }
  const told = `${product.id}:${cellId}:${run.lost[0].id}`;
  if (!lostTold.has(told)) {
    lostTold.add(told);
    const lost = run.lost.map((r) => `${r.sha.slice(0, 7)} at ${r.endedAt ? r.endedAt.slice(11, 16) : "?"}`).join(", ");
    log.warn("release", `afk's builds wait until ${new Date(run.until).toISOString().slice(0, 16).replace("T", " ")} UTC: its cell's agent lost the last ${run.lost.length} in a row (${lost})`);
  }
  return run;
}

/**
 * One sweep: afk's main, where it has no release that built or is building,
 * or one whose back-off after failing is over, no release carries it
 * (`carryingRelease`), and its cell holds no build after losing its last
 * ones (`cellLostHold`).
 */
export async function followMainTick(
  world: {
    products: () => Promise<Product[]>;
    main: typeof mainOf;
    attempts: typeof releaseAttempts;
    carrier: typeof carryingRelease;
    held: (product: Product, sha: string) => Promise<CellLost | null>;
    order: typeof orderRelease;
    round: typeof roundRelease;
  } = {
    products: () => listProducts("active"),
    main: mainOf,
    attempts: releaseAttempts,
    carrier: carryingRelease,
    held: (p, s) => cellLostHold(p, s),
    order: orderRelease,
    round: roundRelease,
  },
): Promise<void> {
  for (const product of await world.products()) {
    const repo = product.repos.find((r) => isAfkOwn(product, r));
    if (!repo) continue;
    const sha = await world.main(product, repo);
    if (!sha) continue;
    world.round(product);
    if (!followsAgain(await world.attempts(product.id, sha))) continue;
    if (await world.carrier(product, repo, sha)) continue;
    if (await world.held(product, sha)) continue;
    world.order(product, repo, sha);
  }
}

/** Ask the train for a {@link releaseRound} once nothing builds (AFK-10747), so no round deletes while a build pushes. */
export function roundRelease(product: Product): void {
  (train.rounds ??= new Map()).set(product.id, product);
  runTrain();
}

/**
 * The release images a pinned copy of afk runs on a hub (AFK-4392): the hub
 * and runner `.afk/environment.yaml` names, and the default toolchain its
 * slim cell's sessions run, in place of the installation's.
 */
export const COPY_RELEASE_IMAGES = ["hub", "runner", "default"] as const;

export { runsAsIds, type ReleaseToolchain } from "../environments/taken-images";

/**
 * What a pinned copy of afk at `sha` runs from that commit's release
 * (AFK-4392), or why it builds its own images instead: only a release built
 * in full in the cell serving the product now, with the hub, runner and
 * default images by digest under `release/`, and the default image's
 * numeric, non-root user and `PATH` read from its config. A commit with no
 * release of its own takes the one that carries it (AFK-6172), whose commit
 * `sha` names. Never waits: a release still building, failed or never built
 * (a branch's head) is a why.
 */
export async function releaseForCopy(
  product: Product,
  sha: string,
  world: { row: typeof releaseBuildOf; cellOf: (p: Product) => Promise<string | null>; carrier: (product: Product, sha: string) => Promise<ReleaseBuild | null> } = {
    row: releaseBuildOf,
    cellOf: cellServing,
    carrier: async (p, s) => {
      const repo = p.repos.find((r) => isAfkOwn(p, r));
      return repo ? carryingRelease(p, repo, s) : null;
    },
  },
): Promise<{ sha: string; images: Record<string, BuiltImage>; toolchain: ReleaseToolchain } | { why: string }> {
  const own = await world.row(product.id, sha);
  const row = own ?? (await world.carrier(product, sha));
  const short = (row ?? { sha }).sha.slice(0, 7);
  if (!row) return { why: `afk ${short} has no release` };
  if (row.state !== "built") return { why: `afk ${short}'s release is ${row.state === "building" ? "still building" : row.state}` };
  if (row.cellId !== (await world.cellOf(product))) return { why: `afk ${short}'s release was built in another cell` };
  const images: Record<string, BuiltImage> = {};
  for (const name of COPY_RELEASE_IMAGES) {
    const i = rowImage(row, name);
    if ("why" in i) return i;
    images[name] = i;
  }
  const toolchain = rowToolchain(row);
  if ("why" in toolchain) return toolchain;
  return { sha: row.sha, images, toolchain };
}

/**
 * afk's release builds in flight (AFK-638, AFK-2013, AFK-5290): each one a
 * previous lifetime was building is asked of its cell again with `adopt`,
 * ahead of anything the train orders, so the agent joins the build it still
 * runs rather than building the next commit behind it. One that can't be
 * asked (its product or repo gone) is interrupted, and the sweep builds the
 * commit again. Taken over at boot, before any clock here can order a build
 * of its own.
 */
export const releaseBuildsInFlight: InFlightKind = {
  name: "release builds",
  on: "hub",
  takeOver: async () => takeOverReleaseBuilds(),
};

/** {@link releaseBuildsInFlight}'s take-over, its reads and its resume a test's to give. */
export async function takeOverReleaseBuilds(
  world: { building: () => Promise<ReleaseBuild[]>; productOf: (id: string) => Promise<Product | null>; resume: typeof resumeRelease; interrupt: (id: string) => Promise<void> } = {
    building: releaseBuildsBuilding,
    productOf: async (id) => (await getProduct(id)) ?? null,
    resume: resumeRelease,
    interrupt: (id) => finishReleaseBuild(id, { state: "interrupted", output: "the hub restarted while it built, and its product's repo is gone" }),
  },
): Promise<{ resumed: number; lost: number }> {
  let resumed = 0;
  let lost = 0;
  for (const row of await world.building()) {
    const product = await world.productOf(row.productId);
    const repo = product?.repos.find((r) => isAfkOwn(product, r));
    if (product && repo) {
      // Its row stays `building` until its cell answers.
      world.resume(product, repo, row);
      resumed++;
    } else {
      await world.interrupt(row.id);
      lost++;
    }
  }
  return { resumed, lost };
}

/** afk's own release, built in its cell after each landing (AFK-638): a hub's clock. */
export const releaseTrainClock: ClockSpec = {
  name: "release train",
  everyMs: FOLLOW_MS,
  on: "hub",
  tick: () => followMainTick(),
};

/** How long after a build ends before the train takes it out of its cell's Zot (AFK-7309): past a deploy of it that started as it built. */
export const RELEASE_DROP_AFTER_MS = 20 * 60_000;
/** How far back the train looks for builds to drop: Zot's own retention has taken anything older (`zot.untaggedDelay`, 3h, at its hourly GC). */
export const RELEASE_DROP_SINCE_MS = 6 * 3600_000;

/** Full copies' builds (AFK-3161) while `buildOnce` holds them, by commit: no row names them, yet they push into the same release/ repositories. */
export function heldCopyBuilds(): Map<string, CopyImageEntry[]> {
  const h = globalThis as unknown as { __afkHeldCopyBuilds?: Map<string, CopyImageEntry[]> };
  return (h.__afkHeldCopyBuilds ??= new Map());
}

type Artefact = { repository: string; digest: string };

/** A release's image and chart manifests, by repository and digest. */
function artefactsOf(row: Pick<ReleaseBuild, "images" | "chart">): Artefact[] {
  const images = Object.values(row.images).map((i) => ({ repository: i.repository, digest: i.digest }));
  return row.chart ? [...images, { repository: row.chart.repository, digest: row.chart.manifest }] : images;
}

/**
 * Which of a cell's builds the train takes out of its Zot (AFK-7309), and
 * the digests it keeps there whatever those name. Kept: the newest
 * {@link CELL_KEPT_RELEASES} built, which `_built-` tags, a build under way,
 * one Install now prepared, every commit `inUse` names (what an environment
 * of the product runs or a copy took images from, full copies' builds, and
 * the releases rehearsals pin),
 * and every digest `inUse` or a build not dropped names. Dropped: every
 * other build in the cell that ended {@link RELEASE_DROP_AFTER_MS} ago or
 * more, within {@link RELEASE_DROP_SINCE_MS}, failed and interrupted ones
 * too, which name no digests and are dropped by their own tag. A commit built again
 * keeps every row of it.
 */
export function releaseDropPlan(rows: ReleaseBuild[], cellId: string, inUse: { shas: Set<string>; digests: Artefact[] }, now: number): { drop: ReleaseBuild[]; args: ReleaseDropArgs } {
  const mine = rows.filter((r) => r.cellId === cellId);
  const newest = mine
    .filter((r) => r.state === "built")
    .sort((a, b) => (b.endedAt ?? b.createdAt).localeCompare(a.endedAt ?? a.createdAt))
    .slice(0, CELL_KEPT_RELEASES);
  const kept = new Set([...newest.map((r) => r.sha), ...mine.filter((r) => r.state === "building" || r.deliveryId).map((r) => r.sha), ...inUse.shas]);
  const drop = mine.filter(
    (r) =>
      r.state !== "building" &&
      !r.droppedAt &&
      !kept.has(r.sha) &&
      r.endedAt !== null &&
      now - Date.parse(r.endedAt) >= RELEASE_DROP_AFTER_MS &&
      now - Date.parse(r.createdAt) <= RELEASE_DROP_SINCE_MS,
  );
  // Every build it leaves keeps its digests, a recent one not yet dropped too: an unchanged image shares one.
  const keep = [...mine.filter((r) => !drop.includes(r)).flatMap(artefactsOf), ...inUse.digests];
  // A failed build pushed what it built at its own tag, in the repositories every release's images are in.
  const repositories = [...new Set(mine.flatMap((r) => Object.values(r.images).map((i) => i.repository)))];
  // Each by its build's own tag too, which the agent then doesn't count as naming it; a build with no digests (it failed) by that tag alone.
  const tag = (r: ReleaseBuild) => r.sha.slice(0, 12);
  const artefacts = drop.flatMap((r): ReleaseDropArgs["artefacts"] =>
    Object.keys(r.images).length > 0
      ? [...Object.values(r.images).map((i) => ({ repository: i.repository, digest: i.digest, tag: tag(r) })), ...(r.chart ? [{ repository: r.chart.repository, digest: r.chart.manifest }] : [])]
      : repositories.map((repository) => ({ repository, tag: tag(r) })),
  );
  return { drop, args: { artefacts, keep: [...new Map(keep.map((k) => [`${k.repository}@${k.digest}`, k])).values()] } };
}

/**
 * What a product's environments that may still run their images
 * (`runsItsImages`, a failed redeploy's among them, AFK-10882), with each
 * set their deploys asked their cell to install (AFK-11168), full copies
 * and rehearsal pins (AFK-7102)
 * hold in a cell's Zot under release/: the commits and the digests, by a
 * pull reference `<repository>@<digest>`, and in `unread` each pin that
 * couldn't be read (AFK-10747).
 */
export async function heldInZot(product: Product, host: string, pinned: (p: Product) => Promise<string[] | { shas: string[]; unread: string[] }> = pinnedRead): Promise<Held> {
  const shas = new Set<string>();
  const refs: string[] = [];
  for (const env of await listEnvironments(product.id)) {
    if (!runsItsImages(env)) continue;
    if (env.sha) shas.add(env.sha);
    const taken = readTakenLine(env.output);
    if (taken?.release) shas.add(taken.release.sha);
    refs.push(...Object.values(env.images ?? {}), ...Object.values(taken?.taken ?? {}));
    const installs = installsHeld(env);
    for (const sha of installs.shas) shas.add(sha);
    refs.push(...installs.refs);
  }
  const digests: Artefact[] = [];
  for (const ref of refs) {
    const m = /^([^@]+?)(?::[^/@:]+)?@(sha256:[0-9a-f]{64})$/.exec(ref);
    if (m && m[1].startsWith(`${host}/release/`)) digests.push({ repository: m[1], digest: m[2] });
  }
  // A rehearsal's pinned release, kept until its delivery copies it (AFK-7102).
  const pins = await pinned(product);
  const { shas: pinnedNow, unread } = Array.isArray(pins) ? { shas: pins, unread: [] } : pins;
  for (const sha of pinnedNow) shas.add(sha);
  for (const [sha, entries] of heldCopyBuilds()) {
    shas.add(sha);
    for (const e of entries) if (e.from.startsWith("release/")) digests.push({ repository: `${host}/${e.from}`, digest: e.digest });
  }
  return { shas, digests, unread };
}

/** What a row's deploys asked its cell to install (AFK-11168), which a failed, interrupted or superseded redeploy leaves its pods running: each commit, release and pull reference. */
function installsHeld(env: ProductEnvironment): { shas: string[]; refs: string[] } {
  const sets = env.installs ?? [];
  return { shas: sets.flatMap((s) => (s.release ? [s.sha, s.release] : [s.sha])), refs: sets.flatMap((s) => Object.values(s.images)) };
}

/** What {@link heldInZot} reads. */
type Held = { shas: Set<string>; digests: Artefact[]; unread: string[] };

/**
 * The rows the train plans a cell's drops from (AFK-8983): every build made
 * within {@link RELEASE_DROP_SINCE_MS} of `now`, those still building, the
 * prepared release however many have built since (AFK-7866), and the cell's
 * newest {@link CELL_KEPT_RELEASES} built, so their digests stay kept.
 */
export const dropRows = (productId: string, cellId: string, now: number) =>
  dropPlanRows(productId, cellId, new Date(now - RELEASE_DROP_SINCE_MS).toISOString(), CELL_KEPT_RELEASES);

type DropWorld = { ask: typeof askCell; rows: (cellId: string, now: number) => Promise<ReleaseBuild[]>; of: (sha: string) => Promise<ReleaseBuild | null>; cellOf: (p: Product) => Promise<string | null>; held: (p: Product, host: string) => Promise<{ shas: Set<string>; digests: Artefact[] }>; mark: (ids: string[]) => Promise<void>; now: () => number };

/** What {@link dropSuperseded} reads and asks, as a hub's train gives it. */
const dropWorld = (product: Product): DropWorld => ({
  ask: askCell,
  rows: (cellId, now) => dropRows(product.id, cellId, now),
  of: (sha) => releaseBuildOf(product.id, sha),
  cellOf: cellServing,
  held: heldInZot,
  mark: dropReleaseBuilds,
  now: Date.now,
});

/**
 * Take the builds the train has superseded out of the cell that built them
 * (AFK-7309), as {@link releaseDropPlan} chooses them: their manifests and
 * blobs, by the cell agent's `release-drop`, and each row marked dropped,
 * which Install now refuses to prepare. Without it the cell's Zot kept every
 * build of the last three hours, and a busy train filled it. An agent that
 * predates the task drops nothing and leaves them to Zot's retention.
 */
export async function dropSuperseded(product: Product, world: DropWorld = dropWorld(product)): Promise<string | null> {
  const cellId = await world.cellOf(product);
  if (!cellId) return null;
  const now = world.now();
  const rows = await world.rows(cellId, now);
  const host = rows.flatMap((r) => Object.values(r.images).map((i) => i.repository.split("/release/")[0]))[0];
  if (!host) return null;
  const inUse = await world.held(product, host);
  // A commit in use older than the read, a rehearsal's pin say, keeps every digest its release names too.
  const read = new Set(rows.map((r) => r.sha));
  for (const sha of inUse.shas) {
    if (read.has(sha)) continue;
    const row = await world.of(sha);
    if (row) rows.push(row);
  }
  const { drop, args } = releaseDropPlan(rows, cellId, inUse, now);
  if (drop.length === 0) return null;
  try {
    const r = await world.ask(cellId, { action: "release-drop", args }, SIGN_MS);
    await world.mark(drop.map((d) => d.id));
    const line = `dropped ${drop.length} superseded releases from its cell's Zot (${drop.map((d) => d.sha.slice(0, 7)).join(", ")}): ${r.manifests} manifests, ${r.blobs} blobs, ${(r.bytes / 2 ** 30).toFixed(1)} GB, ${r.kept} kept as still named`;
    log.info("release", line);
    return line;
  } catch (e) {
    if (/no such task: release-drop/.test((e as Error).message)) return `✗ dropped nothing: its cell's agent predates release-drop, so Zot's retention takes them`;
    throw e;
  }
}
