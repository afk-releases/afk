import { execFile } from "node:child_process";
import { CHILD_OUTPUT_BYTES, rethrowNamed } from "../child-output";
import { promisify } from "node:util";
import type { Product, ProductRepo } from "../domain/products";
import { fill, installValues, type ClusterSpec, type Fill } from "../environments/spec";
import type { EnvironmentNames } from "../environments/declared";
import { PREVIOUS_DEPTH } from "../agent-images/build";
import { environmentKey } from "../gateway/environment-token";
import { askCell } from "./ask";
import { offerTree, runGateway, runGatewayLifeMs, withdrawTree } from "./checks";
import { BUILDKIT_WAIT_MS, INSTALL_WAIT_MINUTES, type BuiltImage, type CellEnvironments, type EnvExecResult, type EnvSecretArgs, type EnvSecretResult, type EnvironmentAction, secretPutMs } from "./types";

const exec = promisify(execFile);

/**
 * A product's environment in the cell that serves its client (AFK-814,
 * ADR 0070), the hub's side. The hub holds no credential for any cell's
 * cluster, so everything it asks is a task on the cell agent's connection:
 *
 * 1. **Build.** The hub offers the cell the commit's tree (a token good for
 *    that cell alone) and the declaration's images, their args filled; the
 *    agent builds them with the cell's BuildKit into the cell's Zot and
 *    answers with each one's digest.
 * 2. **Install.** The hub fills every placeholder (the images' digests, the
 *    environment's names in the cell) into the chart's `--set`s or the
 *    manifests, which it reads from the commit itself, and offers the
 *    chart's tree; the agent installs them into the environment's own
 *    namespace as its deployer, or into its virtual cluster, rolls them out
 *    and waits for the health path at the environment's public URL.
 * 3. **Acting on it**: restart, stop, its pods' logs, its services for the
 *    card, and removing it, each a short task.
 *
 * The agent computes the namespace and host from the product's slug and
 * the environment itself, so the hub can't point it at another's.
 *
 * A Do's own environment (`do-<ref>`) runs its unlanded branch (AFK-1562):
 * its build carries a token of job `build` and its install one of job
 * `environment`, so where its cell runs a gateway its images build on the
 * client's fenced BuildKit and its pods leave only through the gateway, with
 * its product's allow-list and nothing injected. Integration and demo run
 * main, and carry none.
 */

// Its turn on the cell's BuildKit may be waited for first (AFK-4217), and its ask and gateway token allow for that wait.
const BUILD_OWN_MS = 45 * 60_000;
const BUILD_MS = BUILD_OWN_MS + BUILDKIT_WAIT_MS;

/**
 * How long a fenced environment build waits for the hub (AFK-7862): it
 * keeps its place in its BuildKit's line while the line moves, for as long
 * as its gateway token can still give the build its own 45 minutes once its
 * turn comes, and the hub's ask lasts the token's life.
 */
export function fencedBuildWait(): { turnWait: number; askMs: number } {
  const life = runGatewayLifeMs(BUILD_MS);
  return { turnWait: life - BUILD_OWN_MS, askMs: life };
}
const ACT_MS = 60_000;

/**
 * How long the hub waits for an install (AFK-7861): the chart's own wait,
 * `install_wait` minutes, and 20 more for what goes round it, the virtual
 * cluster's own install (up to 12 minutes, and 3 for its kubeconfig), the
 * rollout and the health path. 30 minutes at the default wait, as it was.
 */
export function installAskMs(waitMinutes: number): number {
  return (waitMinutes + 20) * 60_000;
}

/** Whether an environment runs a branch no review has passed: a Do's own (AFK-1562). */
export function unreviewedEnvironment(env: string): boolean {
  return env.startsWith("do-");
}

/** A cell's report of how it serves environments, from its agent's hello; null where it sent none or nonsense. */
export function readCellEnvironments(v: unknown): CellEnvironments | null {
  if (!v || typeof v !== "object") return null;
  const o = v as Record<string, unknown>;
  const label = (x: unknown) => (typeof x === "string" && /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(x) ? x : null);
  const cell = label(o.cell);
  const domain = typeof o.domain === "string" && /^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/.test(o.domain) && o.domain.length <= 200 ? o.domain : null;
  if (!cell || !domain) return null;
  const ingress = o.ingress === "nginx" ? "nginx" : "gateway";
  const g = o.gateway as Record<string, unknown> | null | undefined;
  const gateway = g && label(g.name) && label(g.namespace) ? { name: String(g.name), namespace: String(g.namespace) } : null;
  return { cell, domain, ingress, gateway };
}

async function git(cwd: string, args: string[]): Promise<string> {
  return (await exec("git", args, { cwd, maxBuffer: CHILD_OUTPUT_BYTES, timeout: 60_000 }).catch(rethrowNamed)).stdout;
}

/** The manifests directory at a commit, each YAML file in name order, filled. */
async function manifestsAt(gitDir: string, sha: string, dir: string, f: Partial<Fill>): Promise<string> {
  const listed = (await git(gitDir, ["ls-tree", "--name-only", `${sha}:${dir}`]).catch(() => "")).split("\n").filter((n) => /\.ya?ml$/.test(n)).sort();
  if (listed.length === 0) throw new Error(`manifests directory ${dir} has no YAML at ${sha.slice(0, 7)}`);
  const docs: string[] = [];
  for (const name of listed) docs.push(fill(await git(gitDir, ["show", `${sha}:${dir}/${name}`]), f));
  return docs.join("\n---\n");
}

/** The first-parent commits before `sha`, nearest first, as far back as `previous` looks. */
export async function commitsBefore(gitDir: string, sha: string): Promise<string[]> {
  const out = await git(gitDir, ["rev-list", "--first-parent", "--skip=1", `--max-count=${PREVIOUS_DEPTH}`, sha]).catch(() => "");
  return out.split("\n").filter((c) => /^[0-9a-f]{40}$/.test(c));
}

export interface CellDeploy {
  product: Product;
  env: string;
  spec: ClusterSpec;
  names: EnvironmentNames;
  fileRepo: ProductRepo;
  sha: string;
  count: number;
  chart: { repo: ProductRepo; sha: string } | null;
  step: (s: string) => Promise<void>;
  log: string[];
  /** Where a repo's commits are read: afk's remote, or the checkout where there is none. */
  gitDir: (repo: ProductRepo) => string;
  /** The environment's record, which its gateway tokens name, so the gateway's log names it (AFK-1562). */
  runId: string;
  /** Its images built already, by name (afk's release, AFK-1842, AFK-4395): the cell builds only the declaration's others. */
  prebuilt?: Record<string, BuiltImage>;
  /** `${install.NAME}` values in place of the installation's: a copy's release toolchain (AFK-4392). */
  install?: Record<string, string>;
  /** Called with each image by its pull reference once the builds are done, just before the cell is asked to install them (AFK-11168), since an install that fails or whose task is lost may still leave them running. */
  installing?: (images: Record<string, string>) => Promise<void>;
}

/** What {@link buildInCell} builds: images an environment declares, at a commit of the repo carrying the declaration. */
export interface CellBuild {
  product: Product;
  /** Which environment: a Do's own (`do-…`) builds fenced, as an unreviewed branch's do (AFK-1562). */
  env: string;
  cellId: string;
  fileRepo: ProductRepo;
  sha: string;
  images: ClusterSpec["images"];
  /** What the images' args are filled from. */
  f: Partial<Fill>;
  gitDir: (repo: ProductRepo) => string;
  /** The record its gateway token names, so the gateway's log names it. */
  runId: string;
  /** What the build says while it waits for its BuildKit's turn (AFK-4217). */
  progress?: (output: string) => void;
}

/**
 * Build an environment's images at a commit in the cell that serves its
 * client, installing nothing: a deploy's first step, and the vulnerability
 * monitor's build of a product's main where no delivered image stands for
 * it (AFK-10394). Answers with each image by digest, and the build's output.
 */
export async function buildInCell(b: CellBuild): Promise<{ images: Record<string, BuiltImage>; output: string }> {
  const fenced = unreviewedEnvironment(b.env);
  const tree = offerTree(b.cellId, b.gitDir(b.fileRepo), b.sha);
  try {
    const built = await askCell(
      b.cellId,
      {
        action: "env-build",
        args: {
          clientId: b.product.clientId,
          product: b.product.slug,
          env: b.env,
          sha: b.sha,
          tree,
          // Its RUN steps leave through the cell's gateway with this build's own token, and it keeps its place in line while that can still cover it (AFK-7862).
          ...(fenced ? { gateway: runGateway({ job: "build", runId: b.runId, clientId: b.product.clientId, productId: b.product.id, ttlMs: BUILD_MS }), turnWait: fencedBuildWait().turnWait } : {}),
          images: await Promise.all(
            b.images.map(async (i) => ({
              ...i,
              args: Object.fromEntries(Object.entries(i.args).map(([k, v]) => [k, fill(v, b.f)])),
              // An image taking `previous` (AFK-1080): the commits before, nearest first, whose image the cell looks for in its Zot.
              ...(Object.values(i.contexts ?? {}).includes("previous") ? { before: await commitsBefore(b.gitDir(b.fileRepo), b.sha) } : {}),
            })),
          ),
        },
      },
      fenced ? fencedBuildWait().askMs : BUILD_MS,
      (p) => {
        if (typeof p.output === "string" && p.output) b.progress?.(p.output);
      },
    );
    return { images: built.images, output: String(built.output ?? "") };
  } finally {
    withdrawTree(tree);
  }
}

/** Build and install an environment in its client's cell. Answers with the images it runs. */
export async function deployInCell(d: CellDeploy): Promise<Record<string, string>> {
  if (d.names.place.kind !== "cell") throw new Error("not in a cell");
  const cellId = d.names.place.cellId;
  const clientId = d.product.clientId;
  const base = { clientId, product: d.product.slug, env: d.env };
  const fenced = unreviewedEnvironment(d.env);
  const token = (job: "build" | "environment", ttlMs: number) => runGateway({ job, runId: d.runId, clientId, productId: d.product.id, ttlMs });
  const tokens: string[] = [];
  const offer = (repo: ProductRepo, sha: string) => {
    const t = offerTree(cellId, d.gitDir(repo), sha);
    tokens.push(t);
    return t;
  };
  // One wait, worked out once: the agent's helm `--timeout` and the chart's `${install_wait}` (AFK-10057).
  const wait = d.spec.installWait ?? INSTALL_WAIT_MINUTES;
  try {
    const f: Partial<Fill> = {
      sha: d.sha,
      count: d.count,
      env: d.env,
      namespace: d.names.namespace,
      host: d.names.host,
      port: d.names.port,
      scheme: d.names.scheme,
      gateway: d.names.gateway,
      images: {},
      hub: { "environment-key": environmentKey() },
      installWait: wait,
      ...(d.install ? { install: { ...installValues(), ...d.install } } : {}),
    };
    // Taken from a release (AFK-1842, AFK-4395): the cell builds only the rest.
    f.images = { ...(d.prebuilt ?? {}) } as NonNullable<Fill["images"]>;
    const toBuild = d.spec.images.filter((i) => !d.prebuilt?.[i.name]);
    if (toBuild.length > 0) {
      await d.step(`building ${toBuild.map((i) => i.name).join(", ")} in its cell`);
      const built = await buildInCell({
        product: d.product,
        env: d.env,
        cellId,
        fileRepo: d.fileRepo,
        sha: d.sha,
        images: toBuild,
        f,
        gitDir: d.gitDir,
        runId: d.runId,
        // A build waiting for its BuildKit's turn says so as the step (AFK-4217), as a build waiting for room in the VM does.
        progress: (output) => void d.step(`building ${toBuild.map((i) => i.name).join(", ")} in its cell: ${output}`),
      });
      d.log.push(built.output);
      f.images = { ...f.images, ...(built.images as NonNullable<Fill["images"]>) };
    }
    const o = d.spec.overrides.integration;
    let install: Record<string, unknown>;
    if (d.spec.deploy.kind === "chart") {
      const set = { ...d.spec.deploy.set, ...o.set };
      const chart = d.chart ?? { repo: d.fileRepo, sha: d.sha };
      install = {
        tree: offer(chart.repo, chart.sha),
        chart: {
          path: d.spec.deploy.path,
          values: [...d.spec.deploy.values, ...o.values],
          set: Object.entries(set).map(([k, v]) => `${k}=${fill(v, f).replace(/,/g, "\\,")}`),
        },
      };
    } else {
      const repo = d.chart ?? { repo: d.fileRepo, sha: d.sha };
      install = { manifests: await manifestsAt(d.gitDir(repo.repo), repo.sha, d.spec.deploy.path.replace(/\/+$/, ""), f) };
    }
    await d.step(`installing in ${d.names.namespace}${d.spec.virtual ? ", in its virtual cluster" : ""}`);
    // Its pods' way out, until a redeploy mints another: as long as a token lives.
    const gateway = fenced ? { gateway: token("environment", 14 * 24 * 3600_000) } : {};
    const images = Object.fromEntries(Object.entries(f.images ?? {}).map(([name, i]) => [name, i.ref]));
    await d.installing?.(images);
    const done = await askCell(cellId, { action: "env-install", args: { ...base, ...install, virtual: d.spec.virtual, health: d.spec.health, wait, ...gateway } }, installAskMs(wait));
    d.log.push(String(done.output ?? ""));
    return images;
  } finally {
    for (const t of tokens) withdrawTree(t);
  }
}

/** Restart, stop, read or remove an environment in its client's cell. */
export function actInCell(
  names: EnvironmentNames,
  product: Pick<Product, "clientId" | "slug">,
  env: string,
  action: Exclude<EnvironmentAction, "env-build" | "env-install" | "env-exec" | "env-secret" | "env-hold">,
  extra: { virtual?: boolean; pod?: string; sinceSeconds?: number; tailLines?: number } = {},
): Promise<Record<string, unknown>> {
  if (names.place.kind !== "cell") throw new Error("not in a cell");
  return askCell(names.place.cellId, { action, args: { clientId: product.clientId, product: product.slug, env, ...extra } }, ACT_MS);
}

/** One command in a workload of an environment in its client's cell (AFK-4977), given `limitMs` to run, and a minute more to answer. */
export function execInCell(
  names: EnvironmentNames,
  product: Pick<Product, "clientId" | "slug">,
  env: string,
  run: { workload: string; container: string | null; command: string[]; limitMs: number; virtual?: boolean },
): Promise<EnvExecResult> {
  if (names.place.kind !== "cell") throw new Error("not in a cell");
  return askCell(names.place.cellId, { action: "env-exec", args: { clientId: product.clientId, product: product.slug, env, ...run } }, run.limitMs + ACT_MS);
}

/** Values into one Secret of a Do's own copy in its client's cell (AFK-7610), given `limitMs` for its restarts, and a minute more to answer. */
export function secretInCell(
  names: EnvironmentNames,
  product: Pick<Product, "clientId" | "slug">,
  env: string,
  put: Omit<EnvSecretArgs, "clientId" | "product" | "env">,
): Promise<EnvSecretResult> {
  if (names.place.kind !== "cell") throw new Error("not in a cell");
  return askCell(names.place.cellId, { action: "env-secret", args: { clientId: product.clientId, product: product.slug, env, ...put } }, secretPutMs(put) + ACT_MS);
}
