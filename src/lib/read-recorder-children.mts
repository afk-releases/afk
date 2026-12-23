import childProcess from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

/**
 * The read recorder's half for child processes (AFK-11877). A node child gets
 * the recorder preloaded through `NODE_OPTIONS`, so its own reads are its
 * test file's. Any other child, such as a shell, python, git or helm, can't be
 * traced, so it is recorded as untraced, with the repo paths its command line
 * names, resolved against its working directory, and the directories the
 * scripts among them name. Where its arguments are command lines, as a
 * shell's `-c`, a wrapper's (`setsid -w bash -c <line>`) or a python `-c`
 * program's are, each is split into words first, and a script a test wrote
 * in the system's temporary directory counts among its scripts (AFK-12980).
 */
export type UntracedChild = {
  /** The program, by its base name: `sh`, `git`, `python3`. */
  command: string;
  /** The child's working directory from the root, or null where it is outside it. */
  cwd: string | null;
  /** Each repo path its command line names that exists, `""` for the root itself. */
  paths: string[];
  /** Each repo directory a script among those paths names, or a script in the temporary directory its command lines name. */
  scriptDirs: string[];
};

/** node:fs's own calls, kept before the recorder wraps them, so its own reads are never recorded. */
const exists = fs.existsSync;
const statOf = fs.statSync;
const readText = fs.readFileSync;

/** The programs that are node, so the preload in `NODE_OPTIONS` traces them. */
const NODE = new Set(["node", "nodejs", "tsx", "npx", "pnpm", "corepack", "vitest"]);

/**
 * The longest file read for the directories it names, past which a file on
 * a command line is taken as data, not a script. It keeps the recorder from
 * scanning a large data file or binary named on every child's command line;
 * a script past it would have its named directories left out of its test
 * file's roots. In the whole recorded run of 29 Nov 2026 (AFK-11877) the
 * largest file an untraced child named was 75,323 bytes (.afk/checks.yaml),
 * the largest script 44,835 (deploy/breakglass/hooks/guard.py), so 256 KiB
 * is over three times that. In a whole run of 4 Dec 2026 that also read the
 * files a command line names in the temporary directory (AFK-12980), the
 * largest file read was a test's 214,688-byte pods.json there, and the
 * largest script a sandbox's 61,617-byte copy of deploy/local/up.sh.
 */
const SCRIPT_BYTES = 256 * 1024;

export type Call = { command: string; args: string[]; options: Record<string, unknown> | undefined; optionsAt: number; shell: boolean };

/** A call to spawn, execFile and their sync forms, or to fork, read into its command, arguments and options. */
function fileCall(name: string, a: unknown[]): Call {
  const listed = Array.isArray(a[1]);
  const optionsAt = listed ? 2 : 1;
  const options = a[optionsAt] !== null && typeof a[optionsAt] === "object" ? (a[optionsAt] as Record<string, unknown>) : undefined;
  const command = name === "fork" ? process.execPath : String(a[0]);
  const args = [...(name === "fork" ? [String(a[0])] : []), ...((listed ? a[1] : []) as unknown[]).map(String)];
  return { command, args, options, optionsAt, shell: Boolean(options?.shell) };
}

/** A call to exec or execSync, whose command is a shell's. */
function shellCall(a: unknown[]): Call {
  const options = a[1] !== null && typeof a[1] === "object" ? (a[1] as Record<string, unknown>) : undefined;
  return { command: "sh", args: [String(a[0])], options, optionsAt: 1, shell: true };
}

/** The words of a command line, quotes taken off, and each `--flag=value`'s value beside it. */
export function wordsOf(line: string): string[] {
  const words = line.split(/[\s;|&()<>`]+/).map((w) => w.replace(/^['"]+|['"]+$/g, "")).filter(Boolean);
  return words.flatMap((w) => (w.includes("=") ? [w, w.slice(w.indexOf("=") + 1)] : [w]));
}

/** A word that is an option with no value of its own, such as `-q`. */
const isFlag = (word: string) => word.startsWith("-") && !word.includes("=");

/** A word's repo path where it names something that exists under the root, resolved against `cwd`. */
function namedPath(root: string, cwd: string, word: string): string | null {
  if (word === "/" || isFlag(word)) return null;
  const abs = path.resolve(cwd, word);
  const rel = relIn(root, abs);
  return rel === null || /(^|\/)node_modules(\/|$)/.test(rel) || !exists(abs) ? null : rel;
}

/** A path from the root, or null where it is outside it. */
function relIn(root: string, abs: string): string | null {
  const rel = path.relative(root, abs).split(path.sep).join("/");
  return rel.startsWith("..") || path.isAbsolute(rel) ? null : rel;
}

/** The repo directories a script names: each word that resolves, against the root or the script's own directory, to one, or to a file in one. */
export function dirsScriptNames(root: string, script: string): string[] {
  const abs = path.join(root, script);
  return dirsFileNames(root, abs, [root, path.dirname(abs)]);
}

/**
 * The text of the script at `abs`, or null where it is gone, can't be read,
 * or is no script: past SCRIPT_BYTES or binary. It never throws out of the
 * child's call, which every app file's children make.
 */
function scriptText(abs: string): string | null {
  try {
    const stat = statOf(abs, { throwIfNoEntry: false });
    if (!stat?.isFile() || stat.size > SCRIPT_BYTES) return null;
    const text = readText(abs, "utf8");
    return text.includes("\u0000") ? null : text;
  } catch {
    return null;
  }
}

/**
 * Whether a script's word, its variables taken out, names no directory of its own (AFK-14727): empty or the directory
 * it is read from (`"$d/$1"`, `./`), which read against the root would hold the whole repo, or an absolute path that
 * is the root itself, as `/work` in a script written for a pod's layout, which names the whole repo only where the
 * checkout happens to sit there, as in a check pod.
 */
const namesNoDirectory = (root: string, literal: string) =>
  /^\.?\/*$/.test(literal) || (path.isAbsolute(literal) && path.resolve(literal) === path.resolve(root));

/** The repo directories the script at `abs` names, each word resolved against the directories in `from`. */
function dirsFileNames(root: string, abs: string, from: string[]): string[] {
  const text = scriptText(abs);
  if (text === null) return [];
  const out = new Set<string>();
  for (const word of new Set(wordsOf(text).filter((w) => w.includes("/") && w !== "/"))) {
    const literal = word.replace(/\$\{?\w+\}?\/?/g, "");
    if (namesNoDirectory(root, literal)) continue;
    for (const dir of from) {
      const rel = namedPath(root, dir, literal);
      if (rel !== null) out.add(statOf(path.join(root, rel)).isDirectory() ? rel : path.posix.dirname(rel).replace(/^\.$/, ""));
    }
  }
  return [...out].sort();
}

/** The shells whose `-c` line is a command line of its own (AFK-11886): `spawn("sh", ["-c", line])`. */
const SHELLS = new Set(["sh", "bash", "dash", "zsh", "ash"]);

/**
 * The programs that run a command their arguments give, often a shell's line
 * (AFK-12980): `setsid -w bash -c <line>`, `script -qec <line>`,
 * `timeout 5 sh -c <line>`, `env A=1 sh -c <line>`.
 */
const WRAPPERS = new Set(["setsid", "script", "timeout", "nohup", "env", "nice", "ionice", "flock", "stdbuf", "xargs", "time"]);

/** A python, whose `-c` program is read as a command line, so a directory it puts on `sys.path` is named (AFK-12980). */
const PYTHON = /^python[\d.]*$/;

/**
 * Whether a call's arguments are read as command lines: a shell's on a `-c`
 * line (`-c`, `-ec`, `-lc`), a wrapper's, and a python's on a `-c` program
 * (`-c`, `-Ic`). Any other program's argument stays one word, spaces and all.
 */
function runsALine(call: Call): boolean {
  const program = path.basename(call.command);
  if (SHELLS.has(program)) return call.args.some((a) => /^-[a-z]*c[a-z]*$/.test(a));
  if (PYTHON.test(program)) return call.args.some((a) => /^-[A-Za-z]*c$/.test(a));
  return WRAPPERS.has(program);
}

/**
 * A file a word names in the system's temporary directory, outside the root:
 * a script a test wrote, such as a python harness. Only the absolute paths in
 * it count, since its relative ones name what sits beside it, as a sandbox's
 * copy of a repo script names the copy.
 */
function tempFile(root: string, cwd: string, word: string): string | null {
  if (isFlag(word) || !word.includes("/")) return null;
  const abs = path.resolve(cwd, word);
  return relIn(root, abs) === null && relIn(os.tmpdir(), abs) !== null ? abs : null;
}

/** What an untraced child's call names under the root. */
export function untracedOf(root: string, call: Call): UntracedChild {
  const cwd = path.resolve(String(call.options?.cwd ?? process.cwd()));

  const lines = call.shell || runsALine(call);
  const words = lines ? [call.command, ...call.args].flatMap(wordsOf) : [call.command, ...call.args.flatMap((a) => [a, ...(a.includes("=") ? [a.slice(a.indexOf("=") + 1)] : [])])];
  const paths = [...new Set(words.map((w) => namedPath(root, cwd, w)).filter((p): p is string => p !== null))].sort();
  const temps = lines ? [...new Set(words.map((w) => tempFile(root, cwd, w)).filter((p): p is string => p !== null))] : [];
  const scriptDirs = [...new Set([...paths.flatMap((p) => dirsScriptNames(root, p)), ...temps.flatMap((t) => dirsFileNames(root, t, [path.dirname(t)]))])].sort();
  return { command: path.basename(call.shell ? wordsOf(call.args[0] ?? "")[0] ?? "sh" : call.command), cwd: relIn(root, cwd), paths, scriptDirs };
}

/** Whether the call starts node itself, which the preload traces. */
function isNode(call: Call): boolean {
  return !call.shell && (call.command === process.execPath || NODE.has(path.basename(call.command)));
}

/** A frame of esbuild's own JS API, wherever the package manager puts it: `node_modules/.pnpm/esbuild@0.28.2/node_modules/esbuild/lib/main.js`. */
const ESBUILD_API = /[\\/]node_modules[\\/]esbuild[\\/]lib[\\/]main\.js:/;

/** esbuild's service arguments, joined by NUL: `--service=<version>`, then `--ping` or nothing. */
const SERVICE_ARGS = /^--service=[^\s\0]+(\0--ping)?$/;

/**
 * Whether the call starts esbuild's service from esbuild's own JS API
 * (AFK-14864): `esbuild --service=<version>`, with `--ping` where it stays up,
 * spawned in a frame of esbuild/lib/main.js. tsx starts it to transform a
 * module, often from esbuild's sync worker thread, where tsx is on no frame.
 * The child goes unrecorded. tsx calls only `transform` and `transformSync`,
 * which hand esbuild the source on its stdin, so esbuild reads no repo file,
 * and the node child's own records already hold the module it loads. A
 * `build` through the same API would read files the record misses, and no
 * repo code imports esbuild today. Any other esbuild, and a cut or empty
 * stack, is still recorded. The stack is taken only for a call that is
 * esbuild's service by its command line.
 */
export function isEsbuildService(call: Call, stackOf: () => string | undefined = () => new Error().stack): boolean {
  if (call.shell) return false;
  if (path.basename(call.command) !== "esbuild") return false;
  if (!SERVICE_ARGS.test(call.args.join("\0"))) return false;
  return ESBUILD_API.test(stackOf() ?? "");
}

/** `NODE_OPTIONS` with the preload's `--import` added once. */
export function withPreload(options: unknown, preload: string): string {
  const flag = `--import=${preload}`;
  const was = typeof options === "string" ? options : "";
  return was.includes(flag) ? was : `${was} ${flag}`.trim();
}

/** The arguments a call goes on with: a given env gets the recorder's variables and the preload. */
function argsWithEnv(a: unknown[], call: Call, env: Record<string, string>, preload: string): unknown[] {
  const given = call.options?.env as Record<string, string | undefined> | undefined;
  // A child given a record of its own, as the recorder's own tests give one, keeps it.
  if (!given || given.AFK_READ_RECORD) return a;
  const out = [...a];
  out[call.optionsAt] = { ...call.options, env: { ...given, ...env, NODE_OPTIONS: withPreload(given.NODE_OPTIONS, preload) } };
  return out;
}

/**
 * `wrap` around a call and around its promisified form, which `util.promisify`
 * takes from the call's `promisify.custom` (execFile's and exec's resolve to
 * `{ stdout, stderr }`, and run the original call, never the export).
 */
export function withCustom(was: (...a: unknown[]) => unknown, wrap: (call: (...a: unknown[]) => unknown) => (...a: unknown[]) => unknown): (...a: unknown[]) => unknown {
  const wrapped = wrap((...a) => was(...a));
  const custom = (was as unknown as Record<symbol, unknown>)[promisify.custom] as ((...a: unknown[]) => unknown) | undefined;
  if (typeof custom === "function") Object.defineProperty(wrapped, promisify.custom, { value: wrap((...a) => custom(...a)), configurable: true });
  // A call's other own properties go with it, such as `realpathSync.native`, which vite calls.
  for (const key of Reflect.ownKeys(was)) if (!Reflect.has(wrapped, key)) Object.defineProperty(wrapped, key, Object.getOwnPropertyDescriptor(was, key)!);
  return wrapped;
}

/**
 * Wrap child_process's calls so each child gets the preload and the
 * recorder's variables, and each that isn't node is pushed on `untraced`.
 * Returns the call that puts them back.
 */
export function watchChildren(opts: { root: string; env: Record<string, string>; preload: string; untraced: UntracedChild[] }): () => void {
  process.env.NODE_OPTIONS = withPreload(process.env.NODE_OPTIONS, opts.preload);
  const on = childProcess as unknown as Record<string, unknown>;
  const undo: (() => void)[] = [];
  for (const name of ["spawn", "spawnSync", "execFile", "execFileSync", "fork", "exec", "execSync"]) {
    const was = on[name] as (...a: unknown[]) => unknown;
    on[name] = withCustom(was, (call) => (...a: unknown[]) => {
      const read = name.startsWith("exec") && !name.startsWith("execFile") ? shellCall(a) : fileCall(name, a);
      if (!isNode(read) && !isEsbuildService(read)) opts.untraced.push(untracedOf(opts.root, read));
      return call(...argsWithEnv(a, read, opts.env, opts.preload));
    });
    undo.push(() => (on[name] = was));
  }
  syncBuiltinESMExports();
  return () => {
    for (const u of undo.reverse()) u();
    syncBuiltinESMExports();
  };
}
