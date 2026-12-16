import { execFile } from "node:child_process";
import { CHILD_OUTPUT_BYTES, rethrowNamed } from "../child-output";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { imageOfInputs } from "../store/bound/images";
import { listProducts } from "../store/bound/products";
import { isPlatformProduct } from "../history/reach";
import type { AgentImage } from "../domain/delivery-chains";
import type { Product, ProductRepo } from "../domain/products";
import { bareRepoPath, prepareBare } from "../git-remote";
import { holdsAfkOwn, kvRead, openBaoConfig, serverLogin } from "../openbao";
import { shellEnv } from "../shell-env";
import { dockerfileSources } from "./devcontainer";
import { removeTree } from "../remove-tree";

/**
 * What agent images' builds share (AFK-641, ADR 0061): Zot's sign-ins and
 * addresses, the checkouts a delivery builds from, and the hash of an
 * image's inputs, by which the same inputs are never built twice. A hub's
 * release train builds afk's images, and its cells the toolchains
 * (`cells/release.ts`, `cells/toolchains.ts`); no server builds one itself
 * (AFK-2282).
 */

const exec = promisify(execFile);

/** Bumped when what afk derives from a devcontainer.json changes, so every toolchain rebuilds once. */
export const BUILDER_VERSION = "1";

/** Where BuildKit pushes: Zot's in-cluster name. */
export const ZOT_PUSH_HOST = "zot.zot.svc.cluster.local:5000";
/** Where a pod's image is pulled from: the node's Docker reaches Zot on its loopback. */
export const ZOT_PULL_HOST = "127.0.0.1:5050";
const RUNNER_DOCKERFILE_DIR = "images/runner";

/** Whether this instance builds agent images at all. */
export function imagesEnabled(): boolean {
  if (process.env.AFK_IMAGES === "1") return true;
  if (process.env.AFK_IMAGES === "0" || process.env.VITEST) return false;
  return holdsAfkOwn();
}

/* ---------- running things ---------- */

async function run(cmd: string, args: string[], opts: { cwd?: string; env?: Record<string, string>; timeout?: number } = {}) {
  try {
    const { stdout, stderr } = await exec(cmd, args, {
      cwd: opts.cwd,
      env: (opts.env ?? process.env) as NodeJS.ProcessEnv,
      timeout: opts.timeout ?? 300_000,
      maxBuffer: CHILD_OUTPUT_BYTES,
    }).catch(rethrowNamed);
    return { ok: true, stdout: stdout.trim(), stderr: stderr.trim() };
  } catch (e) {
    const err = e as { stdout?: string; stderr?: string; message: string };
    return { ok: false, stdout: (err.stdout ?? "").trim(), stderr: (err.stderr || err.message).trim() };
  }
}

async function git(args: string[], cwd: string): Promise<string> {
  const r = await run("git", args, { cwd });
  if (!r.ok) throw new Error(`git ${args[0]} failed: ${r.stderr}`);
  return r.stdout;
}

/* ---------- Zot's sign-ins ---------- */

interface Login {
  username: string;
  password: string;
}

/**
 * Zot's `push` sign-in: from OpenBao (`delivery/build/zot-push`, which the
 * real board's server policy reads), or, on an instance with no OpenBao of
 * its own that was started with AFK_IMAGES=1, from the cluster's Secret.
 */
async function pushLogin(shell: Record<string, string>): Promise<Login> {
  const config = openBaoConfig();
  if (config && holdsAfkOwn(config)) {
    const data = await kvRead(await serverLogin(config), "delivery", "build/zot-push", config);
    if (!data?.username || !data?.password) throw new Error("OpenBao has no delivery/build/zot-push");
    return { username: data.username, password: data.password };
  }
  const r = await run("kubectl", ["--context", "colima", "-n", "zot", "get", "secret", "zot-push", "-o", "jsonpath={.data.username} {.data.password}"], { env: shell });
  if (!r.ok) throw new Error(`Zot's push sign-in is not readable: ${r.stderr}`);
  const [u, p] = r.stdout.split(" ").map((b) => Buffer.from(b, "base64").toString());
  return { username: u, password: p };
}

/**
 * Zot's push sign-in, for a delivery whose target registry is afk's own Zot
 * (the integration tier's fixture targets, AFK-636): the same delivery
 * secret the lander's build push uses.
 */
export async function zotPushLogin(): Promise<Login> {
  return pushLogin(await shellEnv().catch(() => ({ ...(process.env as Record<string, string>) })));
}

/**
 * Zot's `deliver` sign-in (AFK-1144): the one user that may write and delete
 * in `delivered/**`, read only by afk's delivery code, for a delivery's copy
 * into afk's own Zot and the retention after it. Null where it doesn't exist
 * yet (OpenBao has no delivery/build/zot-deliver, or the cluster no Secret
 * zot-deliver), so a delivery copies as `push` and frees nothing.
 */
export async function zotDeliverLogin(): Promise<Login | null> {
  const config = openBaoConfig();
  if (config && holdsAfkOwn(config)) {
    const data = await kvRead(await serverLogin(config), "delivery", "build/zot-deliver", config).catch(() => null);
    return data?.username && data?.password ? { username: data.username, password: data.password } : null;
  }
  const shell = await shellEnv().catch(() => ({ ...(process.env as Record<string, string>) }));
  const r = await run("kubectl", ["--context", "colima", "-n", "zot", "get", "secret", "zot-deliver", "-o", "jsonpath={.data.username} {.data.password}"], { env: shell });
  if (!r.ok) return null;
  const [u, p] = r.stdout.split(" ").map((b) => Buffer.from(b, "base64").toString());
  return u && p ? { username: u, password: p } : null;
}

/* ---------- clones ---------- */

/**
 * A checkout of exactly `sha` into `into`, for a caller that removes it once
 * its call returns: a delivery's (AFK-4765). Made afresh each time, it shares
 * the bare repo's objects through git's alternates rather than fetching or
 * copying any, so it holds the commit's tree and no branch's objects: a
 * fetch of every branch onto afk-home filled it in AFK-4764. One that fails
 * part-way is removed before the error is thrown.
 */
export async function treeCheckout(product: Product, repo: ProductRepo, sha: string, into: string): Promise<{ dir: string; sha: string }> {
  const bare = bareRepoPath(product.slug, repo.name);
  await prepareBare(bare, repo.localPath);
  await removeTree(into);
  await mkdir(/*turbopackIgnore: true*/ path.dirname(into), { recursive: true });
  try {
    await git(["clone", "--quiet", "--shared", "--no-checkout", "--single-branch", "--no-tags", bare, into], path.dirname(into));
    await git(["checkout", "--quiet", "--force", "--detach", sha], into);
  } catch (e) {
    await removeTree(into);
    throw e;
  }
  return { dir: into, sha };
}

/**
 * A hash of what `paths` hold at `rev` (HEAD) of the repo at `dir`, a
 * checkout or a bare repo: git's own object ids, so it costs no reading.
 */
export async function inputsOf(dir: string, paths: string[], extra: string[] = [], rev = "HEAD"): Promise<string> {
  const h = createHash("sha256").update(`afk-images/${BUILDER_VERSION}\n`);
  const sorted = [...new Set(paths)].sort();
  const ids = await objectIds(dir, rev, sorted);
  for (const p of sorted) h.update(`${p}=${ids.get(p) ?? "absent"}\n`);
  for (const e of extra) h.update(`${e}\n`);
  return h.digest("hex").slice(0, 32);
}

/**
 * Each path's object id at `rev`, as `git rev-parse <rev>:<path>` prints it,
 * missing where it prints none (AFK-12664): one `git cat-file --batch-check`
 * for them all, where a rev-parse each forked git once a path. cat-file finds
 * only objects the repo holds, where rev-parse names a submodule's commit
 * too, so the paths it misses are asked of one `git ls-tree`, whose entries
 * name a submodule's commit.
 */
async function objectIds(dir: string, rev: string, paths: string[]): Promise<Map<string, string>> {
  const ids = new Map<string, string>();
  if (paths.length === 0) return ids;
  // A path across lines would shift every answer after it: it is sent as a blank line, which git answers as missing.
  const names = paths.map((p) => (p.includes("\n") ? "" : `${rev}:${p === "." ? "" : p}`));
  const found = (await gitWith(dir, ["cat-file", "--batch-check=%(objectname)"], names.map((n) => `${n}\n`).join(""))).split("\n");
  // A name git can't find comes back as "<name> missing" (or "ambiguous"), never as an id.
  paths.forEach((p, i) => /^[0-9a-f]{40}([0-9a-f]{24})?$/.test(found[i] ?? "") && ids.set(p, found[i]));
  const missed = paths.filter((p) => !ids.has(p) && p !== "." && !p.includes("\n"));
  if (missed.length === 0) return ids;
  const wanted = new Set(missed);
  for (const entry of (await gitWith(dir, ["--literal-pathspecs", "ls-tree", "-z", "--full-tree", rev, "--", ...missed])).split("\0")) {
    const m = /^160000 commit ([0-9a-f]+)\t([\s\S]*)$/.exec(entry);
    if (m && wanted.has(m[2])) ids.set(m[2], m[1]);
  }
  return ids;
}

/** What git prints given `input`, or nothing where it fails. */
function gitWith(cwd: string, args: string[], input?: string): Promise<string> {
  return new Promise((resolve) => {
    const child = execFile("git", args, { cwd, timeout: 300_000, maxBuffer: CHILD_OUTPUT_BYTES, encoding: "utf8" }, (err, stdout) => resolve(err ? "" : stdout));
    // A git that exits without reading its input (not a repo) closes the pipe under us: its exit says what happened.
    child.stdin?.on("error", () => {});
    child.stdin?.end(input ?? "");
  });
}

/** How far back along main `previous` looks for the image before, as a client product's image.yml did. */
export const PREVIOUS_DEPTH = 25;

/* ---------- a delivery's own images (AFK-1195) ---------- */

/**
 * The Zot repository a delivery's own builds for a target go to, each image
 * one level below it: `products/<slug>/delivery-<target>/<image>`. Apart from
 * `env-<image>`, so an environment's `previous` never meets an image built for
 * another platform (or, with AFK-1168, with a target's secret), and a target's
 * `previous` is its own.
 */
export function deliveryRepository(productSlug: string, target: string): string {
  const label = (x: string) => x.toLowerCase().replace(/[^a-z0-9._-]+/g, "-");
  return `products/${label(productSlug)}/delivery-${label(target)}`;
}

/** A build secret a delivery's own build mounts (AFK-1168): its reference, and the value read for this build alone. */
export interface DeliveryBuildSecret {
  ref: string;
  value: string;
}

/* ---------- what gets built ---------- */

/** afk's own product and repo, whose commits the runner and the default image are built from. */
async function afkRepo(): Promise<{ product: Product; repo: ProductRepo } | null> {
  const product = (await listProducts("active")).find(isPlatformProduct);
  const repo = product?.repos.find((r) => r.name === "afk" && r.cloned);
  return product && repo ? { product, repo } : null;
}

/**
 * The runner's inputs at an afk commit (AFK-792): the files its Dockerfile
 * copies, its dockerignore and the Dockerfile itself, read from git at
 * `rev` in `dir` (a checkout or the bare repo). A commit that changes none of
 * them has the runner of the last commit that did, so most landings build no
 * runner. Before AFK-792 the runner was keyed by its commit, and every
 * landing built one.
 */
export async function runnerInputs(dir: string, rev: string): Promise<string> {
  const dockerfile = `${RUNNER_DOCKERFILE_DIR}/Dockerfile`;
  const text = await run("git", ["show", `${rev}:${dockerfile}`], { cwd: dir });
  const sources = text.ok ? dockerfileSources(text.stdout) : null;
  return inputsOf(dir, [dockerfile, `${dockerfile}.dockerignore`, ...(sources ?? ["."])], ["runner"], rev);
}

/** The built runner whose inputs are those of afk's commit `sha`, read from afk's bare repo; null where none is. */
export async function runnerOfCommit(sha: string): Promise<AgentImage | null> {
  const afk = await afkRepo();
  if (!afk) return null;
  const bare = bareRepoPath(afk.product.slug, afk.repo.name);
  if (!existsSync(/*turbopackIgnore: true*/ bare)) return null;
  const image = await imageOfInputs({ kind: "runner" }, await runnerInputs(bare, sha));
  return image?.state === "built" ? image : null;
}
