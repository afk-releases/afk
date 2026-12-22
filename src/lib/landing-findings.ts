import { execFile } from "node:child_process";
import { CHILD_OUTPUT_BYTES, rethrowNamed } from "./child-output";
import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { parse as parseYaml } from "yaml";
import type { LandingChange } from "./landing-change";

/**
 * The lander's own findings on a landing (AFK-1146, decision 9 of AFK-988's
 * plan: "afk tries to move checks earlier"). Part of what a review of a
 * change judges is deterministic: which tests a change deletes or skips,
 * which goldens it edits, which packages it brings in and whether they run
 * install scripts, and which files it takes past 2,000 lines (AFK-2360). The
 * lander works those out once, as each landing lands, and records them as
 * check runs named `tests`, `dependencies` and `long-files`, on the landing's
 * record. The roles' per-commit review read them until it retired
 * (AFK-1751). Since AFK-1980 a Do's Verify reads the same ones worked out over
 * its branch before it lands, and a release Verify reads the recorded ones
 * for the commits no Verify read (`verify-findings.ts`).
 *
 * All only record: a deleted test, a new package or a long file can be right, and that
 * judgement stays the reviewers'. Neither runs the candidate's code. The
 * diff is read with git in the lander's clone, and a package's publish date
 * and install scripts from its registry.
 */

const exec = promisify(execFile);

const TEST_FILE = /(^|\/)(__tests__|tests?|spec|e2e)\/|\.(test|spec)\.[cm]?[jt]sx?$|_test\.(go|py)$|(^|\/)test_[^/]+\.py$|Tests?\.swift$/;
const GOLDEN = /(^|\/)__snapshots__\/|\.snap$|(^|\/)(golden|goldens|testdata|fixtures?)\/|\.golden(\.|$)/i;
/** A test case's opening line, in the frameworks afk's products use. */
const CASE = /^\s*(it|test)(\.(skip|only|todo|fixme|each\([^)]*\)))?\s*\(|^\s*func Test\w+\(|^\s*def test_\w+\(|^\s*func test\w+\(\)/;
/** An added line that skips or narrows tests. */
const SKIP = /\b(it|test|describe|suite)\.(skip|only|todo|fixme)\b|\b(xit|xdescribe|xtest|fit|fdescribe)\s*\(|@pytest\.mark\.skip|\bt\.Skip(Now|f)?\(|\bXCTSkip\b|\bunittest\.skip\b/;

export interface TestFindings {
  deleted: string[];
  skips: { path: string; line: string }[];
  /** Per test file whose cases dropped: how many went and how many came. */
  fewerCases: { path: string; removed: number; added: number }[];
  goldens: string[];
}

/** What a change does to tests, from its paths and each one's added and removed lines. */
export function testFindings(change: LandingChange): TestFindings {
  const out: TestFindings = { deleted: [], skips: [], fewerCases: [], goldens: [] };
  for (const c of change.files) {
    if (c.status === "D" && TEST_FILE.test(c.path)) out.deleted.push(c.path);
    if (c.status !== "A" && GOLDEN.test(c.path)) out.goldens.push(c.path);
  }
  // A deleted test file is named as deleted, never as thinned.
  for (const c of change.files.filter((f) => f.status !== "D" && TEST_FILE.test(f.path))) {
    for (const a of c.patch.added) if (SKIP.test(a.text)) out.skips.push({ path: c.path, line: a.text.trim().slice(0, 160) });
    const added = c.patch.added.filter((a) => CASE.test(a.text)).length;
    const removed = c.patch.removed.filter((r) => CASE.test(r.text)).length;
    if (removed > added) out.fewerCases.push({ path: c.path, removed, added });
  }
  return out;
}

export function describeTestFindings(f: TestFindings): string {
  const lines: string[] = [];
  for (const p of f.deleted) lines.push(`deleted test file: ${p}`);
  for (const c of f.fewerCases) lines.push(`fewer test cases: ${c.path} (${c.removed} removed, ${c.added} added)`);
  for (const s of f.skips) lines.push(`adds a skip or only: ${s.path}: ${s.line}`);
  for (const g of f.goldens) lines.push(`edits a snapshot or golden: ${g}`);
  const n = lines.length;
  return [n === 0 ? "nothing found: no test deleted, skipped or thinned, and no golden edited" : `${n} finding${n === 1 ? "" : "s"} for the reviewers to weigh:`, ...lines].join("\n");
}

/* ---------- dependencies ---------- */

/** The npm-family lockfiles the lander reads; any other lockfile is named as not read. */
const NPM_LOCKS = /(^|\/)(pnpm-lock\.yaml|package-lock\.json|npm-shrinkwrap\.json)$/;
const OTHER_LOCKS = /(^|\/)(yarn\.lock|bun\.lockb?|go\.sum|poetry\.lock|uv\.lock|Pipfile\.lock|requirements[^/]*\.txt|Cargo\.lock|Gemfile\.lock|Package\.resolved|Podfile\.lock|composer\.lock)$/;

export const isNpmLockfile = (p: string) => NPM_LOCKS.test(p);
export const isOtherLockfile = (p: string) => OTHER_LOCKS.test(p);

/** Every `name@version` a lockfile resolves, from its text; empty for a missing or unreadable one. */
export function lockfilePackages(path: string, text: string | null): Set<string> {
  const out = new Set<string>();
  if (!text) return out;
  try {
    if (path.endsWith(".json")) {
      const doc = JSON.parse(text) as { packages?: Record<string, { version?: string; name?: string; link?: boolean }>; dependencies?: Record<string, { version?: string }> };
      for (const [key, p] of Object.entries(doc.packages ?? {})) {
        if (!key || p.link || !p.version) continue;
        const name = p.name ?? key.slice(key.lastIndexOf("node_modules/") + "node_modules/".length);
        out.add(`${name}@${p.version}`);
      }
      // lockfileVersion 1
      if (!doc.packages) for (const [name, p] of Object.entries(doc.dependencies ?? {})) if (p.version) out.add(`${name}@${p.version}`);
      return out;
    }
    const doc = parseYaml(text, { maxAliasCount: 1000 }) as { packages?: Record<string, unknown> } | null;
    for (const key of Object.keys(doc?.packages ?? {})) {
      // pnpm 9: `name@version` or `@scope/name@version`; pnpm 6–8: `/name@version` or `/name/version`, each with any `(peer@x)` suffix.
      const k = key.replace(/^\//, "").replace(/\(.*$/, "");
      const at = k.lastIndexOf("@");
      if (at > 0) out.add(k);
      else {
        const slash = k.lastIndexOf("/");
        if (slash > 0) out.add(`${k.slice(0, slash)}@${k.slice(slash + 1)}`);
      }
    }
  } catch {
    // An unreadable lockfile reads as resolving nothing: the finding says it couldn't be read.
  }
  return out;
}

export interface PackageFacts {
  publishedAt: string | null;
  installScripts: string[];
  error?: string;
}

/** Looks up a package version's publish date and install scripts. */
export type PackageLookup = (name: string, version: string) => Promise<PackageFacts>;

const INSTALL_SCRIPTS = ["preinstall", "install", "postinstall", "prepare"];
/**
 * How many registry lookups run at once (AFK-8985): every new package is
 * looked up, so none goes unflagged, and this bounds what a landing asks of
 * the registry at a time, not how much. npm's registry asks for no more than
 * a fair use of it and publishes no rate; eight at once over a 500-package
 * lockfile change is a few seconds of requests, one document per name, read
 * once a run.
 */
export const LOOKUPS_AT_ONCE = 8;
/** A package this young is worth a reviewer's look: most malicious publishes are pulled within days. */
const YOUNG_MS = 7 * 24 * 3_600_000;

/** npm's registry, with a timeout: one document per name, read once a run. */
export function npmLookup(registry = process.env.AFK_NPM_REGISTRY ?? "https://registry.npmjs.org"): PackageLookup {
  const docs = new Map<string, Promise<{ time?: Record<string, string>; versions?: Record<string, { scripts?: Record<string, string> }> }>>();
  return async (name, version) => {
    try {
      let doc = docs.get(name);
      if (!doc) {
        doc = fetch(`${registry}/${name.replace("/", "%2f")}`, { signal: AbortSignal.timeout(15_000), headers: { accept: "application/json" } }).then(async (r) => {
          if (!r.ok) throw new Error(`the registry answered ${r.status}`);
          return r.json();
        });
        docs.set(name, doc);
      }
      const d = await doc;
      const scripts = d.versions?.[version]?.scripts ?? {};
      if (!d.versions?.[version]) return { publishedAt: d.time?.[version] ?? null, installScripts: [], error: `the registry has no ${version}` };
      return { publishedAt: d.time?.[version] ?? null, installScripts: INSTALL_SCRIPTS.filter((s) => scripts[s]) };
    } catch (e) {
      return { publishedAt: null, installScripts: [], error: (e as Error).message };
    }
  };
}

export interface LockfileChange {
  path: string;
  before: string | null;
  after: string | null;
}

export interface DependencyFinding {
  lockfile: string;
  name: string;
  version: string;
  /** The versions of it the lockfile resolved before, where it had any. */
  was: string[];
  facts: PackageFacts | null;
}

/** The packages each changed npm lockfile now resolves that it didn't, with their facts. */
export async function dependencyFindings(changes: LockfileChange[], lookup: PackageLookup): Promise<{ found: DependencyFinding[] }> {
  const found: DependencyFinding[] = [];
  for (const c of changes) {
    const before = lockfilePackages(c.path, c.before);
    for (const id of lockfilePackages(c.path, c.after)) {
      if (before.has(id)) continue;
      const at = id.lastIndexOf("@");
      const name = id.slice(0, at);
      const was = [...before].filter((b) => b.slice(0, b.lastIndexOf("@")) === name).map((b) => b.slice(b.lastIndexOf("@") + 1));
      found.push({ lockfile: c.path, name, version: id.slice(at + 1), was, facts: null });
    }
  }
  let next = 0;
  const worker = async () => {
    while (next < found.length) {
      const f = found[next++];
      f.facts = await lookup(f.name, f.version);
    }
  };
  await Promise.all(Array.from({ length: Math.min(LOOKUPS_AT_ONCE, found.length) }, worker));
  return { found };
}

/**
 * `before` names the moment a young package's age is counted to: the
 * landing, where the lander records it, or the Verify reading a branch
 * before it lands (AFK-1980).
 */
export function describeDependencyFindings(r: { found: DependencyFinding[] }, others: string[], at = new Date(), before = "landing"): string {
  const lines: string[] = [];
  for (const f of r.found) {
    const what = f.was.length ? `${f.was.join(", ")} → ${f.version}` : `${f.version} (new)`;
    const facts: string[] = [];
    if (f.facts?.publishedAt) {
      const age = at.getTime() - new Date(f.facts.publishedAt).getTime();
      facts.push(`published ${f.facts.publishedAt.slice(0, 10)}${age < YOUNG_MS ? ` ⚠ ${Math.max(0, Math.floor(age / 86_400_000))}d before ${before}` : ""}`);
    }
    if (f.facts?.installScripts.length) facts.push(`⚠ install scripts: ${f.facts.installScripts.join(", ")}`);
    if (f.facts?.error) facts.push(`not looked up: ${f.facts.error}`);
    lines.push(`${f.lockfile}: ${f.name} ${what}${facts.length ? ` — ${facts.join("; ")}` : ""}`);
  }
  for (const o of others) lines.push(`${o}: changed, and not read (the lander reads npm lockfiles only)`);
  const n = r.found.length;
  const head = n === 0 && others.length === 0 ? "nothing found: no lockfile resolves a new package" : `${n} package version${n === 1 ? "" : "s"} new to a lockfile, for the reviewers to weigh:`;
  return [head, ...lines].join("\n");
}

/* ---------- reading a change ---------- */

/*
 * Many files at commits in one git process (AFK-14743): `git cat-file
 * --batch` where a `git show` each would start one per file.
 */

/** A file at a revision, to read with {@link filesAt}. */
export interface FileAt {
  rev: string;
  path: string;
}

const keyOf = (f: FileAt) => `${f.rev}:${f.path}`;

/**
 * Each file's text as `git show <rev>:<path>` prints it, by `rev:path`, or
 * null where that fails: in one `git cat-file --batch` for all of them. A
 * read past the bound one `show` has (`CHILD_OUTPUT_BYTES`), a name the
 * batch can't carry (a newline in it) and anything but a blob are read one
 * `show` each, so a batch refuses nothing a read of each would have read.
 * `bound` is a test's own, in place of the hub's.
 */
export async function filesAt(gitDir: string, files: FileAt[], bound = CHILD_OUTPUT_BYTES): Promise<Map<string, string | null>> {
  const carried = (f: FileAt) => !/[\n\r]/.test(keyOf(f));
  const batched = [...new Map(files.filter(carried).map((f) => [keyOf(f), f])).values()];
  const read = batched.length > 0 ? await catBatch(gitDir, batched.map(keyOf), bound) : new Map<string, string | null>();
  const out = new Map<string, string | null>();
  for (const [name, text] of read ?? []) out.set(name, text);
  // What the batch didn't read: a name it can't carry, anything but a blob, or all of them where it failed.
  for (const f of files) {
    if (out.has(keyOf(f))) continue;
    const r = await exec("git", ["show", keyOf(f)], { cwd: gitDir, maxBuffer: bound }).then((x) => x.stdout, () => null);
    out.set(keyOf(f), r);
  }
  return out;
}

/**
 * `git cat-file --batch` over `names`: each blob's text by name, null for one
 * git says is missing, and left out where it is no blob, for a read of its
 * own. Null where the batch fails or runs past the bound.
 */
async function catBatch(gitDir: string, names: string[], bound: number): Promise<Map<string, string | null> | null> {
  const p = exec("git", ["cat-file", "--batch"], { cwd: gitDir, encoding: "buffer", maxBuffer: bound });
  p.child.stdin?.on("error", () => {});
  p.child.stdin?.end(`${names.join("\n")}\n`);
  // A batch past the bound, or one that fails, is read a file at a time.
  const buf = await p.then((r) => r.stdout, () => null);
  if (buf === null) return null;
  const texts = new Map<string, string | null>();
  let at = 0;
  for (const name of names) {
    const nl = buf.indexOf(10, at);
    if (nl < 0) return null;
    const header = buf.subarray(at, nl).toString("utf8");
    if (header === `${name} missing` || header === `${name} ambiguous`) {
      texts.set(name, null);
      at = nl + 1;
      continue;
    }
    const [, type, size] = header.split(" ");
    const n = Number(size);
    if (!Number.isFinite(n)) return null;
    if (type === "blob") texts.set(name, buf.subarray(nl + 1, nl + 1 + n).toString("utf8"));
    at = nl + 1 + n + 1;
  }
  return texts;
}

/** The `tests` finding over a change. */
export function testsOfChange(change: LandingChange): string {
  return describeTestFindings(testFindings(change));
}

/** The `dependencies` finding over a change, its lockfiles read whole in `clone`. */
export async function dependenciesOfChange(clone: string, change: LandingChange, lookup: PackageLookup = npmLookup(), at = new Date(), before = "landing"): Promise<string> {
  const { base, head, files: changes } = change;
  const locks = changes.filter((c) => isNpmLockfile(c.path) && c.status !== "D");
  // Every lockfile at both ends in one read (AFK-14743).
  const texts = await filesAt(clone, locks.flatMap((c) => [...(c.status === "A" ? [] : [{ rev: base, path: c.path }]), { rev: head, path: c.path }]));
  const read = locks.map((c) => ({ path: c.path, before: c.status === "A" ? null : (texts.get(`${base}:${c.path}`) ?? null), after: texts.get(`${head}:${c.path}`) ?? null }));
  const others = changes.filter((c) => isOtherLockfile(c.path) && c.status !== "D").map((c) => c.path);
  return describeDependencyFindings(await dependencyFindings(read, lookup), others, at, before);
}

/* ---------- long files ---------- */

/** The default length of one read of a file by a session: a longer file is read in pieces, every time (AFK-2360). */
export const LONG_FILE_LINES = 2_000;

/** Lockfiles across the package managers afk's products use, beyond those the dependencies finding reads: never long-file findings. */
const MORE_LOCKS = /(^|\/)(bun\.lock|deno\.lock|pubspec\.lock|mix\.lock|flake\.lock|gradle\.lockfile|packages\.lock\.json|Manifest\.toml)$/;
/** Any lockfile the lander recognises: a change to one runs every check (AFK-2435). */
export const isLockfile = (p: string) => NPM_LOCKS.test(p) || OTHER_LOCKS.test(p) || MORE_LOCKS.test(p);

export interface LongFile {
  path: string;
  /** Its lines at the base, or null where it didn't exist there. */
  before: number | null;
  after: number;
}

/** A text's lines, as `wc -l` counts them, plus a last line with no newline. */
export function lineCount(text: string): number {
  if (!text) return 0;
  let n = 0;
  for (let i = text.indexOf("\n"); i !== -1; i = text.indexOf("\n", i + 1)) n++;
  return text.endsWith("\n") ? n : n + 1;
}

/** Whether a file going from `before` lines (null: absent) to `after` crosses the line. A file already over it that grows doesn't. */
export const crossesLongLine = (before: number | null, after: number) => after > LONG_FILE_LINES && (before === null || before <= LONG_FILE_LINES);

export function describeLongFiles(found: LongFile[]): string {
  const n = found.length;
  if (n === 0) return `nothing found: no file taken past ${LONG_FILE_LINES.toLocaleString("en-GB")} lines`;
  const lines = found.map((f) => `${f.path}: ${f.before === null ? "new," : `${f.before.toLocaleString("en-GB")} →`} ${f.after.toLocaleString("en-GB")} lines`);
  return [`${n} file${n === 1 ? "" : "s"} taken past ${LONG_FILE_LINES.toLocaleString("en-GB")} lines, the length a session reads in one go, for the reviewers to weigh:`, ...lines].join("\n");
}

/**
 * Paths the head's `.gitattributes` marks generated (`linguist-generated`)
 * or not to be diffed (`-diff`, which `binary` also sets), read at the head
 * itself so it works in a bare repo too. Through an index of the head's own,
 * since `check-attr --source` needs git 2.40 and the hub's image has 2.39.
 */
async function generatedPaths(clone: string, head: string, paths: string[]): Promise<Set<string>> {
  const out = new Set<string>();
  if (!paths.length) return out;
  const index = path.join(/*turbopackIgnore: true*/ tmpdir(), `afk-attrs-${randomUUID()}.index`);
  const env = { ...process.env, GIT_INDEX_FILE: index };
  let r: string;
  try {
    await exec("git", ["read-tree", head], { cwd: clone, env });
    r = (await exec("git", ["check-attr", "-z", "--cached", "linguist-generated", "diff", "--", ...paths], { cwd: clone, env, maxBuffer: CHILD_OUTPUT_BYTES }).catch(rethrowNamed)).stdout;
  } finally {
    await rm(index, { force: true });
  }
  const parts = r.split("\0");
  for (let i = 0; i + 2 < parts.length; i += 3) {
    const [path, attr, value] = [parts[i], parts[i + 1], parts[i + 2]];
    if (attr === "linguist-generated" && (value === "set" || value === "true")) out.add(path);
    if (attr === "diff" && value === "unset") out.add(path);
  }
  return out;
}

/**
 * Of `paths`, those that cross the line from `base` to `head`: each at the
 * head in one read, and at the base only those now long (AFK-14743).
 */
async function crossingAt(clone: string, base: string, head: string, paths: string[]): Promise<LongFile[]> {
  const heads = await filesAt(clone, paths.map((p) => ({ rev: head, path: p })));
  const long = paths.map((p) => ({ path: p, text: heads.get(`${head}:${p}`) ?? null })).flatMap((f) => (f.text === null ? [] : [{ path: f.path, after: lineCount(f.text) }]));
  const past = long.filter((l) => l.after > LONG_FILE_LINES);
  const bases = await filesAt(clone, past.map((l) => ({ rev: base, path: l.path })));
  const found: LongFile[] = [];
  for (const l of past) {
    const was = bases.get(`${base}:${l.path}`) ?? null;
    const before = was === null ? null : lineCount(was);
    if (crossesLongLine(before, l.after)) found.push({ path: l.path, before, after: l.after });
  }
  return found;
}

/**
 * The `long-files` finding over a change: each file it adds or modifies that
 * has more than 2,000 lines at its head and had 2,000 or fewer at its base,
 * or didn't exist there. Lockfiles, snapshots and goldens, binaries and what
 * `.gitattributes` marks generated or `-diff` are skipped. Files already
 * over the line are the codebase pass's to propose splits for.
 */
export async function longFilesOfChange(clone: string, change: LandingChange): Promise<string> {
  const { base, head } = change;
  // numstat says null for a binary, and how much each file grew: one that didn't grow, or went, can't cross.
  const grew: { path: string; added: number; removed: number }[] = [];
  for (const c of change.files) {
    if (c.added === null || c.deleted === null || isLockfile(c.path) || GOLDEN.test(c.path)) continue;
    if (c.added > c.deleted) grew.push({ path: c.path, added: c.added, removed: c.deleted });
  }
  const found = await crossingAt(clone, base, head, grew.map((g) => g.path));
  const generated = await generatedPaths(clone, head, found.map((f) => f.path));
  return describeLongFiles(found.filter((f) => !generated.has(f.path)));
}
