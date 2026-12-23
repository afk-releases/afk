/**
 * The suite reach reading before a change Verify's round (AFK-14849,
 * Verification standard rule 6.11): each run-time import a branch adds to a
 * module whose change reaches more than half the suite's time at the head,
 * read for the reach of the module it imports at the merge base and at the
 * head. Reach is the share of the suite's time in the test files that reach
 * a module through imports that run, at load or lazily, as the codebase
 * pass's `reach.mjs` reads it; type-only imports are erased and never count.
 *
 * It runs in `worker.mts`, by Node's type stripping, so it imports by `.ts`
 * path, and takes `reach.mjs` handed in, since the layers read no file under
 * `plugin/`. It reads git itself, through child processes each bounded by
 * `timeoutMs`, so it never holds the worker past the gate's bound.
 */
import { execFile, spawn } from "node:child_process";

/** One module's imports by kind, as `reach.mjs` reads them. */
export type Import = { specifier: string; kind: "load" | "lazy" | "type" };
/** A kinded graph: each module to the modules it imports, by kind. */
export type Kinded = Record<string, { load: string[]; lazy: string[]; type: string[] }>;

/** What the reading takes of `reach.mjs`: its import reading, its graph and its readings. */
export interface ReachLib {
  TEST_PATH: RegExp;
  importsOf: (text: string) => Import[];
  graphOf: (root: string, files: string[], importsOfFile: (f: string) => Import[], paths: unknown) => Kinded;
  pathsOfConfig: (root: string, text: string) => unknown;
  readingsOf: (graph: Kinded) => { load?: Map<string, string[]>; run?: Map<string, string[]> };
  reach: (edges: Map<string, string[]>, from: string) => Set<string>;
}

/** The share of the suite's time past which a module is wide (rule 6.11's half). */
export const WIDE_SHARE = 0.5;

/** One import the reading found widening the module it imports past half the suite's time. */
export interface WideningImport {
  importer: string;
  imported: string;
  /** The importer's reach at the head. */
  importerShare: number;
  /** The imported module's reach at the merge base and at the head. */
  base: number;
  head: number;
}

/** What the reading found: the imports that widen, how many added imports it read, and how many the branch adds in all. */
export interface ReachReading {
  widening: WideningImport[];
  read: number;
  added: number;
}

/** The files the graph reads: source, no declaration, nothing under a package or a hidden directory, as the suite's selection reads them (`scripts/suite-select/graph.mts`). */
const SOURCE = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
export function isModule(p: string): boolean {
  return SOURCE.test(p) && !/\.d\.(m|c)?ts$/.test(p) && !/(^|\/)(node_modules|\.[^/]*)\//.test(p);
}

/** A file the graph reads at a commit: a module, or the tsconfig.json whose paths resolve specifiers. */
const isRead = (p: string) => isModule(p) || p === "tsconfig.json";

/**
 * The most a tree listing may print: 32 MiB, forty times afk's (8,141 files
 * in 0.8 MB at 492166f, 23 Dec 2026), about 330,000 files. A tree past it
 * fails the reading, which opens the round with its notice, rather than
 * grow the hub's process with the listing.
 */
export const LISTING_MAX_BYTES = 32 * 2 ** 20;

/** git's stdout in `git` as text, within `timeoutMs` and {@link LISTING_MAX_BYTES}. */
function gitOut(git: string, args: string[], timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile("git", args, { cwd: git, timeout: timeoutMs, encoding: "utf8", maxBuffer: LISTING_MAX_BYTES }, (e, out) => (e ? reject(new Error(`git ${args[0]} failed: ${e.message.slice(0, 300)}`)) : resolve(out)));
  });
}

/** The modules at a commit, and the tsconfig.json whose paths resolve specifiers, each with its blob. */
async function filesAt(repo: Repo, commit: string): Promise<Map<string, string>> {
  const out = await gitOut(repo.git, ["ls-tree", "-r", "--full-tree", commit], repo.timeoutMs);
  const files = new Map<string, string>();
  for (const line of out.split("\n")) {
    const m = /^\d+ blob ([0-9a-f]+)\t(.+)$/.exec(line);
    if (m && isRead(m[2]!)) files.set(m[2]!, m[1]!);
  }
  return files;
}

/** The repo the reading asks, and how long each git child may run. */
export interface Repo {
  git: string;
  timeoutMs: number;
}

/**
 * Each blob's imports, read in one `git cat-file --batch` as its output
 * streams: each blob's text is read the moment it is whole and dropped, so
 * the process holds one blob and the chunk after it, never the tree. On
 * afk's tree (5,378 blobs, 60.5 MiB, 23 Dec 2026) holding the whole output
 * took the process 410 MB past its start, outside the worker's heap cap.
 * The texts of `kept` (the tsconfig.json files) are kept beside them.
 */
function blobImports(lib: ReachLib, repo: Repo, blobs: string[], kept: ReadonlySet<string>): Promise<{ imports: Map<string, Import[]>; texts: Map<string, string> }> {
  const imports = new Map<string, Import[]>();
  const texts = new Map<string, string>();
  // Copied through JSON, since each specifier the reading matched is a slice that would keep its whole file's text alive.
  const read = (blob: string, text: string) => (kept.has(blob) ? texts.set(blob, text) : imports.set(blob, JSON.parse(JSON.stringify(lib.importsOf(text))) as Import[]));
  return new Promise((resolve, reject) => {
    const child = spawn("git", ["cat-file", "--batch"], { cwd: repo.git, timeout: repo.timeoutMs });
    const cut = blobCutter(blobs, read);
    child.stdout.on("data", (b: Buffer) => cut(b));
    child.on("error", reject);
    child.on("close", (code, signal) => (code === 0 ? resolve({ imports, texts }) : reject(new Error(`git cat-file exited ${code ?? signal}`))));
    child.stdin.end(`${blobs.join("\n")}\n`);
  });
}

/**
 * A reader of `git cat-file --batch`'s output, a chunk at a time: each
 * `<id> blob <size>` header and the text after it handed to `read` with the
 * blob it answers, in the order `blobs` asked, keeping only what follows the
 * last whole blob.
 */
export function blobCutter(blobs: readonly string[], read: (blob: string, text: string) => void): (chunk: Buffer) => void {
  let pending: Buffer = Buffer.alloc(0);
  let next = 0;
  return (chunk) => {
    pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;
    for (;;) {
      const nl = pending.indexOf(10);
      if (nl < 0) return;
      const size = Number(pending.subarray(0, nl).toString().split(" ")[2]);
      // A blob git answers `missing` has no size and no text: it reads as no file.
      if (Number.isNaN(size)) {
        next++;
        pending = pending.subarray(nl + 1);
        continue;
      }
      if (pending.length < nl + 1 + size + 1) return;
      read(blobs[next++]!, pending.subarray(nl + 1, nl + 1 + size).toString("utf8"));
      pending = pending.subarray(nl + 1 + size + 1);
    }
  };
}

/**
 * The run reading of the graph at the merge base and at the head, from the
 * repo `git`, each blob's imports read once whichever commit holds it; the
 * modules the base holds beside it.
 */
export async function graphsOf(lib: ReachLib, repo: Repo, change: { base: string; head: string }): Promise<Graphs> {
  const [atBase, atHead] = await Promise.all([filesAt(repo, change.base), filesAt(repo, change.head)]);
  const configs = new Set([atBase.get("tsconfig.json"), atHead.get("tsconfig.json")].filter((b): b is string => b !== undefined));
  const { imports, texts } = await blobImports(lib, repo, [...new Set([...atBase.values(), ...atHead.values()])], configs);
  const runOf = (files: Map<string, string>) => {
    const root = "/repo";
    const config = files.get("tsconfig.json");
    const paths = lib.pathsOfConfig(root, config ? texts.get(config)! : "{}");
    const modules = [...files.keys()].filter(isModule).sort();
    // A graph with no module is read as an untyped one, whose readings hold no `run`.
    return lib.readingsOf(lib.graphOf(root, modules, (f) => imports.get(files.get(f)!) ?? [], paths)).run ?? new Map<string, string[]>();
  };
  return { base: runOf(atBase), head: runOf(atHead), baseModules: new Set([...atBase.keys()].filter(isModule)) };
}

/** Both commits' run readings, and the modules the base holds. */
export interface Graphs {
  base: Map<string, string[]>;
  head: Map<string, string[]>;
  baseModules: ReadonlySet<string>;
}

/** Each module to the modules that import it. */
function reversed(edges: Map<string, string[]>): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const [from, tos] of edges) {
    for (const to of tos) {
      const into = out.get(to);
      if (into) into.push(from);
      else out.set(to, [from]);
    }
  }
  return out;
}

/**
 * The share of the suite's time in test files that reach `module` through
 * `back` (the reversed run reading), or that are `module`, as `reach.mjs`'s
 * `suiteReach` reads one landing that changed it.
 */
function shareOf(lib: ReachLib, suite: { back: Map<string, string[]>; times: ReadonlyMap<string, number>; total: number }, module: string): number {
  let ms = 0;
  for (const t of lib.reach(suite.back, module)) ms += suite.times.get(t) ?? 0;
  return ms / suite.total;
}

/**
 * The imports the head's run reading adds to a module that isn't a test, of
 * a module the base already holds: a module new on the branch is a leaf
 * made for its names, which is rule 6.11's fix, never what it reads.
 */
export function addedImports(lib: ReachLib, graphs: Graphs): { importer: string; imported: string }[] {
  const out: { importer: string; imported: string }[] = [];
  const held = (m: string) => graphs.baseModules.has(m) && !lib.TEST_PATH.test(m);
  for (const [importer, tos] of graphs.head) {
    if (lib.TEST_PATH.test(importer)) continue;
    const had = new Set(graphs.base.get(importer) ?? []);
    for (const imported of tos.filter(held)) if (!had.has(imported)) out.push({ importer, imported });
  }
  return out.sort((a, b) => (a.importer + a.imported < b.importer + b.imported ? -1 : 1));
}

/**
 * Rule 6.11's reading of the added imports: each whose importer reaches
 * more than half the suite's time at the head is read for the imported
 * module's reach at both ends, and widens where that goes from half or less
 * to more than half. Each commit's graph is reversed once, so the reading
 * costs one pass a commit however many imports it reads.
 */
export function wideningImports(lib: ReachLib, graphs: Graphs, times: ReadonlyMap<string, number>): ReachReading {
  const total = [...times.values()].reduce((a, b) => a + b, 0);
  const added = addedImports(lib, graphs);
  if (added.length === 0 || total === 0) return { widening: [], read: 0, added: added.length };
  const atHead = { back: reversed(graphs.head), times, total };
  const atBase = { back: reversed(graphs.base), times, total };
  const widening: WideningImport[] = [];
  let read = 0;
  for (const { importer, imported } of added) {
    const importerShare = shareOf(lib, atHead, importer);
    if (importerShare <= WIDE_SHARE) continue;
    read++;
    const base = shareOf(lib, atBase, imported);
    const head = shareOf(lib, atHead, imported);
    if (base <= WIDE_SHARE && head > WIDE_SHARE) widening.push({ importer, imported, importerShare, base, head });
  }
  return { widening, read, added: added.length };
}
