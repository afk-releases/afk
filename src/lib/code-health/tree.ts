import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { CHILD_OUTPUT_BYTES, rethrowNamed } from "../child-output";
import { isLockfile } from "../landing-findings";
import { removeTree } from "../remove-tree";
import type { ChangedFile, Hunk } from "./findings";
import { VENDORED_WHEELS, WHEELS_DIR } from "./wheels";

/**
 * The tree a code-health reading's pod reads (AFK-10364), built by the hub
 * in the git dir it reads from, as the secrets scan's is, and offered to
 * the cell as one tree: each file read at the head under `head/`, at the
 * base under `base/`, afk's script and the wheels it reads lizard from
 * under `tool/`, and `read.list`, what the script reads. Every entry is a
 * blob of the repo's or of afk's own, so no file of the branch is written on
 * the hub's disk, and a link or a submodule never reaches the pod.
 */

const exec = promisify(execFile);

/** afk's own files the pod runs, from this install's tree, never the branch's: the script, then the wheels. */
export const TOOL_FILES = ["src/lib/code-health/code_health.py", ...VENDORED_WHEELS.map((w) => `${WHEELS_DIR}/${w.file}`)];

/** Where the pod finds them, its list and its report, inside `/work`. */
export const TREE = { tool: "tool", list: "read.list", report: "code-health.csv" } as const;

/** A file past this many bytes is listed as not read rather than handed to lizard. */
export const MOST_BYTES = 1024 * 1024;

/**
 * Text that is no code: documents, data, configuration, styles and
 * images, which a reading leaves out without listing them as not read. A
 * path with no extension is left out the same way.
 */
const NOT_CODE = new Set([
  "md", "mdx", "markdown", "txt", "rst", "adoc", "json", "jsonc", "json5", "jsonl", "yaml", "yml", "toml", "ini", "cfg", "conf", "env",
  "lock", "csv", "tsv", "xml", "plist", "svg", "png", "jpg", "jpeg", "gif", "webp", "ico", "pdf", "html", "htm", "css", "scss", "sass",
  "less", "map", "snap", "golden", "patch", "diff", "log", "pem", "crt", "key", "pub", "gitignore", "gitattributes", "dockerignore",
  "editorconfig", "npmrc", "nvmrc", "tool-versions", "properties", "gradle", "sum", "mod", "woff", "woff2", "ttf", "otf", "eot", "mp4",
  "webm", "mov", "zip", "gz", "tgz", "tar", "whl", "jar", "wasm", "bin", "tpl",
]);

const REGULAR = new Set(["100644", "100755"]);

async function git(gitDir: string, args: string[], env?: NodeJS.ProcessEnv): Promise<string> {
  const { stdout } = await exec("git", args, { cwd: gitDir, env, maxBuffer: CHILD_OUTPUT_BYTES }).catch(rethrowNamed);
  return stdout;
}

/** git with `input` on its stdin, through `execFile`, so the exec relay forks it rather than the server (AFK-13152). */
async function gitWith(gitDir: string, args: string[], input: Buffer | string, env?: NodeJS.ProcessEnv): Promise<string> {
  const p = exec("git", args, { cwd: gitDir, env, maxBuffer: CHILD_OUTPUT_BYTES });
  p.child.stdin?.end(input);
  try {
    return (await p).stdout;
  } catch (e) {
    const err = e as { code?: unknown; stderr?: string };
    // A command that never started, or output past the bound, keeps its own error; a non-zero exit is said as git's.
    if (typeof err.code === "string") rethrowNamed(e);
    throw new Error(`git ${args[0]} exited ${err.code ?? null}: ${(err.stderr ?? "").trim()}`);
  }
}

interface Entry {
  mode: string;
  oid: string;
  bytes: number;
}

/** Every blob of a commit, by path, with its mode and size. */
async function entriesAt(gitDir: string, rev: string): Promise<Map<string, Entry>> {
  const out = new Map<string, Entry>();
  for (const e of (await git(gitDir, ["ls-tree", "-r", "-z", "-l", rev])).split("\0")) {
    const m = /^(\d+) blob ([0-9a-f]+)\s+(\d+)\t([\s\S]+)$/.exec(e);
    if (m) out.set(m[4], { mode: m[1], oid: m[2], bytes: Number(m[3]) });
  }
  return out;
}

/** What changed from `from` to `head`, renames followed: each path at the head, where it was, and whether git reads it as binary. */
async function changesOf(gitDir: string, from: string, head: string): Promise<{ path: string; was: string | null; binary: boolean }[]> {
  const parts = (await git(gitDir, ["diff", "-z", "--numstat", "-M", "--no-ext-diff", "--no-color", from, head])).split("\0");
  const out: { path: string; was: string | null; binary: boolean }[] = [];
  for (let i = 0; i < parts.length; i++) {
    const m = /^(\d+|-)\t(\d+|-)\t([\s\S]*)$/.exec(parts[i].replace(/^\n+/, ""));
    if (!m) continue;
    const binary = m[1] === "-";
    // A rename prints an empty path, then its old path and its new one.
    if (m[3] === "") {
      out.push({ path: parts[i + 2], was: parts[i + 1], binary });
      i += 2;
    } else out.push({ path: m[3], was: null, binary });
  }
  return out;
}

/** Where the scratch index holds the reading's own tree, beside the pairs {@link writeTrees} diffs (AFK-14785). */
const READ_PREFIX = "r/";

/**
 * Write the scratch index from `records`, the reading's own entries, with
 * each pair's base and head blobs beside them at `a/p<i>` and `b/p<i>`:
 * the reading's tree is what sits under {@link READ_PREFIX}, and each pair's
 * hunks, as `git diff -U0` heads them, come from one diff of `a` against
 * `b`, however many pairs (AFK-14785). Its flags keep a repo's textconv,
 * external diff, binary attribute, prefixes and colour off the scratch
 * names; a pair with no section, its blobs alike, gets no hunks.
 */
async function writeTrees(gitDir: string, records: string[], pairs: { from: string; to: string }[], env: NodeJS.ProcessEnv): Promise<{ tree: string; hunks: Hunk[][] }> {
  const all = [...records, ...pairs.flatMap((p, i) => [`100644 ${p.from}\ta/p${i}`, `100644 ${p.to}\tb/p${i}`])];
  // The index file is new, so update-index starts from an empty index: no read-tree --empty.
  await gitWith(gitDir, ["update-index", "-z", "--index-info"], all.join("\0") + "\0", env);
  const tree = (await git(gitDir, ["write-tree", `--prefix=${READ_PREFIX}`], env)).trim();
  const hunks = pairs.map((): Hunk[] => []);
  if (!pairs.length) return { tree, hunks };
  const whole = (await git(gitDir, ["write-tree"], env)).trim();
  const args = ["diff", "-U0", "--no-color", "--no-ext-diff", "--no-textconv", "--text", "--src-prefix=a/", "--dst-prefix=b/"];
  const out = await git(gitDir, [...args, `${whole}:a`, `${whole}:b`]);
  let at: Hunk[] | undefined;
  // A line of the files themselves starts with a space, + or -, so only git's own heads start with these.
  for (const line of out.split("\n")) {
    const section = /^diff --git a\/p(\d+) /.exec(line);
    if (section) at = hunks[Number(section[1])];
    const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (m && at) at.push({ base: Number(m[1]), baseLines: m[2] === undefined ? 1 : Number(m[2]), head: Number(m[3]), headLines: m[4] === undefined ? 1 : Number(m[4]) });
  }
  return { tree, hunks };
}

/** The paths the head's .gitattributes marks generated, vendored or not to be diffed, read at the head itself. */
async function markedAt(gitDir: string, head: string, paths: string[]): Promise<Set<string>> {
  const marked = new Set<string>();
  if (!paths.length) return marked;
  const index = path.join(/*turbopackIgnore: true*/ tmpdir(), `afk-health-attrs-${randomUUID()}.index`);
  const env = { ...process.env, GIT_INDEX_FILE: index };
  try {
    await git(gitDir, ["read-tree", head], env);
    const out = await gitWith(gitDir, ["check-attr", "-z", "--cached", "--stdin", "linguist-generated", "linguist-vendored", "diff"], paths.join("\0") + "\0", env);
    const parts = out.split("\0");
    for (let i = 0; i + 2 < parts.length; i += 3) {
      const [p, attr, value] = [parts[i], parts[i + 1], parts[i + 2]];
      if ((attr === "linguist-generated" || attr === "linguist-vendored") && (value === "set" || value === "true")) marked.add(p);
      if (attr === "diff" && value === "unset") marked.add(p);
    }
  } finally {
    await rm(index, { force: true });
  }
  return marked;
}

/** A path's extension, lower-cased, or null where its name has none. */
function extensionOf(p: string): string | null {
  const name = p.slice(p.lastIndexOf("/") + 1);
  const dot = name.lastIndexOf(".");
  return dot <= 0 ? (name.startsWith(".") ? name.slice(1).toLowerCase() : null) : name.slice(dot + 1).toLowerCase();
}

/** Whether the reading leaves a path out unlisted: a lockfile, or no code by its extension. */
export function leftOut(p: string): boolean {
  const ext = extensionOf(p);
  return isLockfile(p) || ext === null || NOT_CODE.has(ext);
}

export interface ReadingTree {
  /** The tree's object in `gitDir`. */
  tree: string;
  /** Each file read at the head, and where it was at the base. */
  changed: ChangedFile[];
  /** Files the hub itself didn't hand over, and why. */
  unread: { path: string; why: string }[];
}

/**
 * Build the tree for a reading of `head` against `base`, the merge base,
 * or of `head` whole where `base` is null. Null where nothing is left to
 * read. `root` is where afk's own {@link TOOL_FILES} are.
 */
export async function readingTree(gitDir: string, head: string, base: string | null, root = process.cwd()): Promise<ReadingTree | null> {
  // The empty tree, only where there is no base to read against (AFK-13130).
  const from = base ?? (await git(gitDir, ["hash-object", "-t", "tree", "/dev/null"])).trim();
  const [atHead, atBase, changes] = await Promise.all([entriesAt(gitDir, head), base ? entriesAt(gitDir, base) : new Map<string, Entry>(), changesOf(gitDir, from, head)]);
  const unread: ReadingTree["unread"] = [];
  const kept: { path: string; was: string | null; entry: Entry }[] = [];
  // A file the change deletes is read at the base alone, so a function moved out of it pairs with where it went.
  const gone: { path: string; entry: Entry }[] = [];
  for (const c of changes) {
    const entry = atHead.get(c.path);
    const before = atBase.get(c.path);
    if (!entry && before && REGULAR.has(before.mode) && !c.binary && !leftOut(c.path) && before.bytes <= MOST_BYTES) gone.push({ path: c.path, entry: before });
    if (!entry || !REGULAR.has(entry.mode) || c.binary || leftOut(c.path)) continue;
    if (entry.bytes > MOST_BYTES) {
      unread.push({ path: c.path, why: `larger than ${MOST_BYTES / 1024 ** 2} MiB` });
      continue;
    }
    const was = c.was ?? (atBase.has(c.path) ? c.path : null);
    kept.push({ path: c.path, was: was !== null && REGULAR.has(atBase.get(was)?.mode ?? "") ? was : null, entry });
  }
  const marked = await markedAt(gitDir, head, kept.map((k) => k.path));
  const read = kept.filter((k) => !marked.has(k.path));
  if (!read.length) return null;
  const index = path.join(/*turbopackIgnore: true*/ tmpdir(), `afk-health-${randomUUID()}.index`);
  const blobs = await mkdtemp(path.join(/*turbopackIgnore: true*/ tmpdir(), "afk-health-blobs-"));
  const env = { ...process.env, GIT_INDEX_FILE: index };
  try {
    const records: string[] = [];
    const list: string[] = [];
    for (const r of read) {
      records.push(`100644 ${r.entry.oid}\t${READ_PREFIX}head/${r.path}`);
      list.push("head", r.path);
      if (r.was !== null) {
        records.push(`100644 ${atBase.get(r.was)!.oid}\t${READ_PREFIX}base/${r.was}`);
        list.push("base", r.was);
      }
    }
    for (const g of gone) {
      records.push(`100644 ${g.entry.oid}\t${READ_PREFIX}base/${g.path}`);
      list.push("base", g.path);
    }
    // afk's own files, read here, and the list, copied apart and written as blobs by one git, an oid a line in the order
    // given, as they are, with no filter of the repo's (AFK-13130).
    const files = [...TOOL_FILES.map((_, i) => path.join(/*turbopackIgnore: true*/ blobs, `tool-${i}`)), path.join(/*turbopackIgnore: true*/ blobs, "list")];
    await Promise.all(TOOL_FILES.map(async (file, i) => writeFile(files[i], await readFile(path.join(/*turbopackIgnore: true*/ root, file)))));
    await writeFile(files[TOOL_FILES.length], list.join("\0") + "\0");
    const oids = (await git(gitDir, ["hash-object", "-w", "--no-filters", "--", ...files])).trim().split("\n");
    TOOL_FILES.forEach((file, i) => records.push(`100644 ${oids[i]}\t${READ_PREFIX}${TREE.tool}/${path.basename(file)}`));
    records.push(`100644 ${oids[TOOL_FILES.length]}\t${READ_PREFIX}${TREE.list}`);
    const paired = read.filter((r) => r.was !== null).map((r) => ({ from: atBase.get(r.was!)!.oid, to: r.entry.oid }));
    const { tree, hunks } = await writeTrees(gitDir, records, paired, env);
    const changed = read.map((r): ChangedFile => (r.was === null ? { path: r.path, was: null } : { path: r.path, was: r.was, hunks: hunks.shift()! }));
    return { tree, changed, unread };
  } finally {
    await Promise.all([rm(index, { force: true }), removeTree(blobs)]);
  }
}
