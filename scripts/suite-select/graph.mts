/**
 * The import graph the suite's selection follows (AFK-11877): reach.mjs's,
 * the one a codebase pass reads Change reach by and `pass-reach.test.ts`
 * pins against `import-structure.ts`, read from the working tree or from a
 * commit in git, so the replay can read each landing's base as it stood.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";

type Kinded = Record<string, { load: string[]; lazy: string[]; type: string[] }>;
type Import = { specifier: string; kind: "load" | "lazy" | "type" };
/** reach.mjs, by its path: plain JavaScript a codebase pass runs as it is, outside every tsconfig's files. */
const REACH = new URL("../../plugin/afk/skills/improve-codebase-architecture/reach.mjs", import.meta.url).href;
const reach = (await import(/* @vite-ignore */ REACH)) as {
  TEST_PATH: RegExp;
  importsOf: (text: string) => Import[];
  graphOf: (root: string, files: string[], importsOfFile: (f: string) => Import[], paths: unknown) => Kinded;
  pathsOfConfig: (root: string, text: string) => unknown;
  readingsOf: (graph: Kinded) => { load: Map<string, string[]>; run: Map<string, string[]> };
  scanGraph: (root: string, dirs: string[]) => Kinded;
  pathsOf: (root: string) => unknown;
};

/** The graph's two readings: `load`, imports that run as a module loads, and `run`, those and `import()`s. */
export type Readings = { load: Map<string, string[]>; run: Map<string, string[]> };

/** The files a scan reads, as reach.mjs's `sourceFiles` takes them. */
const SOURCE = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;

/** Whether a repo path is a module the graph holds: source, no declaration, nothing under a package or a hidden directory. */
export function isModule(p: string): boolean {
  return SOURCE.test(p) && !/\.d\.(m|c)?ts$/.test(p) && !/(^|\/)(node_modules|\.[^/]*)\//.test(p);
}

/** A file the graph reads at a commit: a module, or the tsconfig.json whose paths resolve specifiers. */
const isRead = (p: string) => isModule(p) || p === "tsconfig.json";

/** The working tree's graph, every module from the root. */
export function treeGraph(root: string): Readings {
  return reach.readingsOf(reach.scanGraph(root, ["."]));
}

/**
 * Commits' graphs from git, each blob's imports read once however many
 * commits hold it.
 */
export class GitGraphs {
  private imports = new Map<string, Import[]>();
  private texts = new Map<string, string>();

  constructor(private repo: string) {}

  /** The modules at a commit, each with its blob. */
  files(commit: string): Map<string, string> {
    const out = execFileSync("git", ["-C", this.repo, "ls-tree", "-r", "--full-tree", commit], { cwd: this.repo, encoding: "utf8", maxBuffer: 256 * 2 ** 20 });
    const files = new Map<string, string>();
    for (const line of out.split("\n")) {
      const m = /^\d+ blob ([0-9a-f]+)\t(.+)$/.exec(line);
      if (m && isRead(m[2]!)) files.set(m[2]!, m[1]!);
    }
    return files;
  }

  /** Read the blobs not yet read, in one `git cat-file --batch`. */
  private readBlobs(blobs: string[]): void {
    const wanted = [...new Set(blobs)].filter((b) => !this.texts.has(b) && !this.imports.has(b));
    if (wanted.length === 0) return;
    const out = spawnSync("git", ["-C", this.repo, "cat-file", "--batch"], { cwd: this.repo, input: `${wanted.join("\n")}\n`, maxBuffer: 1024 * 2 ** 20 }).stdout;
    let at = 0;
    for (const blob of wanted) {
      const nl = out.indexOf(10, at);
      const size = Number(out.subarray(at, nl).toString().split(" ")[2]);
      this.texts.set(blob, out.subarray(nl + 1, nl + 1 + size).toString("utf8"));
      at = nl + 1 + size + 1;
    }
  }

  /** A commit's graph, as reach.mjs reads the working tree's. */
  at(commit: string): { readings: Readings; files: Set<string> } {
    const files = this.files(commit);
    this.readBlobs([...files.values()]);
    const root = "/repo";
    const paths = reach.pathsOfConfig(root, files.has("tsconfig.json") ? this.texts.get(files.get("tsconfig.json")!)! : "{}");
    const modules = [...files.keys()].filter(isModule).sort();
    const importsOfFile = (f: string) => {
      const blob = files.get(f)!;
      if (!this.imports.has(blob)) this.imports.set(blob, reach.importsOf(this.texts.get(blob)!));
      return this.imports.get(blob)!;
    };
    this.texts.forEach((_, b) => this.imports.has(b) && this.texts.delete(b));
    return { readings: reach.readingsOf(reach.graphOf(root, modules, importsOfFile, paths)), files: new Set(modules) };
  }
}

/** A path from the root, as the graph names modules. */
export function fromRoot(root: string, p: string): string {
  return path.relative(root, path.resolve(root, p)).split(path.sep).join("/");
}

/** A JSON file of the tree's. */
export function readJson<T>(root: string, rel: string): T {
  return JSON.parse(readFileSync(path.join(root, rel), "utf8")) as T;
}
