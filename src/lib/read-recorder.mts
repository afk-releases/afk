import fs from "node:fs";
import { createHash } from "node:crypto";
import * as nodeModule from "node:module";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import workerThreads from "node:worker_threads";
import { watchChildren, withCustom, type UntracedChild } from "./read-recorder-children.mts";

/**
 * The read recorder (AFK-11877): what a test file reads under the repo, so a
 * landing's suite can run the test files a changed path is read by, and not
 * only those that import it. In the test file's own process it records every
 * node:fs call that reads, opens to read, copies, stats, checks for or lists
 * a path, and in each node child, where it is preloaded through
 * `NODE_OPTIONS`, the same, with the child's own script and every module it
 * loads. A child it can't trace, such as a shell, python or git, is recorded
 * by what its command line names (`read-recorder-children.mts`).
 *
 * It does nothing unless `AFK_READ_RECORD` names a directory, and then each
 * process writes one JSON file there as it ends, whole, by {@link writeRecord}, keyed by the test file
 * `AFK_READ_RECORD_FILE` names, which its children inherit.
 * `scripts/suite-select/build-map.mts` turns a run's files into the read map.
 *
 * Self-contained, with node: imports only, so a child's node loads it as it
 * is: Node 24 strips its types itself.
 */
export const RECORD_ENV = "AFK_READ_RECORD";
export const RECORD_FILE_ENV = "AFK_READ_RECORD_FILE";
export const RECORD_ROOT_ENV = "AFK_READ_RECORD_ROOT";
/**
 * Set in the env of a worker thread the recorder started, so the preload
 * records there and in no other thread: a library's own thread, such as
 * esbuild's for tsx's transform, hung its process once the recorder wrapped
 * child_process in it (AFK-11886).
 */
export const RECORD_THREAD_ENV = "AFK_READ_RECORD_THREAD";

/** What one process recorded, as its file in the record directory holds it. */
export type Recorded = {
  file: string;
  pid: number;
  child: boolean;
  /** Paths read, opened to read, copied from, statted or checked for. */
  reads: string[];
  /** Directories listed: `dir/*`, or `dir/**` for a recursive listing or a copied tree. */
  lists: string[];
  /** Modules loaded natively: a child's, or the test process's own that vite left to node. */
  modules: string[];
  /** Modules vitest evaluated in the test file's own process. */
  evaluated: string[];
  untraced: UntracedChild[];
};

/**
 * The paths no record keeps: packages, git's own files, the recorder's own
 * output, and a URL a call took for a path (`http:/127.0.0.1:40247` from an
 * `existsSync` of a server's address), whose port changes run to run.
 */
const IGNORED = /^(node_modules|\.git|\.next|test-results)(\/|$)|(^|\/)node_modules\/|^[a-z][a-z0-9+.-]*:\//;

/** The path a call was given, by string, file URL or Buffer, or null for anything else. */
function pathOf(target: unknown): string | null {
  if (typeof target === "string") return target;
  if (target instanceof URL) return target.protocol === "file:" ? fileURLToPath(target) : null;
  return Buffer.isBuffer(target) ? target.toString() : null;
}

/** A path as a module loader names it: tsx's reads carry a query (`x.ts?tsx-commonjs-export-preparse=1`), which no file name holds. */
function withoutQuery(p: string): string {
  return p.replace(/\?[^/]*$/, "");
}

/** A target's path from the root, or null where it is outside it, ignored, or not a path. */
export function repoPath(root: string, target: unknown): string | null {
  const named = pathOf(target);
  if (named === null) return null;
  const p = withoutQuery(named);
  const rel = path.relative(root, path.resolve(p)).split(path.sep).join("/");
  const outside = rel.startsWith("..") || path.isAbsolute(rel);
  return outside || IGNORED.test(rel) ? null : rel;
}

/** Whether an `open` flag reads, as `handed-back-reads.ts` reads it. */
function opensToRead(flags: unknown): boolean {
  if (typeof flags === "number") return (flags & (fs.constants.O_WRONLY | fs.constants.O_RDWR)) !== fs.constants.O_WRONLY;
  return typeof flags !== "string" || flags.startsWith("r");
}

type Seen = { reads: Set<string>; lists: Set<string>; modules: Set<string>; untraced: UntracedChild[] };
type Kind = "read" | "list" | "tree" | "open";

const READS = ["readFileSync", "readFile", "copyFileSync", "copyFile", "createReadStream", "readlinkSync", "readlink", "statSync", "stat", "lstatSync", "lstat", "existsSync", "exists", "accessSync", "access", "realpathSync", "realpath"];
const PROMISE_READS = ["readFile", "copyFile", "readlink", "stat", "lstat", "access", "realpath"];
const LISTS = ["readdirSync", "readdir", "opendirSync", "opendir"];

/** The node:fs calls the recorder wraps, by the module object they live on and what each records. */
function wrapsOf(): [Record<string, unknown>, string, Kind][] {
  const loose = fs as unknown as Record<string, unknown>;
  const promises = fs.promises as unknown as Record<string, unknown>;
  return [
    ...READS.map((n) => [loose, n, "read"] as [Record<string, unknown>, string, Kind]),
    ...PROMISE_READS.map((n) => [promises, n, "read"] as [Record<string, unknown>, string, Kind]),
    ...LISTS.map((n) => [loose, n, "list"] as [Record<string, unknown>, string, Kind]),
    [promises, "readdir", "list"],
    [promises, "opendir", "list"],
    [loose, "cpSync", "tree"],
    [loose, "cp", "tree"],
    [promises, "cp", "tree"],
    [loose, "openSync", "open"],
    [loose, "open", "open"],
    [promises, "open", "open"],
  ];
}

const statOf = fs.statSync;

/** Whether a copy's source is a directory, so the copy reads the tree under it. */
function isTree(abs: string): boolean {
  return statOf(abs, { throwIfNoEntry: false })?.isDirectory() ?? false;
}

/** A listing's key: `dir/*`, or `dir/**` for a recursive listing or a copied tree. */
function listKey(rel: string, deep: boolean): string {
  return `${rel === "" ? "" : `${rel}/`}${deep ? "**" : "*"}`;
}

/** What a call records: a read, an open to read, or a listing, of `rel`, the call's first argument from the root. */
function note(seen: Seen, kind: Kind, call: { root: string; rel: string; args: unknown[] }): void {
  const second = call.args[1];
  if (kind === "open") {
    if (opensToRead(typeof second === "function" ? undefined : second)) seen.reads.add(call.rel);
  } else if (kind === "list") seen.lists.add(listKey(call.rel, (second as { recursive?: boolean } | undefined)?.recursive === true));
  else if (kind === "tree" && isTree(path.join(call.root, call.rel))) seen.lists.add(listKey(call.rel, true));
  else seen.reads.add(call.rel);
}

/** Wrap node:fs's calls so each that touches a path under the root is noted; returns the call that puts them back. */
export function watchFs(root: string, seen: Seen): () => void {
  const undo: (() => void)[] = [];
  const wrapOne = ([on, name, kind]: [Record<string, unknown>, string, Kind]) => {
    const was = on[name] as ((...a: unknown[]) => unknown) | undefined;
    if (typeof was !== "function") return;
    on[name] = withCustom(was, (call) => (...args: unknown[]) => {
      const rel = repoPath(root, args[0]);
      if (rel !== null) note(seen, kind, { root, rel, args });
      return call(...args);
    });
    undo.push(() => (on[name] = was));
  };
  wrapsOf().forEach(wrapOne);
  // realpath's `native` forms hang off the wrapped calls, so they are wrapped once those are.
  const loose = fs as unknown as Record<string, Record<string, unknown>>;
  [loose.realpathSync!, loose.realpath!].forEach((on) => wrapOne([on, "native", "read"]));
  syncBuiltinESMExports();
  return () => {
    for (const u of undo.reverse()) u();
    syncBuiltinESMExports();
  };
}

/** Note each module node loads itself, by its file URL, through Node's synchronous hooks. */
function watchModules(root: string, seen: Seen): void {
  // Node warns that the hooks are experimental, and a test that reads a node child's stderr would read the warning.
  const warn = process.emitWarning;
  process.emitWarning = () => {};
  try {
    hook(root, seen);
  } finally {
    process.emitWarning = warn;
  }
}

/** Node's synchronous module hooks (Node 22.15 and later), which this repo's @types/node doesn't declare yet. */
type LoadHook = (url: string, context: unknown, next: (url: string, context: unknown) => unknown) => unknown;
const { registerHooks } = nodeModule as unknown as { registerHooks: (hooks: { load: LoadHook }) => void };

function hook(root: string, seen: Seen): void {
  registerHooks({
    load(url, context, next) {
      const rel = url.startsWith("file:") ? repoPath(root, new URL(url)) : null;
      if (rel !== null) seen.modules.add(rel);
      return next(url, context);
    },
  });
}

/** The modules vitest evaluated in this process, where it is a test file's. */
function evaluatedIn(root: string): string[] {
  const worker = (globalThis as { __vitest_worker__?: { evaluatedModules?: { fileToModulesMap?: Map<string, unknown> } } }).__vitest_worker__;
  const files = [...(worker?.evaluatedModules?.fileToModulesMap?.keys() ?? [])];
  return files.filter((f) => path.isAbsolute(f)).map((f) => repoPath(root, f)).filter((f): f is string => f !== null);
}

/** Each untraced child once: exec reaches execFile, so one child can be seen twice. */
function distinct(children: UntracedChild[]): UntracedChild[] {
  return [...new Map(children.map((c) => [JSON.stringify(c), c])).values()];
}

/**
 * A node child's own script from the root. A worker thread has none, its
 * process's being its parent's, and `node -e <code> <args>` has none either,
 * its first argument where a script would be (a port, in run-forwarder's).
 */
function ownScript(root: string): string | null {
  const script = workerThreads.isMainThread ? process.argv[1] : undefined;
  return script && statOf(path.resolve(script), { throwIfNoEntry: false })?.isFile() ? repoPath(root, script) : null;
}

/** Where a process's record goes: one file per test file, process and thread, a worker thread sharing its process's pid. */
export function recordPath(dir: string, file: string, pid: number, thread = workerThreads.threadId): string {
  return path.join(dir, `${createHash("sha1").update(file).digest("hex").slice(0, 16)}-${pid}-${thread}.json`);
}

/**
 * A record written whole (AFK-12946): to a `.tmp` name beside its own, which
 * keeps its process and thread so no other writer takes it, then renamed into
 * place, so a reader never meets a record half written, as the map check met a
 * thread's that rewrites its record as it goes.
 */
export function writeRecord(target: string, recorded: Recorded): void {
  const part = `${target}.tmp`;
  fs.writeFileSync(part, JSON.stringify(recorded));
  fs.renameSync(part, target);
}

/** The records in a directory: its `.json` files, never a `.tmp` still being written. */
export function recordsIn(dir: string): Recorded[] {
  return fs.readdirSync(dir).filter((f) => f.endsWith(".json")).map((f) => JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")) as Recorded);
}

/** The preload's file URL, built from a path: in a jsdom or happy-dom file vite turns `new URL(…, import.meta.url)` into an http URL node's loader refuses (AFK-11886). */
export const PRELOAD_URL = pathToFileURL(path.join(import.meta.dirname, "read-recorder-preload.mjs")).href;

/** The loaders among a process's flags, each with its value: a thread refuses V8's flags, so one given no execArgv inherits only these. */
export function loadersOf(argv: string[]): string[] {
  const out: string[] = [];
  argv.forEach((a, i) => {
    if (/^(--(import|require|loader|experimental-loader|conditions)|-r|-C)=/.test(a)) out.push(a);
    else if (/^(--(import|require|loader|experimental-loader|conditions)|-r|-C)$/.test(a) && argv[i + 1] !== undefined) out.push(a, argv[i + 1]!);
  });
  return out;
}

/**
 * Wrap worker_threads' `Worker` so a thread started from a file runs the
 * preload, as a node child does, and its script counts as a module its test
 * file loads (AFK-11886): a thread reads no `NODE_OPTIONS` set after its
 * process started. A thread from code (`eval: true`) loads no file of its own.
 */
function watchWorkers(root: string, seen: Seen, preload: string): void {
  const on = workerThreads as unknown as Record<string, unknown>;
  const Was = on.Worker as new (file: unknown, options?: Record<string, unknown>) => object;
  on.Worker = class extends Was {
    constructor(file: unknown, options?: Record<string, unknown>) {
      if (options?.eval === true) {
        super(file, options);
        return;
      }
      const script = repoPath(root, file);
      if (script !== null) seen.modules.add(script);
      const execArgv = [...((options?.execArgv as string[] | undefined) ?? loadersOf(process.execArgv))];
      const env = options?.env === workerThreads.SHARE_ENV ? options.env : { ...((options?.env as NodeJS.ProcessEnv | undefined) ?? process.env), [RECORD_THREAD_ENV]: "1" };
      super(file, { ...options, env, execArgv: execArgv.includes(`--import=${preload}`) ? execArgv : [...execArgv, `--import=${preload}`] });
    }
  };
  syncBuiltinESMExports();
}

/**
 * Start recording in this process, for the test file `file`, into `dir`:
 * wraps node:fs and child_process, hooks module loads, and hands every child
 * the preload and the variables it reads. Returns the call that writes the
 * record, which also runs as the process exits unless `atExit` is false.
 */
export function startRecording(opts: { root: string; dir: string; file: string; child: boolean; atExit?: boolean }): () => void {
  const seen: Seen = { reads: new Set(), lists: new Set(), modules: new Set(), untraced: [] };
  const preload = PRELOAD_URL;
  const env = { [RECORD_ENV]: opts.dir, [RECORD_FILE_ENV]: opts.file, [RECORD_ROOT_ENV]: opts.root };
  Object.assign(process.env, env);
  watchFs(opts.root, seen);
  watchChildren({ root: opts.root, env, preload, untraced: seen.untraced });
  // A worker thread's modules are its script's imports, which the selection follows from the script its test file loads.
  if (workerThreads.isMainThread) watchModules(opts.root, seen);
  watchWorkers(opts.root, seen, preload);
  const own = opts.child ? ownScript(opts.root) : null;
  if (own !== null) seen.modules.add(own);
  const write = () => {
    const recorded: Recorded = { file: opts.file, pid: process.pid, child: opts.child, reads: [...seen.reads].filter(threadRead).sort(), lists: [...seen.lists].sort(), modules: [...seen.modules].sort(), evaluated: opts.child ? [] : evaluatedIn(opts.root), untraced: distinct(seen.untraced) };
    fs.mkdirSync(opts.dir, { recursive: true });
    writeRecord(recordPath(opts.dir, opts.file, process.pid), recorded);
  };
  if (opts.atExit !== false) process.on("exit", write);
  // A thread its starter terminates runs no exit handler, so it writes as it goes.
  if (!workerThreads.isMainThread) keepWriting(write);
  return write;
}

/**
 * A thread's record written every `ms` (AFK-11886). Its test file removes the
 * record directory once its tests end, and a tick that runs between the
 * directory's making and the `.tmp` file's write or its rename meets ENOENT:
 * there is nothing left to write for, so that alone passes quietly; any other
 * failure throws.
 */
export function keepWriting(write: () => void, ms = THREAD_WRITE_MS): ReturnType<typeof setInterval> {
  return setInterval(() => writeQuietly(write), ms).unref();
}

/** `write`, with ENOENT, its directory gone, passing quietly and every other failure thrown. */
export function writeQuietly(write: () => void): void {
  try {
    write();
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
}

/** A file named as a module's source: .ts, .mts, .js and kin. */
const SOURCE = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;

/**
 * Whether a read is kept (AFK-11886): in a worker thread, a read of any file
 * named as a module's source is dropped, whether it loads one of its script's
 * imports or reads the file as data, since the thread's imports are followed
 * from its script, which its test file's record names; every other read is kept.
 */
function threadRead(p: string): boolean {
  return workerThreads.isMainThread || !SOURCE.test(p);
}

/** How often a worker thread writes its record. */
const THREAD_WRITE_MS = 200;
