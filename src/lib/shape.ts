import { execFile } from "node:child_process";
import { access } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { isMap, parse as parseYaml, parseAllDocuments } from "yaml";
import { listDeliveryChains } from "./store/bound/chains";
import { listClientCredentials, listCredentials } from "./store/bound/credentials";
import { listDeliveryTargets } from "./store/bound/deliveries";
import { listEgressEntries } from "./store/bound/egress";
import type { Product } from "./domain/products";
import { targetRepo } from "./delivery/target-repo";
import { bareRepoPath } from "./git-remote";
import { CHILD_OUTPUT_BYTES, rethrowNamed } from "./child-output";
import { run } from "./run-command";

/**
 * The shape reading (AFK-2425, P1 of AFK-2399's plan): what a product
 * declares it runs, as a view of its architecture has to account for. It
 * writes nothing.
 *
 * - **From each repo, at a commit:** images (a `Dockerfile` or
 *   `Containerfile`), charts (a `Chart.yaml`, standing for its whole
 *   directory, whose templates are never read as manifests), workloads in
 *   plain manifests (Deployment, StatefulSet, DaemonSet, CronJob, Job) and
 *   Compose services. Only git's tree is read, so it works in a bare repo on
 *   afk's remote, the lander's clone or a session's, and asks nothing of the
 *   product beyond its own files.
 * - **From afk's store, as it stands now:** the product's runs, delivery
 *   targets and chains, egress entries, and credentials by variable name,
 *   never a value. The store keeps no history of them by commit.
 *
 * Every item has a stable key and its source paths, so two readings compare
 * item by item (`compareShapes`) and a change's paths map onto the items they
 * touch (`itemsTouching`). Repo items are keyed by repo and path, so a moved
 * file reads as one item removed and one added.
 */

export const SHAPE_KINDS = ["image", "chart", "workload", "compose", "run", "target", "chain", "egress", "credential"] as const;
export type ShapeKind = (typeof SHAPE_KINDS)[number];

/** The manifest kinds counted as workloads. */
export const WORKLOAD_KINDS = ["Deployment", "StatefulSet", "DaemonSet", "CronJob", "Job"] as const;

export interface ShapeItem {
  key: string;
  kind: ShapeKind;
  name: string;
  /** The repo it is read from, or the repo a store item names. */
  repo: string | null;
  /** Its source paths in that repo; one ending in `/` is a directory. Empty for a store item. */
  paths: string[];
  /** What else says what it is (a chart's version, a run's command), compared by `compareShapes`. */
  detail: string | null;
  /** Where it was read: `repo` at that repo's commit, `store` as it stands now. */
  from: "repo" | "store";
}

export interface RepoReading {
  repo: string;
  /** The commit read, or null where the repo or the commit couldn't be found. */
  commit: string | null;
  /** Why it wasn't read, where it wasn't. */
  missing?: string;
  /** Files that look like workload manifests but didn't parse, never guessed at. */
  unread: string[];
}

export interface Shape {
  repos: RepoReading[];
  items: ShapeItem[];
}

/** A file in a tree, with its text where the reading asked for it. */
export interface TreeFile {
  path: string;
  text?: string;
}

const IMAGE = /^(Dockerfile|Containerfile)(\.[^/]+)?$|\.(Dockerfile|Containerfile)$/;
/** A build's ignore file beside its Dockerfile, which builds nothing. */
const IGNORE = /\.(docker|container)ignore$/;
const COMPOSE = /^(docker-)?compose(\.[^/]+)?\.ya?ml$/;
const YAML = /\.ya?ml$/;
const WORKLOAD_LINE = new RegExp(`^kind:\\s*(${WORKLOAD_KINDS.join("|")})\\s*$`, "m");
/**
 * Larger YAML is parsed only where a line names a workload's kind (AFK-8984):
 * a lockfile or fixture of that size names none, and parsing one cost the
 * reading its time, while a large rendered manifest is read whole.
 */
const MAX_YAML_BYTES = 512 * 1024;

const base = (p: string) => p.slice(p.lastIndexOf("/") + 1);
const dirOf = (p: string) => (p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : ".");
const byKey = (a: ShapeItem, b: ShapeItem) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
const exec = promisify(execFile);

/** Which files of a tree the reading needs the text of: charts, Compose files and YAML that may be a manifest. */
export function filesToRead(paths: string[]): string[] {
  const charts = paths.filter((p) => base(p) === "Chart.yaml").map((p) => dirOf(p));
  const inChart = (p: string) => charts.some((d) => d === "." || p.startsWith(`${d}/`));
  return paths.filter((p) => base(p) === "Chart.yaml" || COMPOSE.test(base(p)) || (YAML.test(p) && !inChart(p)));
}

/**
 * Whether a change to these paths can add or remove a repo item: only an
 * image file, a `Chart.yaml`, a Compose file or other YAML is ever one, so a
 * change touching none of them leaves the repo's reading as it was.
 */
export function mayChangeShape(paths: string[]): boolean {
  return paths.some((p) => {
    const name = base(p);
    return (IMAGE.test(name) && !IGNORE.test(name)) || YAML.test(name);
  });
}

/** What one repo's tree declares, from its paths and the texts `filesToRead` named. */
export function shapeOfTree(repo: string, files: TreeFile[]): { items: ShapeItem[]; unread: string[] } {
  const items: ShapeItem[] = [];
  const unread: string[] = [];
  const item = (kind: ShapeKind, at: string, name: string, paths: string[], detail: string | null = null) =>
    items.push({ key: `${kind}:${repo}/${at}`, kind, name, repo, paths, detail, from: "repo" });
  const chartDirs = files.filter((f) => base(f.path) === "Chart.yaml").map((f) => dirOf(f.path));
  const inChart = (p: string) => chartDirs.some((d) => d === "." || p.startsWith(`${d}/`));

  for (const f of files) {
    const name = base(f.path);
    if (IMAGE.test(name) && !IGNORE.test(name)) {
      item("image", f.path, dirOf(f.path), [f.path]);
    } else if (name === "Chart.yaml") {
      const dir = dirOf(f.path);
      const chart = safeYaml(f.text) as { name?: unknown; version?: unknown } | null;
      const chartName = typeof chart?.name === "string" ? chart.name : base(dir);
      item("chart", dir, chartName, [dir === "." ? "" : `${dir}/`], typeof chart?.version === "string" ? `version ${chart.version}` : null);
    } else if (COMPOSE.test(name) && f.text !== undefined) {
      const doc = safeYaml(f.text) as { services?: Record<string, { image?: unknown; build?: unknown }> } | null;
      if (doc === undefined) unread.push(f.path);
      for (const [service, svc] of Object.entries(doc?.services ?? {})) {
        const image = typeof svc?.image === "string" ? `image ${svc.image}` : svc?.build ? "built" : null;
        item("compose", `${f.path}#${service}`, service, [f.path], image);
      }
    } else if (YAML.test(name) && f.text !== undefined && !inChart(f.path)) {
      if (f.text.length > MAX_YAML_BYTES && !WORKLOAD_LINE.test(f.text)) continue;
      const workloads = workloadsOf(f.text);
      if (workloads === null) {
        if (WORKLOAD_LINE.test(f.text)) unread.push(f.path);
        continue;
      }
      for (const w of workloads) item("workload", `${f.path}#${w.kind}/${w.name}`, w.name, [f.path], w.namespace ? `${w.kind} in ${w.namespace}` : w.kind);
    }
  }
  return { items: items.sort(byKey), unread: unread.sort() };
}

/** A YAML document as JS, null when empty, undefined when it doesn't parse. */
function safeYaml(text: string | undefined): unknown {
  if (text === undefined) return null;
  try {
    return parseYaml(text) ?? null;
  } catch {
    return undefined;
  }
}

/** The workloads a manifest stream names, or null where it doesn't parse. */
export function workloadsOf(text: string): { kind: string; name: string; namespace: string | null }[] | null {
  const docs = parseAllDocuments(text);
  if (!Array.isArray(docs) || docs.some((d) => d.errors.length > 0)) return null;
  const out: { kind: string; name: string; namespace: string | null }[] = [];
  // Read by path rather than toJS, which warns on the templated keys some manifests carry.
  for (const d of docs) {
    if (!isMap(d.contents)) continue;
    const kind = d.get("kind");
    const name = d.getIn(["metadata", "name"]);
    const namespace = d.getIn(["metadata", "namespace"]);
    if (!(WORKLOAD_KINDS as readonly unknown[]).includes(kind) || typeof name !== "string") continue;
    out.push({ kind: kind as string, name, namespace: typeof namespace === "string" ? namespace : null });
  }
  return out;
}

/** A ref or commit a caller may name: never an option, never a range. */
export const COMMIT_REF = /^(?!-)[A-Za-z0-9._/@^~-]{1,200}$/;

/** What one repo declares at a commit, read from git alone: a bare repo, the lander's clone or a session's. */
export async function readRepoShape(gitDir: string, repo: string, commit = "HEAD"): Promise<{ reading: RepoReading; items: ShapeItem[] }> {
  // Asked off the thread: a hub's bare repos are on the replicas' shared volume (AFK-14252).
  if (!(await access(/*turbopackIgnore: true*/ gitDir).then(() => true, () => false))) return { reading: { repo, commit: null, missing: "no repo on disk", unread: [] }, items: [] };
  if (!COMMIT_REF.test(commit) || commit.includes("..")) return { reading: { repo, commit: null, missing: `${commit} isn't a commit or ref`, unread: [] }, items: [] };
  const sha = await run("git", ["rev-parse", "--verify", "--quiet", `${commit}^{commit}`], gitDir);
  if (!sha.ok || !sha.stdout) return { reading: { repo, commit: null, missing: `no commit ${commit}`, unread: [] }, items: [] };
  const tree = await run("git", ["ls-tree", "-r", "-l", "-z", sha.stdout], gitDir);
  if (!tree.ok) return { reading: { repo, commit: sha.stdout, missing: tree.stderr, unread: [] }, items: [] };
  const entries = parseTree(tree.stdout);
  const wanted = new Set(filesToRead(entries.map((e) => e.path)));
  const blobs = entries.filter((e) => wanted.has(e.path));
  const texts = await catBlobs(gitDir, blobs.map((b) => b.object));
  const files: TreeFile[] = entries.map((e) => ({ path: e.path, text: texts.get(e.object) }));
  const { items, unread } = shapeOfTree(repo, files);
  return { reading: { repo, commit: sha.stdout, unread }, items };
}

interface TreeEntry {
  object: string;
  size: number;
  path: string;
}

/** `git ls-tree -r -l -z`'s blobs; submodules and links are not files to read. */
function parseTree(out: string): TreeEntry[] {
  const entries: TreeEntry[] = [];
  for (const line of out.split("\0")) {
    const tab = line.indexOf("\t");
    if (tab < 0) continue;
    const [mode, type, object, size] = line.slice(0, tab).trim().split(/\s+/);
    if (type !== "blob" || mode === "120000") continue;
    entries.push({ object, size: Number(size), path: line.slice(tab + 1) });
  }
  return entries;
}

/** Each blob's text by object id, in one `git cat-file --batch`, through `execFile` so the exec relay forks it (AFK-13152). */
async function catBlobs(gitDir: string, objects: string[]): Promise<Map<string, string>> {
  const unique = [...new Set(objects)];
  if (!unique.length) return new Map();
  const p = exec("git", ["cat-file", "--batch"], { cwd: gitDir, encoding: "buffer", maxBuffer: CHILD_OUTPUT_BYTES });
  p.child.stdin?.end(`${unique.join("\n")}\n`);
  let buf: Buffer;
  try {
    buf = (await p).stdout;
  } catch (e) {
    const code = (e as { code?: unknown }).code;
    // A command that never started, or output past the bound, keeps its own error; a non-zero exit is said as before.
    if (typeof code === "string") rethrowNamed(e);
    throw new Error(`git cat-file exited ${code ?? null}`);
  }
  return parseBatch(buf);
}

/** `git cat-file --batch`'s output: each blob's text by object id, a missing one left out. */
function parseBatch(buf: Buffer): Map<string, string> {
  const texts = new Map<string, string>();
  let at = 0;
  while (at < buf.length) {
    const nl = buf.indexOf(10, at);
    if (nl < 0) break;
    const [object, type, size] = buf.subarray(at, nl).toString("utf8").split(" ");
    if (type === "missing") {
      at = nl + 1;
      continue;
    }
    const n = Number(size);
    texts.set(object, buf.subarray(nl + 1, nl + 1 + n).toString("utf8"));
    at = nl + 1 + n + 1;
  }
  return texts;
}

/** What afk's store holds of the product, as it stands now. */
export async function storeShape(product: Product): Promise<ShapeItem[]> {
  const items: ShapeItem[] = [];
  const item = (kind: ShapeKind, key: string, name: string, repo: string | null, detail: string | null) => items.push({ key: `${kind}:${key}`, kind, name, repo, paths: [], detail, from: "store" });
  for (const t of await listDeliveryTargets(product.id)) item("target", t.name, t.name, targetRepo(t), t.spec.kind);
  for (const c of await listDeliveryChains(product.id)) item("chain", c.name, c.name, c.repo, c.spec.steps.map((s) => s.target).join(" then "));
  for (const e of await listEgressEntries(product.id)) item("egress", `${e.host}:${e.port}`, e.host, null, `${e.mode}, port ${e.port}`);
  const credentials = [...(await listCredentials(product.id)).map((c) => ({ c, scope: "product" })), ...(await listClientCredentials(product.clientId)).map((c) => ({ c, scope: "client" }))];
  // A variable set on both is one variable to a session; the product's own wins.
  const seen = new Set<string>();
  for (const { c, scope } of credentials) {
    if (seen.has(c.envVar)) continue;
    seen.add(c.envVar);
    item("credential", c.envVar, c.envVar, null, `set on the ${scope}, for ${[...c.jobs].sort().join(", ") || "no job"}`);
  }
  return items.sort(byKey);
}

/**
 * A product's whole shape: each live repo at the commit `at` names (HEAD by
 * default, which is main in a bare repo on afk's remote), and the store as it
 * stands. `gitDirOf` says where each repo's git is, afk's remote by default;
 * the lander passes its clone.
 */
export async function readShape(product: Product, opts: { at?: Record<string, string>; gitDirOf?: (repo: string) => string } = {}): Promise<Shape> {
  const gitDirOf = opts.gitDirOf ?? ((repo: string) => bareRepoPath(product.slug, repo));
  const repos: RepoReading[] = [];
  const items: ShapeItem[] = [];
  for (const repo of product.repos) {
    const read = await readRepoShape(gitDirOf(repo.name), repo.name, opts.at?.[repo.name] ?? "HEAD");
    repos.push(read.reading);
    items.push(...read.items);
  }
  items.push(...(await storeShape(product)));
  return { repos, items: items.sort(byKey) };
}

export interface ShapeChange {
  added: ShapeItem[];
  removed: ShapeItem[];
  /** Items under the same key whose name, detail or paths differ. */
  changed: { before: ShapeItem; after: ShapeItem }[];
}

/** What a second reading adds, removes and changes, item by item by key. */
export function compareShapes(before: Pick<Shape, "items">, after: Pick<Shape, "items">): ShapeChange {
  const was = new Map(before.items.map((i) => [i.key, i]));
  const is = new Map(after.items.map((i) => [i.key, i]));
  const same = (a: ShapeItem, b: ShapeItem) => a.name === b.name && a.detail === b.detail && a.paths.join("\n") === b.paths.join("\n");
  return {
    added: after.items.filter((i) => !was.has(i.key)),
    removed: before.items.filter((i) => !is.has(i.key)),
    changed: after.items.filter((i) => was.has(i.key) && !same(was.get(i.key)!, i)).map((i) => ({ before: was.get(i.key)!, after: i })),
  };
}

/** The repo items a change's paths in `repo` touch: a file one names, or a file under a directory one names. */
export function itemsTouching(shape: Pick<Shape, "items">, repo: string, paths: string[]): ShapeItem[] {
  const norm = paths.map((p) => path.posix.normalize(p).replace(/^\.\//, ""));
  return shape.items.filter((i) => i.from === "repo" && i.repo === repo && i.paths.some((s) => (s === "" || s.endsWith("/") ? norm.some((p) => p.startsWith(s)) : norm.includes(s))));
}
