/**
 * Git repos a test writes in its own process (AFK-9478): a commit is its
 * blobs, trees and commit written as loose objects and the branch moved by
 * its file, where `git add`, `git commit` and a fetch into the mirror forked
 * git each time, and each fork can stall several-fold in a check pod
 * (AFK-4701). git-objects-testing.test.ts holds the writer to git's own
 * commit ids for each shape the fixtures write, and to `git fsck --strict`.
 *
 * Only what the fixtures need: regular files (mode 100644), refs as files
 * (`--ref-format=files`), and parents read back from loose objects, so a repo
 * whose objects git has since packed takes its commits from git again.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { deflateSync, inflateSync } from "node:zlib";

/** Who wrote a commit, and when: seconds since the epoch, in UTC. */
export interface Signature {
  name: string;
  email: string;
  at: number;
}

/** The fixtures' author, as `-c user.name=session -c user.email=s@afk.invalid` named it. */
export const SESSION_AUTHOR = { name: "session", email: "s@afk.invalid" } as const;

/** Now, as git stamps a commit: whole seconds on the test's clock. */
export const nowSeconds = (): number => Math.floor(Date.now() / 1000);

/**
 * A git directory as `git init --ref-format=files -b <branch>` makes one, as
 * far as git reads it: `dir` is the work tree, or the repo itself where
 * `bare`. `alternates` names another repo's objects directory to read from,
 * as a mirror reading its checkout's objects in place (AFK-7540).
 */
export function initRepo(dir: string, opts: { bare?: boolean; branch?: string; alternates?: string } = {}): string {
  const gitDir = opts.bare ? dir : path.join(dir, ".git");
  for (const sub of ["objects/info", "objects/pack", "refs/heads", "refs/tags"]) mkdirSync(path.join(gitDir, sub), { recursive: true });
  writeFileSync(path.join(gitDir, "HEAD"), `ref: refs/heads/${opts.branch ?? "main"}\n`);
  writeFileSync(path.join(gitDir, "config"), `[core]\n\trepositoryformatversion = 0\n\tfilemode = true\n\tbare = ${opts.bare ? "true" : "false"}\n${opts.bare ? "" : "\tlogallrefupdates = true\n"}`);
  if (opts.alternates) writeFileSync(path.join(gitDir, "objects", "info", "alternates"), `${opts.alternates}\n`);
  return gitDir;
}

/** Write one object, loose, and return its id. */
function writeObject(gitDir: string, type: string, body: Buffer): string {
  const raw = Buffer.concat([Buffer.from(`${type} ${body.length}\0`), body]);
  const id = createHash("sha1").update(raw).digest("hex");
  const dir = path.join(gitDir, "objects", id.slice(0, 2));
  // An object already there is this one: git leaves its own read-only, so none is written twice.
  if (existsSync(path.join(dir, id.slice(2)))) return id;
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, id.slice(2)), deflateSync(raw));
  return id;
}

/** One loose object's type and body. */
function readObject(gitDir: string, id: string): { type: string; body: Buffer } {
  const raw = inflateSync(readFileSync(path.join(gitDir, "objects", id.slice(0, 2), id.slice(2))));
  const nul = raw.indexOf(0);
  return { type: raw.subarray(0, nul).toString().split(" ")[0], body: raw.subarray(nul + 1) };
}

/** Every file under a tree, by path, to its mode and blob. */
function filesOf(gitDir: string, tree: string, prefix = "", into = new Map<string, { mode: string; id: string }>()) {
  const { body } = readObject(gitDir, tree);
  for (let at = 0; at < body.length; ) {
    const space = body.indexOf(0x20, at);
    const nul = body.indexOf(0, space);
    const mode = body.subarray(at, space).toString();
    const name = body.subarray(space + 1, nul).toString();
    const id = body.subarray(nul + 1, nul + 21).toString("hex");
    at = nul + 21;
    if (mode === "40000") filesOf(gitDir, id, `${prefix}${name}/`, into);
    else into.set(`${prefix}${name}`, { mode, id });
  }
  return into;
}

/** Write the trees holding `files`, and return the root's id. */
function writeTree(gitDir: string, files: Map<string, { mode: string; id: string }>): string {
  const here = new Map<string, { mode: string; id: string }>();
  const below = new Map<string, Map<string, { mode: string; id: string }>>();
  for (const [file, entry] of files) {
    const slash = file.indexOf("/");
    if (slash < 0) here.set(file, entry);
    else {
      const dir = file.slice(0, slash);
      if (!below.has(dir)) below.set(dir, new Map());
      below.get(dir)!.set(file.slice(slash + 1), entry);
    }
  }
  for (const [dir, inner] of below) here.set(dir, { mode: "40000", id: writeTree(gitDir, inner) });
  // git sorts a tree's entries by name, a directory's as though it ended in "/".
  const key = (name: string) => (here.get(name)!.mode === "40000" ? `${name}/` : name);
  const names = [...here.keys()].sort((a, b) => (Buffer.compare(Buffer.from(key(a)), Buffer.from(key(b)))));
  const body = Buffer.concat(names.flatMap((name) => [Buffer.from(`${here.get(name)!.mode} ${name}\0`), Buffer.from(here.get(name)!.id, "hex")]));
  return writeObject(gitDir, "tree", body);
}

/** The commit a branch's file names in `gitDir`, or null where it is unborn. */
export function branchTip(gitDir: string, branch = "main"): string | null {
  try {
    return readFileSync(path.join(gitDir, "refs", "heads", branch), "utf8").trim() || null;
  } catch {
    return null;
  }
}

/**
 * Commit `files` over the parent's tree in `gitDir`, a file changed or added
 * at each path, and return the commit's id. `message` is stored as given: `git
 * commit -m` adds a newline to it, and fast-import's data doesn't. No files is
 * `git commit --allow-empty`, the parent's tree. The branch moves only where
 * `branch` names one, by its file, a nested name's directories made.
 */
export function writeCommit(
  gitDir: string,
  o: { files: Record<string, string>; message: string; parent?: string | null; author?: Omit<Signature, "at">; at?: number; branch?: string },
): string {
  const parent = o.parent === undefined ? branchTip(gitDir, o.branch ?? "main") : o.parent;
  const files = parent ? filesOf(gitDir, /^tree ([0-9a-f]{40})$/m.exec(readObject(gitDir, parent).body.toString())![1]) : new Map<string, { mode: string; id: string }>();
  for (const [file, text] of Object.entries(o.files)) files.set(file, { mode: "100644", id: writeObject(gitDir, "blob", Buffer.from(text)) });
  const who = o.author ?? SESSION_AUTHOR;
  const sig = `${who.name} <${who.email}> ${o.at ?? nowSeconds()} +0000`;
  const body = `tree ${writeTree(gitDir, files)}\n${parent ? `parent ${parent}\n` : ""}author ${sig}\ncommitter ${sig}\n\n${o.message}`;
  const id = writeObject(gitDir, "commit", Buffer.from(body));
  if (o.branch) {
    // A nested name, such as a Do's s/<ref>/<branch>, is a directory of git's own.
    mkdirSync(path.dirname(path.join(gitDir, "refs", "heads", o.branch)), { recursive: true });
    writeFileSync(path.join(gitDir, "refs", "heads", o.branch), `${id}\n`);
  }
  return id;
}

/**
 * Commit `files` on `main` in the checkout at `dir`, as `git add` and `git
 * commit -m` would: the files written to the work tree too, the message given
 * git's newline, and the branch moved. Returns the commit.
 */
export function commitFiles(dir: string, files: Record<string, string>, message: string): string {
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    writeFileSync(path.join(dir, file), text);
  }
  return writeCommit(path.join(dir, ".git"), { files, message: `${message}\n`, branch: "main" });
}
