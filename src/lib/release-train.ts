import { execFile } from "node:child_process";
import { CHILD_OUTPUT_BYTES, rethrowNamed } from "./child-output";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { isScalar, parseDocument, type Document } from "yaml";
import { gitIdentityEnv, commitDomain } from "./commit-identity";
import { getCell } from "./store/bound/cells";
import { listDeliveryChains } from "./store/bound/chains";
import { getDelivery, getDeliveryTarget, lastDelivered, listDeliveryTargets, updateDelivery } from "./store/bound/deliveries";
import { holds } from "./target-holds";
import type { Hold } from "./target-holds-types";
import { listDeliveryWaiting, listOpenTodosForProduct, listProducts } from "./store/bound/products";
import { getReleaseBuild, prepareReleaseBuild, preparedReleaseBuilds, trainBuilds } from "./store/bound/release-builds";
import { releaseChrome, type HubReleaseView, type ReleaseChrome, type ReleaseSummary } from "./domain/chrome-status";
import { type DeliveryChain, type ReleaseBuild } from "./domain/delivery-chains";
import { type DeliveryTarget, type PreparedBy } from "./domain/releases";
import { type Product } from "./domain/products";
import type { ReleaseHold } from "./release-hold-words";
import type { Actor } from "./domain/jobs";
import { type Delivery, type DeliveryState } from "./domain/declared-tools";
import { AFK_PROMOTION_JOB, PROMOTE_CLOCK } from "./afk-jobs";
import { nudgeClock } from "./clock";
import { confirmDelivery, deliveryLine, evaluateDelivery, evidenceItemsNow, keepConfirmFailure, keptFailure, type Requester } from "./delivery/deliver";
import { bareRepoPath, prepareBare } from "./git-remote";
import { onHub } from "./hub";
import { nudge } from "./live";
import { cappedSubject } from "./commit-subject";
import { chartVersionAt, compareVersions } from "./cells/chart-version";
import { keepInCell, keepPinned, PREPARED_TAG } from "./cells/release";
import { lastPrepared } from "./delivery/prepared";
import { releasePrep, releaseTarget } from "./release-target";
import { removeTree } from "./remove-tree";
import { COMMIT_LOG_FORMAT, parseCommits } from "./release-state";
import { log } from "./log";
import { run, tool } from "./delivery/exec";

const exec = promisify(execFile);

/**
 * afk's release train on a hub, its second half (AFK-638, H12 of AFK-805's
 * plan; settled with AFK-630, 17 Oct 2026): Install now promotes a release
 * the cell built (`cells/release.ts`) to the hub, as a delivery of the hub's
 * chart, the hub being afk's production.
 *
 * 1. **Prepare**, the ops manager's alone (AFK-5520). afk's server writes the installation's repo (afk-deploy)
 *    to name the release: `afk.commit`, the hub's and the shells' digests,
 *    the sessions' runner, builder and toolchain, the cell chart where its
 *    version moved, and `<hub>/release.json`, what the delivery copies from
 *    the cell's Zot into the hub's. AFK-1052's order is kept in code: a
 *    runner from fc9fe04 on needs a cell chart from fc9fe04 on. The commit
 *    lands through afk-deploy's own lander, and the `hub` delivery is
 *    evaluated from it, its change set shown in the panel. One prepared
 *    release at a time: preparing another supersedes the last.
 * 2. **Install now** confirms exactly that change set, as the person's own
 *    sign-off: the press passes the gate where the hub's line says `ask` or
 *    `ask-destructive` (AFK-9119), and answers any card the change set
 *    raises, going with none where nothing is destroyed and no danger
 *    shows. The delivery publishes the images
 *    into the hub's Zot, rolls the hub (one replica, `Recreate`: runners in
 *    cells carry their sessions across the gap), verifies, and records.
 *
 * Where it runs: a hub whose board holds afk's own product and its hub
 * target, named by `AFK_RELEASE_TARGET` (`<product slug>/<target>`, the
 * chart's `release.target`). Elsewhere a hub builds releases and promotes
 * none, and off a hub nothing installs afk (AFK-2282).
 */

/** AFK-1052: a runner built from this commit or later needs a cell chart from it or later (Cells, "Self-upgrade"). */
export const MUSL_RUNNER_COMMIT = "fc9fe04";

export { releaseTarget, type ReleaseTarget } from "./release-target";

/* ---------- writing the release (pure) ---------- */

/** What a release changes in the installation's files. */
export interface ReleaseWrite {
  values: string;
  pin: string;
  releaseJson: string;
  /** The cell chart's version named after the write, and whether it moved. */
  chart: { version: string; moved: boolean };
}

/**
 * The edits a release makes to the installation's values, each to a scalar
 * already there, applied to the file's own text: only the value (and its
 * comment, where one is given) changes, so every other line reads as the
 * installation wrote it, a quoted value keeping its quotes. A value the file
 * doesn't hold yet, or holds as a block scalar, is set through the document,
 * and then the file is written whole, with the comment given at each edit.
 */
class ValuesEdit {
  private readonly edits: { start: number; end: number; text: string }[] = [];
  private whole = false;
  constructor(
    private readonly source: string,
    readonly doc: Document,
  ) {}

  set(at: (string | number)[], value: string, comment?: string): boolean {
    if (!this.doc.hasIn(at.slice(0, -1))) return false;
    const node = this.doc.getIn(at, true);
    if (isScalar(node) && node.range && (node.type === "PLAIN" || node.type === "QUOTE_DOUBLE" || node.type === "QUOTE_SINGLE" || node.type === undefined)) {
      const [start, valueEnd] = node.range;
      const lineEnd = this.source.indexOf("\n", valueEnd) === -1 ? this.source.length : this.source.indexOf("\n", valueEnd);
      const rest = this.source.slice(valueEnd, lineEnd);
      // An empty plain scalar reads back as null, so an empty value is written quoted.
      const text =
        node.type === "QUOTE_DOUBLE" ? JSON.stringify(value) : node.type === "QUOTE_SINGLE" ? `'${value.replaceAll("'", "''")}'` : value === "" ? '""' : value;
      this.edits.push({ start, end: lineEnd, text: `${text}${comment !== undefined ? `  #${comment}` : rest}` });
      node.value = value;
      // Kept on the node too, so a later edit that writes the file whole keeps it.
      if (comment !== undefined) node.comment = comment;
      return true;
    }
    this.whole = true;
    this.doc.setIn(at, value);
    const set = this.doc.getIn(at, true);
    if (comment !== undefined && isScalar(set)) set.comment = comment;
    return true;
  }

  toString(): string {
    if (this.whole) return this.doc.toString();
    let out = this.source;
    for (const e of [...this.edits].sort((x, y) => y.start - x.start)) out = out.slice(0, e.start) + e.text + out.slice(e.end);
    return out;
  }
}

/** The images every release publishes, and the k3s upgrade image where afk-deploy pinned k3s for it (AFK-13696). */
function publishedImages(release: Pick<ReleaseBuild, "images">): string[] {
  const pinned = release.images["k3s-upgrade"]?.digest ? ["k3s-upgrade"] : [];
  return ["hub", "runner", "default", "builder", "shell", ...pinned];
}

/** The release.json entry of the agent's image a chart names (AFK-4677): the release's own, by the tag and digest the chart was stamped with, signed as its other images are. */
function agentEntry(release: Pick<ReleaseBuild, "images">, named: string): { from: string; digest: string; to: string; tag: string; signature?: string } {
  const m = /^afk\/([a-z0-9][a-z0-9._-]{0,62}):([A-Za-z0-9_][A-Za-z0-9_.-]{0,127})@(sha256:[0-9a-f]{64})$/.exec(named);
  const built = m ? release.images[m[1]] : undefined;
  if (!m || !built || built.digest !== m[3]) throw new Error(`the release's chart names ${named}, which isn't an image it built`);
  return { from: `release/${m[1]}`, digest: m[3], to: `afk/${m[1]}`, tag: m[2], ...(built.signature ? { signature: built.signature } : {}) };
}

/** The cell chart a hub's values name (AFK-2492), with the agent's image it names (AFK-4677), empty where it names none. */
export interface DeliveredChart {
  version: string;
  digest: string;
  agentImage?: string;
}

/** The cell chart a hub's values document names. */
function chartOfValues(doc: Document): DeliveredChart {
  const at = (k: string) => String(doc.getIn(["cells", "chart", k]) ?? "");
  return { version: at("version"), digest: at("digest"), agentImage: at("agentImage") };
}

/**
 * The installation's hub values, its afk pin and its release.json, written
 * to name a built release. The cell chart is named only where its version
 * is newer than the one the hub was last delivered (`delivered`), or, before
 * any delivery, the one the values name: one that isn't is what the cells
 * already run, or older. Where that chart is exactly this release's, as it
 * is once its preparation has landed, release.json carries it again
 * (AFK-2039): writing the same release twice writes the same files. Values
 * an undelivered write left naming another chart go back to the delivered
 * one (AFK-2492), so the hub never names a chart its Zot never got.
 */
export function writeRelease(
  values: string,
  release: Pick<ReleaseBuild, "sha" | "images" | "chart">,
  cell: string,
  delivered: DeliveredChart | null = null,
): ReleaseWrite {
  const short = release.sha.slice(0, 12);
  const doc = parseDocument(values);
  const edit = new ValuesEdit(values, doc);
  const setScalar = (_d: Document, at: (string | number)[], value: string, comment?: string) => edit.set(at, value, comment);
  const img = (name: string) => {
    const i = release.images[name];
    if (!i?.digest) throw new Error(`the release has no ${name} image`);
    return i;
  };
  setScalar(doc, ["image", "digest"], img("hub").digest, ` afk/hub:${short}`);
  if (doc.hasIn(["shells", "image"])) setScalar(doc, ["shells", "image", "digest"], img("shell").digest, ` afk/shell:${short}`);
  img("runner");
  img("builder");
  img("default");
  if (!doc.hasIn(["cells", "sessions"])) throw new Error("the hub's values name no cells.sessions to move");
  // The runner and builder stay by tag: every cell's agent pins them itself, and deploy/cell/install.sh's release_key compares the live hub's runner with `afk/runner:<tag>` exactly, so one by digest would drop each fence's release key.
  setScalar(doc, ["cells", "sessions", "runner"], `afk/runner:${short}`);
  setScalar(doc, ["cells", "sessions", "builder"], `afk/builder:${short}`);
  // The default toolchain by its signed digest as well (AFK-4214): an environment's slim cell has no release key to pin it by, and a cell that verifies afk's signatures refuses a tag alone.
  setScalar(doc, ["cells", "sessions", "toolchain", "image"], `afk/default:${short}@${img("default").digest}`);
  const inValues = chartOfValues(doc);
  // What the cells run is what the hub was delivered: values on main may name a chart a write landed and nobody delivered (AFK-2492).
  const base = delivered?.version ? delivered : inValues;
  // A cell upgrades to whatever version its hub names, so only a newer chart is named: an older release never takes the cells back.
  const moved = !!release.chart && (!base.version || compareVersions(release.chart.version, base.version) > 0);
  // The agent's image a chart names (AFK-4677). The bundle chart a hub before AFK-7337 named beside it is emptied where values still hold it.
  const setAgent = (agentImage: string | undefined) => {
    // Values that never named one stay as written until a chart does.
    if (agentImage || doc.hasIn(["cells", "chart", "agentImage"])) setScalar(doc, ["cells", "chart", "agentImage"], agentImage ?? "");
    for (const k of ["bundleVersion", "bundleDigest"]) if (doc.hasIn(["cells", "chart", k])) setScalar(doc, ["cells", "chart", k], "");
  };
  if (moved) {
    setScalar(doc, ["cells", "chart", "version"], release.chart!.version);
    setScalar(doc, ["cells", "chart", "digest"], release.chart!.digest);
    setAgent(release.chart!.agentImage ?? "");
  } else if (base !== inValues && (base.version !== inValues.version || (base.digest && base.digest !== inValues.digest))) {
    setScalar(doc, ["cells", "chart", "version"], base.version);
    if (base.digest) setScalar(doc, ["cells", "chart", "digest"], base.digest);
    setAgent(base.agentImage);
  }
  // Version and digest both: a chart rebuilt under the version named is another chart (AFK-1636), and isn't carried.
  const carried = !moved && !!release.chart && release.chart.version === base.version && release.chart.digest === base.digest;
  // A signed release's signatures go with it, copied as cosign's tags beside each digest (AFK-1874).
  const signature = (s: string | undefined) => (s ? { signature: s } : {});
  const entries = publishedImages(release).map((name) => ({
    from: `release/${name}`,
    digest: img(name).digest,
    to: `afk/${name}`,
    tag: short,
    ...signature(img(name).signature),
  }));
  // The agent's image goes with the chart that names it, exactly where the chart moves or is carried (AFK-4677): the hub's Zot keeps every tag of both.
  const agent = (moved || carried) && release.chart!.agentImage ? agentEntry(release, release.chart!.agentImage) : null;
  const key = img("hub").signedBy;
  const json = {
    commit: release.sha,
    cell,
    ...(key ? { key } : {}),
    images: agent ? [...entries, agent] : entries,
    chart:
      moved || carried
        ? { from: `release/charts/${release.chart!.name}`, digest: release.chart!.manifest, to: `afk/charts/${release.chart!.name}`, tag: release.chart!.version, ...signature(release.chart!.signature) }
        : null,
  };
  return {
    values: edit.toString(),
    pin: `${release.sha}\n`,
    releaseJson: `${JSON.stringify(json, null, 2)}\n`,
    chart: { version: moved ? release.chart!.version : base.version, moved },
  };
}

/**
 * AFK-1052's order, in code: where the release's runner carries fc9fe04, the
 * cell chart the hub names must be at least the chart version fc9fe04 had.
 * Null where it holds; else why the write is refused.
 */
export function orderRefusal(runnerHasMusl: boolean, namedChart: string, chartAtMusl: string | null): string | null {
  if (!runnerHasMusl || !chartAtMusl) return null;
  if (compareVersions(namedChart, chartAtMusl) >= 0) return null;
  return `the release's runner carries ${MUSL_RUNNER_COMMIT} (AFK-1052), whose CLI needs an afk-cell agent from then on, and the hub would name afk-cell ${namedChart}, older than ${chartAtMusl}: every session on a glibc toolchain would fail to start its CLI`;
}

/* ---------- the hub's side ---------- */

async function git(cwd: string, args: string[], env?: Record<string, string>): Promise<string> {
  return (await exec("git", args, { cwd, env: { ...process.env, ...env }, maxBuffer: CHILD_OUTPUT_BYTES, timeout: 120_000 }).catch(rethrowNamed)).stdout.trim();
}

/** Whether `commit` is in `sha`'s history, in afk's repo; false where git doesn't know it. */
async function contains(gitDir: string, commit: string, sha: string): Promise<boolean> {
  return exec("git", ["-C", gitDir, "merge-base", "--is-ancestor", commit, sha]).then(
    () => true,
    () => false,
  );
}

/** The hub's own running commit, as its build baked it in. */
export function runningVersion(): string | null {
  const v = process.env.NEXT_PUBLIC_AFK_VERSION?.trim() ?? "";
  return /^[0-9a-f]{7,40}$/.test(v) ? v : null;
}

/** Install now's press on this leader (AFK-4610): `HubReleaseView.pressed`, with whether its confirm still runs. */
type Press = NonNullable<HubReleaseView["pressed"]> & { done: boolean };

const g = globalThis as unknown as { __afkReleaseTrainPress?: { press: Press | null } };
const prep = releasePrep();
const pressed: { press: Press | null } = (g.__afkReleaseTrainPress ??= { press: null });

async function releaseContext() {
  const t = releaseTarget();
  if (!t) throw new Error("this hub names no release target (AFK_RELEASE_TARGET)");
  const product = (await listProducts("active")).find((p) => p.slug === t.product);
  if (!product) throw new Error(`this board has no product ${t.product}`);
  const target = await getDeliveryTarget(product.id, t.target);
  const spec = target?.spec;
  if (!spec || spec.kind !== "helm") throw new Error(`${product.name} has no helm target ${t.target}`);
  const deployRepo = product.repos.find((r) => r.name === spec.repo);
  const afkRepo = product.repos.find((r) => r.name === "afk");
  if (!deployRepo || !afkRepo) throw new Error(`${product.name} needs its repos afk and ${spec.repo}`);
  const dir = hubDir(spec);
  if (!dir) throw new Error(`${t.target}'s script names no installation directory`);
  const staging = stagingHubDirs(await listDeliveryChains(product.id), await listDeliveryTargets(product.id), t.target);
  return { product, targetName: t.target, deployRepo, afkRepo, dir, staging };
}

/** The installation directory a hub target's `deploy/hub/install.sh <dir>` names; null for any other script. */
function hubDir(spec: { script: string }): string | null {
  const [script, dir] = spec.script.trim().split(/\s+/);
  return script?.endsWith("deploy/hub/install.sh") && dir && /^[A-Za-z0-9._-]+$/.test(dir) ? dir : null;
}

/**
 * The hub targets a chain delivers before the release target (AFK-5514),
 * staging's `stg-hub` before `hub`, each with its installation directory.
 * A step passes only the afk-deploy commit the step before it ran, so the
 * one commit that names a release names it in each of their directories
 * too, and staging runs exactly what production then takes.
 */
export function stagingHubDirs(chains: Pick<DeliveryChain, "spec">[], targets: Pick<DeliveryTarget, "name" | "spec">[], releaseTarget: string): { target: string; dir: string }[] {
  const found = new Map<string, string>();
  for (const chain of chains) {
    const at = chain.spec.steps.findIndex((s) => s.target === releaseTarget);
    for (const step of chain.spec.steps.slice(0, Math.max(at, 0))) {
      const spec = targets.find((t) => t.name === step.target)?.spec;
      const dir = spec?.kind === "helm" ? hubDir(spec) : null;
      if (dir) found.set(step.target, dir);
    }
  }
  return [...found].map(([target, dir]) => ({ target, dir }));
}

/** The product this hub's release train builds for: the target's, else afk's own. */
export async function releaseProduct(): Promise<Product | null> {
  const slug = releaseTarget()?.product ?? "afk";
  return (await listProducts("active")).find((p) => p.slug === slug) ?? null;
}

/**
 * The train as the store holds it: the builds, the prepared delivery and
 * the step a preparation is on. What the chrome draws reads this alone
 * (AFK-3924), so it costs a look two statements and nothing outside.
 */
async function hubTrain(product: Product): Promise<HubReleaseView> {
  const builds = await trainBuilds(product.id);
  const built = builds.find((b) => b.state === "built") ?? null;
  const latest = builds.find((b) => b.state !== "building") ?? null;
  const building = builds.find((b) => b.state === "building") ?? null;
  const preparedBuild = builds.find((b) => b.deliveryId) ?? null;
  let prepared: HubReleaseView["prepared"] = null;
  if (preparedBuild) {
    const d = await getDelivery(preparedBuild.deliveryId!);
    if (d) {
      prepared = {
        buildId: preparedBuild.id,
        sha: preparedBuild.sha,
        deployCommit: preparedBuild.deployCommit,
        deliveryId: d.id,
        state: d.state,
        changeText: d.changeText,
        judgement: d.judgement ?? null,
        output: d.output ?? null,
        stale: !!built && built.id !== preparedBuild.id && built.createdAt > preparedBuild.createdAt,
        by: preparedBy(d),
        pressFailure: d.state === "evaluated" ? pressFailure(d.output ?? null) : null,
      };
    }
  }
  const t = releaseTarget();
  return {
    target: t ? `${t.product}/${t.target}` : null,
    latest: latest && { id: latest.id, sha: latest.sha, state: latest.state, createdAt: latest.createdAt, endedAt: latest.endedAt, output: latest.output },
    built: built && { id: built.id, sha: built.sha, createdAt: built.createdAt, chart: built.chart?.version ?? null },
    building: building && { sha: building.sha, createdAt: building.createdAt },
    prepared,
    step: prep.step,
    error: prep.error,
    pressed: pressView(prepared),
  };
}

/** The press as the panel reads it: only the prepared delivery's, and only while that is still evaluated or running. */
function pressView(prepared: HubReleaseView["prepared"]): HubReleaseView["pressed"] {
  const p = pressed.press;
  if (!p || !prepared || p.deliveryId !== prepared.deliveryId) return null;
  if (prepared.state !== "evaluated" && prepared.state !== "running") return null;
  // A confirm that ended with nothing to say and the delivery not running has nothing left to show.
  if (p.done && !p.error && prepared.state === "evaluated") return null;
  const { done: _done, ...view } = p;
  return view;
}

/** Whether a press on this delivery is still on its way to running it, so a second can't land on it (AFK-4610). */
export function pressUnderWay(deliveryId: string): boolean {
  const p = pressed.press;
  return !!p && p.deliveryId === deliveryId && !p.done && p.error === null;
}

/**
 * The prepared release as Install now's press needs it (AFK-4610): its
 * build's sha and the delivery's id and state, from the store alone, with
 * none of the panel's other reads (who waits, the hold).
 */
export async function preparedRelease(): Promise<{ sha: string; deployCommit: string | null; deliveryId: string; state: DeliveryState; by: PreparedBy } | null> {
  if (!onHub()) return null;
  const product = await releaseProduct();
  if (!product) return null;
  const p = await lastPrepared(await trainBuilds(product.id));
  return p && { sha: p.build.sha, deployCommit: p.build.deployCommit, deliveryId: p.delivery.id, state: p.delivery.state, by: preparedBy(p.delivery) };
}

/** Who prepared a release, from its evaluation's job: the ops manager, afk itself (AFK-9441), or null for a person's Prepare. */
export function preparedBy(d: Pick<Delivery, "job">): PreparedBy {
  return d.job === "ops_manager" ? "ops_manager" : d.job === AFK_PROMOTION_JOB ? "afk" : null;
}

/** Install now failed on the hub's prepared release (AFK-5422): what the ops wake sweep tells, once per `subject`. */
export interface InstallFailure {
  /** `<delivery id>:<the failed line>`: a press failing again for the same cause tells nothing new. */
  subject: string;
  sha: string;
  deliveryId: string;
  /** `evaluated` where it failed before anything ran, `failed` where the delivery ran and failed. */
  state: "evaluated" | "failed";
  why: string;
  /** The row's last lines, redacted as the row keeps them. */
  tail: string[];
  /** Each hold standing on the delivery, in words: what it holds until the release is prepared again or installed. */
  holds: string[];
}

/**
 * The hub's prepared release where Install now failed on it (AFK-5422): its
 * delivery still evaluated with a press's `✗` line on its row, or failed,
 * as a fresh evaluation after the target moved fails too. Null off a hub,
 * on another product than the release target's, and where neither stands.
 */
export async function installFailure(product: Product): Promise<InstallFailure | null> {
  if (!onHub() || (releaseTarget()?.product ?? "afk") !== product.slug) return null;
  const p = await lastPrepared(await trainBuilds(product.id));
  if (!p) return null;
  const d = p.delivery;
  const failure = d.state === "evaluated" || d.state === "failed" ? pressFailure(d.output ?? null) : null;
  if (!failure) return null;
  const standing = (await holds(product, d.target)).filter((h) => h.id === d.id).map((h) => h.says);
  return { subject: `${d.id}:${failure.why.slice(0, 200)}`, sha: p.build.sha, deliveryId: d.id, state: d.state as "evaluated" | "failed", why: failure.why, tail: failure.tail, holds: standing };
}

/**
 * The panel's read of afk's release on a hub: the train and who waits on
 * it. A look forks git only for a commit it hasn't asked of before
 * (AFK-3924); `product` is the caller's, where it has read it already. The
 * release's proof is staging's now, a line of its soak (AFK-5519).
 */
export async function hubReleaseView(product?: Product | null): Promise<HubReleaseView | null> {
  if (!onHub()) return null;
  product ??= await releaseProduct();
  if (!product) return null;
  const train = await hubTrain(product);
  const { prepared, built } = train;
  const [waiting, hold, { byAfk, afkPrepares }] = await Promise.all([releaseWaiting(product, releaseTarget(), prepared, built?.sha ?? null), standingHold(product, built?.sha ?? null), hubByAfk(product)]);
  return { waiting, hold, byAfk, afkPrepares, ...train };
}

/**
 * Whether the release target's own `deliver:` line names afk, which then
 * delivers each release once its gates are met (AFK-9440), from the
 * policies' one read across products; and whether afk prepares each build itself,
 * as `afkPreparesHub` decides it (AFK-9441). The chains are read only where
 * the release target's line names afk.
 */
async function hubByAfk(product: Product): Promise<{ byAfk: boolean; afkPrepares: boolean }> {
  const t = releaseTarget();
  if (!t) return { byAfk: false, afkPrepares: false };
  const [{ opsPolicyAcross }, { afkLines }] = await Promise.all([import("./ops-wakes"), import("./afk-jobs")]);
  const policy = await opsPolicyAcross(product.id);
  const lines = afkLines(policy);
  if (!lines.has(t.target)) return { byAfk: false, afkPrepares: false };
  const { afkPreparesHub } = await import("./delivery/candidates");
  return { byAfk: true, afkPrepares: afkPreparesHub(lines, await listDeliveryChains(product.id), await listDeliveryTargets(product.id), t.target) };
}

/**
 * What afk's release row on Releases shows of the train (AFK-3922): the
 * builds and the prepared delivery, without who waits on the release or the
 * hold, which the row shows neither of. Its reads are the builds and the
 * prepared delivery, so a reading kept of it watches those tables and never
 * `todos`.
 */
export async function hubReleaseRow(product: Product): Promise<Pick<HubReleaseView, "built" | "building" | "prepared"> | null> {
  if (!onHub()) return null;
  const { built, building, prepared } = await hubTrain(product);
  return { built, building, prepared };
}

/**
 * The ops manager's hold on new releases as the line under a built release
 * nothing has prepared says it (AFK-5884, AFK-5520): while it stands, unless the newest built release
 * meets an open incident's wait or carries an incident's landed commit the
 * release target doesn't run yet (AFK-8011) that no prepare wake has told
 * under the hold, as `prepareDue` judges it (`pastTheHold`, AFK-8150). Read
 * on each look, so the line leaves on the first look after the hold lifts,
 * and comes back once the build's commits have been told. Never a reason
 * the panel fails.
 */
export async function standingHold(product: Product, built: string | null): Promise<ReleaseHold | null> {
  try {
    const { readReleaseHold, incidentWaits, pastTheHold } = await import("./release-hold");
    const reading = await readReleaseHold(product.id);
    if (!reading || reading.lifted) return null;
    const t = releaseTarget();
    if (built && t && t.product === product.slug) {
      const todos = (await listDeliveryWaiting(product.id, t.target)).filter((x) => x.incident);
      const { releaseWaiters } = await import("./proposed-deliveries");
      const waits = todos.length ? incidentWaits((await releaseWaiters(product, t.target, built, todos, { prepare: false })).filter((w) => w.wait.target === t.target), todos) : [];
      if (await pastTheHold(product, t.target, reading, built, waits, { prepare: false })) return null;
    }
    return reading.hold;
  } catch (e) {
    log.warn("release", `reading the ops manager's hold failed: ${(e as Error).message}`);
    return null;
  }
}

/**
 * Whether Install now offers the prepared release (AFK-4278): evaluated, so
 * neither delivered nor superseded by another prepare, however many builds
 * have built since; or, before it is evaluated, while nothing newer has.
 */
export function installable(prepared: NonNullable<HubReleaseView["prepared"]>): boolean {
  return prepared.state === "evaluated" || !prepared.stale;
}

/**
 * Who waits on the release Install now would install (AFK-1925): the open
 * todos whose delivery wait on the release target the prepared delivery's
 * version meets, else, where none is prepared or it can't be installed, those
 * the newest built release would meet. Never a reason the panel fails.
 *
 * A look reads only the todos that wait on the target (AFK-3924) and asks
 * afk's bare copies as they stand, never preparing them, so a look whose
 * answers are all kept forks nothing (rule 2.14 of the Verification standard).
 */
async function releaseWaiting(product: Product, t: ReturnType<typeof releaseTarget>, prepared: HubReleaseView["prepared"], built: string | null): Promise<NonNullable<HubReleaseView["waiting"]>> {
  if (!t || t.product !== product.slug) return [];
  try {
    const todos = await listDeliveryWaiting(product.id, t.target);
    if (!todos.length) return [];
    const { releaseWaiters, waitersMetBy } = await import("./proposed-deliveries");
    let waiters: Awaited<ReturnType<typeof releaseWaiters>> = [];
    if (prepared && installable(prepared) && prepared.deployCommit) {
      const target = await getDeliveryTarget(product.id, t.target);
      if (target) waiters = await waitersMetBy(product, target, prepared.deployCommit, todos, { prepare: false });
    } else if (built) waiters = await releaseWaiters(product, t.target, built, todos, { prepare: false });
    return waiters.map((w) => ({ todoId: w.todoId, ref: w.ref, title: w.title }));
  } catch (e) {
    log.warn("release", `reading who waits on the release failed: ${(e as Error).message}`);
    return [];
  }
}

/**
 * The commits from one commit to another, kept by the two (AFK-3924, rule
 * 2.14): what a range holds never changes, so a look forks `git log` for a
 * pair once. Only an answer git gave is kept. On `globalThis`, since the
 * routes are bundled apart.
 */
type Between = Pick<ReleaseSummary, "commits" | "commitsAhead">;
const kept = globalThis as unknown as { __afkHubCommitsV1?: Map<string, Between> };
const keptCommits = (kept.__afkHubCommitsV1 ??= new Map());
const MAX_KEPT_COMMITS = 200;
/**
 * How many of those commits the panel lists, newest first: the panel's
 * list scrolls within 15rem, about ten rows, so fifty is five screens of
 * it, and `commitsAhead` counts the rest, which the panel says it left out
 * (AFK-8984).
 */
export const COMMITS_LISTED = 50;

/** The commits from what the hub runs to a release, newest first, from afk's repo on this hub: the newest `COMMITS_LISTED`, and how many there are. */
async function commitsBetween(product: Product, running: string, sha: string): Promise<Between> {
  const git = bareRepoPath(product.slug, "afk");
  const key = `${git}\n${running}\n${sha}`;
  const known = keptCommits.get(key);
  if (known) return known;
  const r = await run(tool("git"), ["log", "--first-parent", `--format=${COMMIT_LOG_FORMAT}`, `${running}..${sha}`], { cwd: git });
  if (!r.ok) return { commits: [], commitsAhead: 0 };
  const all = parseCommits(r.stdout);
  const between = { commits: all.slice(0, COMMITS_LISTED), commitsAhead: all.length };
  if (keptCommits.size >= MAX_KEPT_COMMITS) keptCommits.delete(keptCommits.keys().next().value!);
  keptCommits.set(key, between);
  return between;
}

/**
 * Why the prepared release didn't install, where its delivery failed, was
 * interrupted or was refused: shown however many builds have built since
 * (AFK-4353), since the ops manager's next prepare replaces it, and until then it is why
 * Install now didn't install. Null for any other state.
 */
export function hubFailure(p: HubReleaseView["prepared"]): ReleaseSummary["failure"] {
  if (!p || (p.state !== "failed" && p.state !== "interrupted" && p.state !== "refused")) return null;
  const reason = p.state === "failed" ? "The hub delivery failed" : p.state === "interrupted" ? "The hub delivery was interrupted by a restart" : "The hub delivery was refused";
  // What failed, in its own words (AFK-4610): a refusal's judgement, or the failed step's ✗ line.
  const why = p.state === "refused" ? firstLine(p.judgement) : p.state === "failed" ? failedLine(p.output) : null;
  return { target: p.sha.slice(0, 12), reason: why ? `${reason}: ${why}` : reason, tail: (p.output ?? p.judgement ?? "").split("\n").slice(-12), logPath: `delivery ${p.deliveryId}` };
}

function firstLine(text: string | null): string | null {
  const line = text?.split("\n").find((l) => l.trim())?.trim() ?? "";
  return line ? line.replace(/[.:]$/, "") : null;
}

/**
 * What an evaluated delivery's row keeps of a press that failed before
 * anything ran (AFK-5422): the `✗` line a confirming call wrote, and the
 * output's last 12 lines, as a failed delivery's tail shows. Null where the
 * row keeps none, as an evaluation's own row never does.
 */
export function pressFailure(output: string | null): { why: string; tail: string[] } | null {
  const why = failedLine(output);
  return why ? { why, tail: output!.split("\n").slice(-12) } : null;
}

/** The last line a delivery marked as failing (`✗ …`), without the mark. */
function failedLine(output: string | null): string | null {
  const line = output?.split("\n").filter((l) => l.startsWith("✗ ")).at(-1);
  return line ? firstLine(line.slice(2)) : null;
}

/**
 * The release on a hub, less its commits: its version, a dot where a release
 * has built past what it runs, a spinner while one is prepared or installs,
 * and red where the last promote failed. Its phase, from the train alone.
 */
function hubPhase(view: HubReleaseView, running: string): { summary: ReleaseSummary; ahead: boolean } {
  const short = (sha: string) => sha.slice(0, 12);
  const base: ReleaseSummary = {
    running: short(running),
    main: view.built ? short(view.built.sha) : null,
    checkedAt: view.latest?.endedAt ?? null,
    checkError: null,
    phase: "current",
    commits: [],
    install: null,
    failure: null,
    backOff: null,
    hub: view,
  };
  const p = view.prepared;
  const press = view.pressed && !view.pressed.error ? view.pressed : null;
  if (view.step || p?.state === "running" || (press && p?.state === "evaluated")) {
    // From the press on (AFK-4610): the judging before the delivery runs, then the delivery's own latest line.
    const target = short(p && (p.state === "running" || press) ? p.sha : (view.built?.sha ?? running));
    const line = view.step ?? (p?.state === "running" ? (deliveryLine(p.deliveryId) ?? press?.step ?? "delivering the hub") : press!.step);
    return { summary: { ...base, phase: "installing", install: { target, by: "you", startedAt: press?.startedAt ?? null, step: null, line } }, ahead: false };
  }
  const failure = hubFailure(p);
  if (failure) return { summary: { ...base, phase: "failed", failure }, ahead: false };
  if (view.built && !view.built.sha.startsWith(running) && !running.startsWith(short(view.built.sha))) {
    return { summary: { ...base, phase: "available" }, ahead: true };
  }
  return { summary: base, ahead: false };
}

/**
 * What the chrome draws of the release on a hub (AFK-3924), for
 * `/api/status`: the train's phase, from the store alone, with no git, no
 * waiters and no cell.
 */
export async function hubReleaseChrome(): Promise<ReleaseChrome | null> {
  const running = runningVersion();
  if (!onHub() || !running) return null;
  const product = await releaseProduct();
  if (!product) return null;
  return releaseChrome(hubPhase(await hubTrain(product), running).summary);
}

/**
 * The version panel's release on a hub: the chrome's, with the commits it
 * would install and the hub's view (`hubReleaseView`). `product` is the
 * caller's, where it has read it already, so a look lists products once.
 */
export async function hubReleaseSummary(product?: Product | null): Promise<ReleaseSummary | null> {
  const running = runningVersion();
  if (!onHub() || !running) return null;
  product ??= await releaseProduct();
  const view = product ? await hubReleaseView(product) : null;
  if (!product || !view) return null;
  const { summary, ahead } = hubPhase(view, running);
  return ahead && view.built ? { ...summary, ...(await commitsBetween(product, running, view.built.sha)) } : summary;
}

/**
 * Supersede every release prepared before `build`, however many have built
 * since (AFK-4358): an evaluated delivery is superseded, and each build's
 * delivery cleared, so the newest build carrying one is the prepared one.
 */
export async function supersedePrepared(build: Pick<ReleaseBuild, "id" | "productId" | "sha">): Promise<void> {
  for (const b of await preparedReleaseBuilds(build.productId)) {
    if (!b.deliveryId || b.id === build.id) continue;
    const d = await getDelivery(b.deliveryId);
    if (d?.state === "evaluated") await updateDelivery(d.id, { state: "superseded", judgement: `afk ${build.sha.slice(0, 7)}'s release was prepared in its place`, finishedAt: new Date().toISOString() });
    await prepareReleaseBuild(b.id, { deployCommit: b.deployCommit, deliveryId: null });
  }
}

/**
 * Prepare a built release for Install now: write afk-deploy to name it, land
 * that through afk-deploy's lander, and evaluate the hub delivery from it.
 * Runs in the background; the panel reads its step. `who` is the ops
 * manager's session, woken for a release a waiting todo needs (AFK-1925,
 * ADR 0085's decision 3 as amended), or afk itself where the Ops policy
 * names it on the hub's lines (AFK-9441): the evaluation records which. No
 * person prepares since AFK-5520; Install now stays a Production approver's
 * press. afk's own promotion clock is nudged once afk's evaluation records,
 * so it stages the release at once. `heldBack` takes back a try that a hold
 * met only after the start would refuse at its evaluation (AFK-9992): the
 * same check is read again just before evaluating, and where it refuses,
 * nothing is evaluated and `heldBack` runs with that hold while `step` is
 * still set.
 */
export async function prepareRelease(buildId: string, who: Requester, opts: { heldBack?: (hold: Hold) => Promise<void> } = {}): Promise<void> {
  if (prep.step) throw new Error(`a release is already being prepared: ${prep.step}`);
  const build = await getReleaseBuild(buildId);
  if (!build || build.state !== "built") throw new Error("that release hasn't built");
  if (build.droppedAt) throw new Error(`afk ${build.sha.slice(0, 7)}'s release was dropped from its cell's Zot at ${build.droppedAt}, superseded, so it can't be prepared: prepare a newer one`);
  const ctx = await releaseContext();
  if (build.productId !== ctx.product.id) throw new Error("that release is another product's");
  // Whatever would refuse the evaluation refuses the prepare first, before it supersedes or writes anything (AFK-4489): a
  // running delivery, a tool's call, and a card on the hub or on a mate in its cluster that holds it (AFK-2419, `personsWaitHolds`). A card on a release
  // prepared before isn't read, since the prepare supersedes that evaluation, and its card with it.
  const { prepareHold } = await import("./proposed-deliveries-prepare");
  const held = await prepareHold(ctx.product, ctx.targetName, build.id, who);
  if (held) throw new Error(`${held.says}: prepare once it ends`);
  if (who.job) await refuseUnderHold(ctx.product, ctx.targetName, build.sha);
  prep.step = "writing afk-deploy";
  prep.since = Date.now();
  prep.error = null;
  prep.buildId = build.id;
  nudge();
  void (async () => {
    try {
      // A rehearsal's pinned release keeps its own tag before this one takes `_prepared` from it (AFK-7102).
      prep.step = "keeping the pinned release in its cell";
      nudge();
      await keepPinned(ctx.product);
      // Supersede the one prepared before: the card holds one at a time.
      await supersedePrepared(build);
      // Kept in the cell that built it whatever builds after it, until another release is prepared (AFK-4096).
      prep.step = "keeping the release in its cell";
      nudge();
      const kept = await keepInCell(build.cellId, PREPARED_TAG, build);
      if (kept.startsWith("✗")) log.warn("release", `afk ${build.sha.slice(0, 7)} ${kept.slice(2)}`);
      const commit = await writeAndLand(ctx, build, (s) => {
        prep.step = s;
        nudge();
      });
      prep.step = `evaluating ${ctx.targetName} at ${commit.slice(0, 7)}`;
      nudge();
      // A hold that came after the start, such as a delivery started in the release target's cluster meanwhile, refuses the
      // evaluation: where the caller takes such a try back (AFK-9992), nothing is evaluated, and the try is handed back before `step` clears.
      const late = opts.heldBack ? await prepareHold(ctx.product, ctx.targetName, build.id, who) : null;
      if (late && opts.heldBack) {
        prep.error = `${late.says}: prepare once it ends`;
        await opts.heldBack(late);
        log.warn("release", `preparing afk ${build.sha.slice(0, 7)} met a hold before evaluating ${ctx.targetName} at ${commit.slice(0, 7)}, so the try isn't counted, and afk prepares it again once the hold ends: ${late.says}`);
        return;
      }
      const d = await evaluateDelivery(ctx.product, ctx.targetName, commit, who);
      await prepareReleaseBuild(build.id, { deployCommit: commit, deliveryId: d.id });
      if (who.job === AFK_PROMOTION_JOB) nudgeClock(PROMOTE_CLOCK);
    } catch (e) {
      prep.error = (e as Error).message;
      log.warn("release", `preparing afk ${build.sha.slice(0, 7)} failed: ${prep.error}`);
    } finally {
      prep.step = null;
      prep.since = null;
      nudge();
    }
  })();
}

/**
 * A session's prepare of a build the ops manager's hold keeps back is
 * refused, as `prepareDue` holds back its wake (AFK-8275): a wake sent
 * before the hold was set still has its session prepare. An open incident
 * among the release target's waiters that the build meets, or an
 * incident's landed commit the release target doesn't run yet, goes past
 * it, told by a prepare wake or not, since the wake stamps those commits
 * just before its session prepares (`pastTheHold`). No person prepares
 * (AFK-5520).
 */
async function refuseUnderHold(product: Product, targetName: string, sha: string): Promise<void> {
  const [{ holdsBuild, incidentWaits, pastTheHold, readReleaseHold }, { releaseWaiters }, { holdUntilWords }] = await Promise.all([
    import("./release-hold"),
    import("./proposed-deliveries"),
    import("./release-hold-words"),
  ]);
  const reading = await readReleaseHold(product.id);
  if (!reading || !(await holdsBuild(product, reading, sha))) return;
  const todos = await listOpenTodosForProduct(product.id);
  const waiters = (await releaseWaiters(product, targetName, sha, todos)).filter((w) => w.wait.target === targetName);
  if (await pastTheHold(product, targetName, reading, sha, incidentWaits(waiters, todos), { woken: async () => false })) return;
  const until = reading.lifted ? `${reading.hold.until.kind === "lands" ? reading.hold.until.ref : "its todo"} landed, but afk ${sha.slice(0, 7)} doesn't carry it` : `it stands until ${holdUntilWords(reading.hold.until)}`;
  throw new Error(`the ops manager's hold on new releases keeps afk ${sha.slice(0, 7)} back: ${until}. ${reading.hold.why} Where this prepare is meant, lift_release_hold first`);
}

/**
 * Write a release into a clone of the installation's repo and commit it.
 * `vet` refuses the write by throwing, and may return a note for the commit.
 * Where the files already name the release, as they do once its preparation
 * has landed, nothing is committed: `changed` is false and `head` is the
 * commit that names it. `deliveredAt` is the commit the hub target was last
 * delivered, whose values name the chart its cells run (AFK-2492); null
 * before any delivery.
 */
export async function commitRelease(
  repo: string,
  dir: string,
  build: Pick<ReleaseBuild, "sha" | "images" | "chart">,
  cell: string,
  env: Record<string, string>,
  vet: (w: ReleaseWrite) => Promise<string | null>,
  deliveredAt: string | null = null,
  staging: { dir: string; deliveredAt: string | null }[] = [],
): Promise<{ changed: boolean; head: string }> {
  const write = async (at: string, delivered: string | null) => {
    const hubEnv = readFileSync(/*turbopackIgnore: true*/ path.join(/*turbopackIgnore: true*/ repo, at, "hub.env"), "utf8");
    const valuesName = /^AFK_HUB_VALUES=("?)([^"\n]+)\1/m.exec(hubEnv)?.[2]?.trim() || "values.yaml";
    const valuesFile = path.join(/*turbopackIgnore: true*/ repo, at, valuesName);
    const w = writeRelease(readFileSync(/*turbopackIgnore: true*/ valuesFile, "utf8"), build, cell, delivered ? await chartAt(repo, delivered, `${at}/${valuesName}`) : null);
    return { w, save: () => (writeFileSync(valuesFile, w.values), writeFileSync(path.join(/*turbopackIgnore: true*/ repo, at, "release.json"), w.releaseJson)) };
  };
  const { w, save } = await write(dir, deliveredAt);
  const unmoved = await vet(w);
  save();
  writeFileSync(path.join(/*turbopackIgnore: true*/ repo, "afk.commit"), w.pin);
  // Each staging step's own directory names the same release (AFK-5514), with the chart its own hub was last delivered.
  for (const s of staging) (await write(s.dir, s.deliveredAt)).save();
  await git(repo, ["add", "-A"]);
  if (!(await git(repo, ["status", "--porcelain"]))) return { changed: false, head: await git(repo, ["rev-parse", "HEAD"]) };
  await git(repo, ["commit", "--quiet", ...releaseMessage(build.sha, w.chart, unmoved).flatMap((p) => ["-m", p])], env);
  return { changed: true, head: await git(repo, ["rev-parse", "HEAD"]) };
}

/**
 * The release commit's message, as `-m` paragraphs: a subject held to the
 * cap (AFK-2218), with afk-cell's version where it fits, and the detail in
 * the body.
 */
export function releaseMessage(sha: string, chart: { version: string; moved: boolean }, unmoved: string | null): string[] {
  const short = sha.slice(0, 12);
  const subject = chart.moved
    ? cappedSubject(`The hub runs afk ${short}'s release and afk-cell ${chart.version} (AFK-638)`, `The hub runs afk ${short}'s release and a new afk-cell (AFK-638)`)
    : cappedSubject(`The hub runs afk ${short}'s release (AFK-638)`, `The hub runs afk ${short}'s release`);
  return [
    subject,
    `afk.commit, afk/hub and the platform images built in its cell${chart.moved ? `, and afk-cell ${chart.version}` : ""}.`,
    ...(unmoved ? [`Not afk-cell: ${unmoved}.`] : []),
  ];
}

/** The cell chart a commit's hub values name; null where git doesn't have the commit or the file, or it names none. */
async function chartAt(repo: string, commit: string, file: string): Promise<DeliveredChart | null> {
  const text = await git(repo, ["show", `${commit}:${file}`]).catch(() => null);
  if (text === null) return null;
  const chart = chartOfValues(parseDocument(text));
  return chart.version ? chart : null;
}

async function writeAndLand(ctx: Awaited<ReturnType<typeof releaseContext>>, build: ReleaseBuild, step: (s: string) => void): Promise<string> {
  const { requestLanding, holdLanding } = await import("./lander");
  const deployBare = bareRepoPath(ctx.product.slug, ctx.deployRepo.name);
  const afkBare = bareRepoPath(ctx.product.slug, ctx.afkRepo.name);
  await prepareBare(deployBare, ctx.deployRepo.localPath);
  await prepareBare(afkBare, ctx.afkRepo.localPath);
  const cell = (await getCell(build.cellId))?.environments?.cell;
  if (!cell) throw new Error("the cell that built this release hasn't said its name (an agent older than AFK-814's)");
  const work = mkdtempSync(path.join(/*turbopackIgnore: true*/ tmpdir(), "afk-release-"));
  try {
    await git(work, ["clone", "--quiet", deployBare, "deploy"]);
    const repo = path.join(/*turbopackIgnore: true*/ work, "deploy");
    const runnerHasMusl = await contains(afkBare, MUSL_RUNNER_COMMIT, build.sha);
    const deliveredAt = (await lastDelivered(ctx.product.id, ctx.targetName))?.version ?? null;
    const staging = await Promise.all(ctx.staging.map(async (s) => ({ dir: s.dir, deliveredAt: (await lastDelivered(ctx.product.id, s.target))?.version ?? null })));
    const written = await commitRelease(repo, ctx.dir, build, cell, gitIdentityEnv("release", await commitDomain()), async (w) => {
      const refused = orderRefusal(runnerHasMusl, w.chart.version, runnerHasMusl ? await chartVersionAt(afkBare, MUSL_RUNNER_COMMIT) : null);
      if (refused) throw new Error(`afk ${build.sha.slice(0, 7)}'s release isn't written: ${refused}`);
      // Every chart change moves its stamped version (AFK-2563), so there is no unmoved chart to note.
      return null;
    }, deliveredAt, staging);
    // Prepared again after its preparation landed (AFK-2039): afk-deploy's main already names it, so nothing lands.
    if (!written.changed) return written.head;
    const short = build.sha.slice(0, 12);
    const branch = `afk-${short}-${Date.now().toString(36)}`;
    await stageRelease(deployBare, repo, branch);
    step(`landing afk-deploy`);
    const base = { productId: ctx.product.id, repoName: ctx.deployRepo.name, sessionId: null, ref: "release", todoRef: null, branch };
    const preview = await requestLanding(base);
    if (!("preview" in preview)) throw new Error("afk-deploy's lander joined a landing it shouldn't have");
    const what = `afk-deploy names afk ${short}'s release, for Install now (AFK-638)`;
    const queued = await requestLanding({ ...base, confirm: { paths: preview.preview.paths, diff: preview.preview.diff, what } });
    if (!("landing" in queued)) throw new Error("afk-deploy's lander didn't queue the release");
    const done = await holdLanding(queued.landing.id, 15 * 60_000);
    if (done?.state !== "landed" || !done.landedSha) throw new Error(`afk-deploy's landing ended ${done?.state ?? "unknown"}: ${JSON.stringify(done?.result ?? {}).slice(0, 1000)}`);
    return done.landedSha;
  } finally {
    await removeTree(work);
  }
}

/**
 * Put a release's commit on afk's remote as `s/release/<branch>`, for the
 * lander. Fetched into the bare repo rather than pushed: its hook takes a
 * push only with a session's token (AFK-3928), as the docs export found.
 */
export async function stageRelease(bare: string, clone: string, branch: string): Promise<void> {
  await git(bare, ["fetch", "--quiet", "--no-tags", clone, `+HEAD:refs/heads/s/release/${branch}`]);
}

/**
 * What Install now on a hub waits on before it may vote (AFK-4353): the
 * prepared delivery's unmet evidence, judged afresh as its confirming call
 * would judge it, each line's label. An overridden line is met. Empty where
 * every line is met, so a press records the approval and confirms.
 */
export async function installWaits(deliveryId: string): Promise<string[]> {
  const ctx = await releaseContext();
  const d = await getDelivery(deliveryId);
  if (!d || d.productId !== ctx.product.id || d.target !== ctx.targetName) throw new Error("that isn't this hub's prepared release");
  const now = await evidenceItemsNow(ctx.product, d);
  if (typeof now === "string") return [now];
  return now.evidence.filter((e) => !e.met).map((e) => e.label);
}

/**
 * Install now on a hub: confirm the prepared delivery, exactly as evaluated,
 * as the person's sign-off. Returns once the press is recorded (AFK-4610),
 * and everything that takes time runs behind it, its step on the panel: the
 * gates judged afresh, then the confirming call's own judging, then the
 * delivery. A gate the fresh judgement finds unmet leaves the delivery
 * evaluated and ends the press with what it waits on; the approval stands,
 * so a press once the gates pass confirms it (AFK-4353).
 */
export async function installRelease(deliveryId: string, presser: Actor): Promise<void> {
  const person = presser.name;
  const ctx = await releaseContext();
  const d = await getDelivery(deliveryId);
  if (!d || d.productId !== ctx.product.id || d.target !== ctx.targetName) throw new Error("that isn't this hub's prepared release");
  if (d.state !== "evaluated") throw new Error(`that delivery is ${d.state}: prepare the release again`);
  const build = (await preparedReleaseBuilds(ctx.product.id)).find((b) => b.deliveryId === d.id);
  if (!build) throw new Error("no release names that delivery");
  const short = build.sha.slice(0, 7);
  if (pressUnderWay(d.id)) throw new Error(`Install now is already installing afk ${short}: the step shows on the panel`);
  const press: Press = { deliveryId: d.id, sha: build.sha, by: person, startedAt: new Date().toISOString(), step: "judging the hub's gates", error: null, done: false };
  pressed.press = press;
  nudge();
  const step = (line: string) => {
    press.step = line;
    nudge();
  };
  const what = `the hub runs afk ${build.sha.slice(0, 12)}'s release, on ${person}'s Install now (AFK-638)`;
  void (async () => {
    const unmet = await installWaits(d.id);
    if (unmet.length) {
      press.error = `Install now didn't start: afk ${short} waits on the hub's gates: ${unmet.join("; ")}. Your approval stands, so pressing again once they pass installs it.`;
      return;
    }
    const o = await confirmDelivery(ctx.product, d.id, { changeSet: d.changeText, what }, { sessionId: null, job: null, person, personId: presser.id }, async () => ({ approved: true }), { onStep: step });
    if (o.state === "drifted" && o.fresh) {
      await prepareReleaseBuild(build.id, { deployCommit: build.deployCommit, deliveryId: o.fresh.id });
      press.deliveryId = o.fresh.id;
      press.error = `Install now didn't start: the hub moved since afk ${short} was prepared, so it was prepared again. Read the change set afresh and press Install now.`;
    }
  })()
    .catch(async (e) => {
      // What failed stays on the row it names (AFK-5422): the prepared delivery's, or a fresh evaluation's that failed after the target moved,
      // which the release then names, so the panel reads it from the row, after a restart too, and the ops wake sweep finds it.
      const kept = keptFailure(await keepConfirmFailure(d.id, [], e).catch(() => e));
      const fresh = (e as { deliveryId?: unknown } | null)?.deliveryId;
      if (typeof fresh === "string" && fresh !== d.id) {
        await prepareReleaseBuild(build.id, { deployCommit: build.deployCommit, deliveryId: fresh }).catch((err) => log.warn("release", `afk ${short}'s release couldn't name delivery ${fresh}: ${(err as Error).message}`));
        press.deliveryId = fresh;
      }
      if (!kept) press.error = `Install now didn't start: ${(e as Error).message}`;
      log.warn("release", `installing afk ${short} failed: ${kept?.failure ?? (e as Error).message}`);
    })
    .finally(() => {
      press.done = true;
      nudge();
    });
}

