import { execFile, spawn } from "node:child_process";
import { CHILD_OUTPUT_BYTES, isOverrun, namedOverrun, rethrowNamed } from "./child-output";
import { idleCommand } from "./child-nice";
import { promisify } from "node:util";
import type { Client } from "./domain/clients";
import type { Product, ProductRepo } from "./domain/products";
import { getClient, listClients } from "./store/bound/clients";
import { getDoc, listDocsFor } from "./store/bound/docs";
import { listProducts } from "./store/bound/products";
import { PERSONAL_CLIENT_ID } from "./store/clients";
import { DOC_LINK, EXPORT_DIR, exportedIdOf, exportedSelection, fileName } from "./docs-export";
import { githubRepoOf } from "./git-of-record";
import { bareRepoPath, prepareBare } from "./git-remote";
import { commitsIn } from "./lander-git";
import { sectionsOf, type LandingChange } from "./landing-change";
import { DEFAULT_TODO_PREFIX } from "./refs";
import { log } from "./log";
import { removeTree } from "./remove-tree";
import { pathMatcher } from "./path-match";

/**
 * The guard on a public repo (AFK-1050, the *Guard* of AFK-1043's plan).
 *
 * A public repo's code reaches people outside its client, published or
 * installed by other organisations, and so does what each landing on it
 * adds, so the lander refuses one that adds another client's names or a
 * secret. What counts as
 * another client's is read from the store at the moment of landing, so a new
 * client is covered without a change, and the list never appears in the repo
 * it guards: a check in `.afk/checks.yaml` couldn't hold it without
 * carrying it to them. A finding names the file, the line and the kind of thing
 * that matched, never the term itself.
 *
 * Kinds, for every client but the repo's own:
 * - the client's name and slug, except the built-in Personal client's, which
 *   are afk's own label for it on every installation, not anyone's name;
 * - each product's name and slug;
 * - each repo's name, in afk and in its remote URL (`shop` may be no
 *   product's name, only its repo's);
 * - each ref prefix, followed by a number (`ACME-12`);
 * - each GitHub owner of its repos, other than the guarded repo's own.
 *
 * A name a term of the repo's own client also carries is left out, as is the
 * default ref prefix nobody chose. Names match as whole words, case aside;
 * a prefix matches as written.
 *
 * Secrets are gitleaks' (`GITLEAKS`), run by the lander in a container as a
 * check is. A deliberate fake, such as a redaction test's, carries
 * `gitleaks:allow` on its line.
 *
 * Identifiers (AFK-1197) are the third half: what would map an installation
 * the product keeps in its repos that aren't public (afk-deploy, for afk),
 * read from each one's main at the moment of landing, so the list never
 * appears in the repo it guards. See `privateIdentifiers`.
 */

const exec = promisify(execFile);

export type GuardKind = "client" | "product" | "repo" | "prefix" | "owner";

/** What a finding says matched: the kind, never the term. */
export const GUARD_KINDS: Record<GuardKind, string> = {
  client: "another client's name",
  product: "another client's product name or slug",
  repo: "another client's repo name",
  prefix: "another client's ref prefix",
  owner: "another client's GitHub owner",
};

/** One term, held only in memory: its kind and the expression that finds it. */
export interface GuardTerm {
  kind: GuardKind;
  test: RegExp;
  /** Lower-case text a line must contain to be worth testing, for a whole-tree prefilter. */
  needle: string;
}

/** Where a landing or a tree names another client: a file, its line (null for its path) and what kind of thing. */
export interface GuardFinding {
  path: string;
  line: number | null;
  kind: string;
  /** Set where what matched is one of the product's private identifiers (AFK-1197), not a name. */
  identifier?: true;
}

/** What a public repo is guarded by: other clients' names, and its product's private identifiers. */
export interface Guard {
  terms: GuardTerm[];
  identifiers: PrivateIdentifiers | null;
}

/**
 * What gitleaks exits with on a finding, and on nothing else (AFK-2586).
 * gitleaks v8.30.1 exits 1 when it stops as well (a fatal error, such as a
 * config that won't parse, or a partial scan), a shell 2, 126 or 127, and a
 * signal 128 and up, so none of those reads as a secret found.
 */
export const GITLEAKS_FOUND_EXIT = 42;

/** Whether a gitleaks run found a secret (AFK-2586): only its finding's own exit code says so. */
export function gitleaksFound(scan: { state: string; exitCode?: number }): boolean {
  return scan.state === "failed" && scan.exitCode === GITLEAKS_FOUND_EXIT;
}

/**
 * How a gitleaks run that neither passed nor found a secret ended, in
 * words that follow "gitleaks" (AFK-2586). None says it found nothing: a
 * scan that stopped may have printed findings first.
 */
export function gitleaksStopped(scan: { state: string; exitCode?: number; killed?: string; room?: true }): string {
  if (scan.killed) return `couldn't finish, as ${scan.killed}, and a retry meets the same limit`;
  if (scan.state === "failed") return scan.exitCode === undefined ? "failed before it finished" : `stopped with exit ${scan.exitCode} before it finished`;
  return `${scan.state.replace("_", " ")}${scan.room ? " for want of room" : ""} before it finished`;
}

/**
 * The pinned gitleaks image, as the security pass runs it, and how it scans
 * `/work`: a copy without the tree's own `.gitleaksignore` and
 * `.gitleaks.toml`, which gitleaks would read whatever its flags say, so a
 * branch could otherwise silence its own finding. A deliberate fake is marked
 * on its line instead. Each finding prints its file, line and rule, redacted.
 * A finding exits `GITLEAKS_FOUND_EXIT`.
 *
 * Every file is read, whatever its size (AFK-8985): gitleaks reads a file in
 * chunks, so its memory doesn't grow with the file. Measured with v8.30.1 on
 * 24 Nov 2026, a 122 MB text file took 11 s at a 77 MiB peak and a 50 MB
 * file of one line 69 MiB, where `--max-target-megabytes` skipped either
 * with a warning and passed. Time is what a large tree costs, and
 * `timeoutMs` ends a scan that outgrows it as one that didn't finish, which
 * refuses rather than passes. A binary gitleaks still skips, as it always has.
 */
export const GITLEAKS = {
  image: "zricethezav/gitleaks:v8.30.1",
  command: [
    "mkdir -p /tmp/scan",
    "tar -C /work --exclude=./.git --exclude=.gitleaksignore --exclude=.gitleaks.toml -cf - . | tar -C /tmp/scan -xf -",
    "cd /tmp/scan",
    `gitleaks dir . --no-banner --no-color --redact --verbose --exit-code ${GITLEAKS_FOUND_EXIT}`,
  ].join(" && "),
  timeoutMs: 10 * 60_000,
  // What the scan's pod may hold, so it can't take its node's memory from what runs beside it. Measured over afk's
  // own tree, 58 MB in its scan copy: gitleaks 8.30.1 peaked at 110 MiB resident (24 Nov 2026, AFK-8998), and the
  // copy in /tmp adds about its own size in page cache, so a scan holds about 30 MiB and 2.4 bytes a byte scanned,
  // as the landing scan's readings do (`LANDING_SCAN_MEASURED_BYTES`). 1 GiB is twice that for a tree of about
  // 200 MB. A scan killed at it refuses in words that name it (`gitleaksStopped`), never as clean.
  memoryBytes: 1024 * 1024 * 1024,
};

/** The most findings one result carries; the count says how many more there were. */
export const MAX_FINDINGS = 50;

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function nameTerm(kind: GuardKind, name: string): GuardTerm {
  const words = name.trim().split(/\s+/).map(escape).join("\\s+");
  return { kind, test: new RegExp(`(?<![A-Za-z0-9])${words}(?![A-Za-z0-9])`, "i"), needle: name.trim().split(/\s+/)[0].toLowerCase() };
}

function prefixTerm(prefix: string): GuardTerm {
  return { kind: "prefix", test: new RegExp(`(?<![A-Za-z0-9])${escape(prefix)}-[0-9]+`), needle: `${prefix.toLowerCase()}-` };
}

/** The repo name in a remote URL: `shop` of `git@github.com:acme/shop.git`. */
function remoteRepoName(url: string | null): string | null {
  if (!url) return null;
  const m = /([^/:]+?)(?:\.git)?\/?$/.exec(url.trim());
  return m ? m[1] : null;
}

function repoNames(p: Product): string[] {
  return [...p.repos, ...p.archivedRepos].flatMap((r) => [r.name, remoteRepoName(r.remoteUrl)]).filter((n): n is string => Boolean(n));
}

/**
 * The terms that guard `repo` of `product`, read from the store now: every
 * client's but the product's own.
 */
export async function guardTerms(product: Product, repo: ProductRepo): Promise<GuardTerm[]> {
  const [clients, products] = await Promise.all([listClients(), listProducts()]);
  const own = (await getClient(product.clientId)) ?? null;
  const ownProducts = products.filter((p) => p.clientId === product.clientId);
  const ownNames = new Set(
    [own?.name, own?.slug, ...ownProducts.flatMap((p) => [p.name, p.slug, ...repoNames(p)])]
      .filter((n): n is string => Boolean(n))
      .map((n) => n.trim().toLowerCase()),
  );
  const ownPrefixes = new Set([DEFAULT_TODO_PREFIX, own?.todoPrefix, ...ownProducts.map((p) => p.todoPrefix)].filter(Boolean) as string[]);
  const ownOwner = githubRepoOf(repo.remoteUrl)?.owner.toLowerCase() ?? null;

  const terms = new Map<string, GuardTerm>();
  const add = (kind: GuardKind, name: string | null | undefined) => {
    const n = name?.trim();
    // Shorter than three, a name is no name: it would match prose.
    if (!n || n.length < 3 || ownNames.has(n.toLowerCase())) return;
    const key = `name:${n.toLowerCase()}`;
    if (!terms.has(key)) terms.set(key, nameTerm(kind, n));
  };
  const others: Client[] = clients.filter((c) => c.id !== product.clientId);
  for (const c of others) {
    if (c.id !== PERSONAL_CLIENT_ID) {
      add("client", c.name);
      add("client", c.slug);
    }
    const theirs = products.filter((p) => p.clientId === c.id);
    for (const p of theirs) {
      add("product", p.name);
      add("product", p.slug);
    }
    for (const p of theirs) for (const n of repoNames(p)) add("repo", n);
    for (const prefix of [c.todoPrefix, ...theirs.map((p) => p.todoPrefix)]) {
      if (!prefix || ownPrefixes.has(prefix) || terms.has(`prefix:${prefix}`)) continue;
      terms.set(`prefix:${prefix}`, prefixTerm(prefix));
    }
    for (const p of theirs) {
      for (const r of [...p.repos, ...p.archivedRepos]) {
        const owner = githubRepoOf(r.remoteUrl)?.owner;
        if (!owner || owner.toLowerCase() === ownOwner) continue;
        const key = `name:${owner.toLowerCase()}`;
        if (!terms.has(key) && !ownNames.has(owner.toLowerCase())) terms.set(key, nameTerm("owner", owner));
      }
    }
  }
  return [...terms.values()];
}

/** The first term `text` names, or null. */
export function matchOf(terms: GuardTerm[], text: string): GuardTerm | null {
  for (const t of terms) if (t.test.test(text)) return t;
  return null;
}

/** A document as the docs export would publish it: its id where it has one yet, its title, folder and body. */
export interface PublishedDocText {
  id?: string;
  title: string;
  folder: string;
  content: string;
}

/**
 * Where a write to a document the docs export publishes would add another
 * client's name (AFK-1728) or an identifier from one of the product's
 * private repos (AFK-6326): `its title`, `its folder` or `line n`, with the
 * kind, never the term. Judged as the lander judges the export's change to
 * the document's file: by the guard of each of the product's public repos,
 * over each line git's diff adds (`addedLines`), each link to another
 * document read as its words (`linksAsWords`, AFK-6658). A line `before`
 * carried that the diff keeps isn't the write's, so an edit that removes one
 * name of two isn't refused for the other; a changed or moved line is. A changed title
 * or folder is judged, and where it moves the file the export adds it whole.
 */
export async function addedToPublishedDoc(product: Product, doc: PublishedDocText, before: PublishedDocText | null): Promise<GuardFinding[]> {
  const moved = before === null || before.folder !== doc.folder || fileName(before.title) !== fileName(doc.title);
  // The title is written into the file's header and the export's index, so any change to it adds lines.
  const fields = (["title", "folder"] as const).filter((f) => before === null || before[f] !== doc[f]);
  const lines = addedLines(moved ? null : linksAsWords(before.content), linksAsWords(doc.content));
  const found = new Map<string, GuardFinding>();
  for (const repo of product.repos.filter((r) => r.public)) {
    const guard: Guard = { terms: await guardTerms(product, repo), identifiers: await docWriteIdentifiers(product, repo, doc) };
    if (isEmpty(guard)) continue;
    const judge = (place: string, path: string, text: string, line: number | null) => {
      if (found.has(place)) return;
      const f = findingIn(guard, path, text, line);
      if (f) found.set(place, f);
    };
    for (const field of fields) judge(field, `its ${field}`, doc[field], null);
    for (const { line, text } of lines) judge(`line ${line}`, "line", text, line);
  }
  return [...found.values()];
}

/**
 * A body with each `[words](doc:<id>)` link read as its words. The export
 * writes such a link as a relative path to the target's file, or the words
 * alone where the target isn't exported (`exportDocs`), so a linked
 * document's id never reaches a public repo (AFK-6658). The path is made of
 * the target's folder and title, which are judged when that document is
 * written. The pattern is the export's own (`DOC_LINK`), and a line's
 * newlines are kept. A replay's copy of afk's Verification standard is read
 * the same way (`copyStandardForReplay`, AFK-12859).
 */
export function linksAsWords(body: string): string {
  return body.replace(DOC_LINK, (_, words: string) => words);
}

/** Past this many cells, two bodies' middles aren't aligned line by line: the whole of `after`'s middle is judged. */
const MAX_ALIGN = 4_000_000;

/**
 * The lines of `after` git's diff from `before` adds, numbered from 1: every
 * line where there was no `before`. Both are read as the export writes a
 * body, its trailing blank lines cut. Lines both share at either end are
 * kept; between them, a longest common subsequence, as git's shortest edit
 * script keeps, so a line moved past others counts as added. Held here
 * rather than borrowed, since it decides what the guard judges.
 */
export function addedLines(before: string | null, after: string): { line: number; text: string }[] {
  const b = after.trimEnd().split("\n");
  const added = (from: number, to: number) => b.slice(from, to).map((text, i) => ({ line: from + i + 1, text }));
  if (before === null) return added(0, b.length);
  const a = before.trimEnd().split("\n");
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
  const x = a.slice(head, a.length - tail);
  const y = b.slice(head, b.length - tail);
  if (y.length === 0) return [];
  if (x.length === 0 || x.length * y.length > MAX_ALIGN) return added(head, head + y.length);
  const n = x.length;
  const m = y.length;
  const lcs: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) lcs[i][j] = x[i] === y[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
  const out: { line: number; text: string }[] = [];
  let i = 0;
  let j = 0;
  while (j < m) {
    if (i < n && x[i] === y[j]) {
      i++;
      j++;
    } else if (i < n && lcs[i + 1][j] >= lcs[i][j + 1]) i++;
    else {
      out.push({ line: head + j + 1, text: y[j] });
      j++;
    }
  }
  return out;
}

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await exec("git", args, { cwd, maxBuffer: CHILD_OUTPUT_BYTES }).catch(rethrowNamed);
  return stdout;
}

/**
 * What a change adds that names another client: each added line, and each
 * path it adds. A binary file's lines aren't read.
 */
export function scanChange(change: LandingChange, guard: Guard): GuardFinding[] {
  if (isEmpty(guard)) return [];
  const findings: GuardFinding[] = [];
  for (const c of change.files.filter((f) => f.status === "A")) {
    const f = findingIn(guard, c.path, c.path, null);
    if (f) findings.push(f);
  }
  for (const c of change.files) {
    for (const a of c.patch.added) {
      const f = findingIn(guard, c.path, a.text, a.line);
      if (f) findings.push(f);
    }
  }
  return findings;
}

/**
 * What the messages of the commits in `base..head` carry (AFK-1465): each
 * commit lands on main with its message, and on a public repo the message is
 * published as the tree is. Read from the branch as pushed, before the lander
 * writes its trailers, so the owner and session it names are never judged. A
 * merge is left out, since the rebase drops it. A finding names the commit by
 * its first twelve hex digits and the message's line, 1 being its subject.
 */
export async function scanMessages(gitDir: string, base: string | null, head: string, guard: Guard, opts: { landed?: boolean } = {}): Promise<GuardFinding[]> {
  if (isEmpty(guard)) return [];
  const findings: GuardFinding[] = [];
  const log = await git(gitDir, ["log", "--reverse", "--no-merges", "--format=%H%x00%B%x1e", base ? `${base}..${head}` : head]);
  for (const entry of log.split("\x1e")) {
    const [sha, message] = entry.replace(/^\n+/, "").split("\0");
    if (!sha || message === undefined) continue;
    const lines = message.split("\n");
    const skip = opts.landed ? landerTrailerLines(lines) : new Set<number>();
    lines.forEach((text, i) => {
      if (skip.has(i)) return;
      const f = findingIn(guard, `${MESSAGE_PREFIX}${sha.slice(0, 12)}`, text, i + 1);
      if (f) findings.push(f);
    });
  }
  return findings;
}

/** The trailers the lander writes on each commit it lands (`rebaseOnto`): never judged, since the landing guard read the message before them. */
export const LANDER_TRAILERS = ["Afk-Todo", "Afk-Session", "On-behalf-of", "Signed-off-by"];

/**
 * Which of a landed message's lines are the lander's own trailers
 * (AFK-1652): only in its trailer block, the last paragraph where every
 * line is a `Key: value`, and only under {@link LANDER_TRAILERS}' keys. A
 * line in the body that happens to start "Afk-Todo:" is still judged, and so
 * is any other trailer.
 */
export function landerTrailerLines(lines: string[]): Set<number> {
  let end = lines.length;
  while (end > 0 && !lines[end - 1].trim()) end--;
  let start = end;
  while (start > 0 && lines[start - 1].trim()) start--;
  // A message of one paragraph is all subject and body: it has no trailer block.
  if (start === 0 || start === end) return new Set();
  const block = lines.slice(start, end);
  if (!block.every((l) => /^[A-Za-z0-9][A-Za-z0-9-]*: /.test(l))) return new Set();
  const keys = new Set(LANDER_TRAILERS.map((k) => k.toLowerCase()));
  const out = new Set<number>();
  block.forEach((l, i) => {
    if (keys.has(l.slice(0, l.indexOf(":")).toLowerCase())) out.add(start + i);
  });
  return out;
}

/** How a finding in a commit's message names its commit, in place of a path. */
export const MESSAGE_PREFIX = "the message of commit ";

/** One line a diff adds: the file it is in, and its line number there. */
export interface Addition {
  file: string;
  line: number;
  text: string;
}

/**
 * The lines a patch adds (AFK-2410), from `git diff` or `git show
 * --format=` run with `--src-prefix=a/ --dst-prefix=b/`, read by the
 * patch's structure (`sectionsOf`), never by a line's prefix alone. A
 * deleted file, and a binary one, add no lines here.
 */
export function additionsOf(patch: string): Addition[] {
  return sectionsOf(patch).flatMap((s) => (s.newPath === null ? [] : s.added.map((a) => ({ file: s.newPath!, line: a.line, text: a.text }))));
}

/**
 * Every line and path of the tree at `sha` that names another client: the
 * whole-tree run `scan_public` makes, or the paths `patterns` names of it
 * (AFK-1559, as `pathMatcher` reads them).
 */
export async function scanTree(gitDir: string, sha: string, guard: Guard, patterns?: string[]): Promise<GuardFinding[]> {
  if (isEmpty(guard)) return [];
  const wanted = pathMatcher(patterns);
  const findings: GuardFinding[] = [];
  const paths = (await git(gitDir, ["ls-tree", "-r", "-z", "--name-only", sha])).split("\0").filter(Boolean).filter(wanted);
  for (const p of paths) {
    const f = findingIn(guard, p, p, null);
    if (f) findings.push(f);
  }
  // git grep narrows to lines holding a needle; each is then tested exactly, as it comes (AFK-13033).
  const needles = [...new Set([...guard.terms.map((t) => t.needle), ...needlesOf(guard.identifiers)])].flatMap((n) => ["-e", n]);
  const prefix = `${sha}:`;
  await grepLines(gitDir, ["grep", "-z", "-n", "-I", "-i", "-F", ...needles, sha], (l) => {
    const [where, n, ...rest] = l.split("\0");
    const p = where.startsWith(prefix) ? where.slice(prefix.length) : where;
    if (!wanted(p)) return;
    const f = findingIn(guard, p, rest.join("\0"), Number(n));
    if (f) findings.push(f);
  });
  return findings;
}

/** How many of git grep's lines `grepLines` reads before it lets the thread go, as the code-health log's reader does. */
const GREP_LINES = 2_000;
/** How much of git grep's complaint an error keeps: enough to fill the line a failed delivery or landing shows, as the code-health log's `LOG_STDERR_CHARS` keeps, never a runaway stderr held on the hub. */
const GREP_STDERR_CHARS = 2_000;

/**
 * Each line `git args` prints in `cwd`, handed to `take` as it comes
 * (AFK-13033): over a release's images, the lines git grep's needles meet
 * pass what one child's whole output may take, though few are findings, so
 * the output is read a line at a time and never held whole. Only one line
 * longer than {@link CHILD_OUTPUT_BYTES} refuses, in an overrun's words
 * (`namedOverrun`). Exit 1 is git grep finding nothing; any other end
 * throws with git's stderr.
 */
async function grepLines(cwd: string, args: string[], take: (line: string) => void): Promise<void> {
  // At SCHED_IDLE: over a release's images the grep runs for most of an hour, and the thread waits on none of it.
  const idle = idleCommand("git", args);
  const child = spawn(idle.command, idle.args, { cwd, stdio: ["ignore", "pipe", "pipe"] });
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (d: string) => {
    if (stderr.length < GREP_STDERR_CHARS) stderr += d;
  });
  const ended = new Promise<ChildEnd>((resolve) => {
    child.on("error", (error) => resolve({ code: null, signal: null, error }));
    child.on("close", (code, signal) => resolve({ code, signal }));
  });
  let rest: string | null;
  try {
    child.stdout.setEncoding("utf8");
    rest = await linesOf(child.stdout as AsyncIterable<string>, take);
  } finally {
    // Stops git where the read left early, by an overrun or a throw in `take`; a git already ended ignores it.
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  }
  const end = await ended;
  if (rest === null) {
    const err = Object.assign(new Error("stdout maxBuffer length exceeded"), { code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER", cmd: `git ${args[0]}` });
    throw namedOverrun(err, CHILD_OUTPUT_BYTES);
  }
  if (grepEnded(end, `git ${args[0]}`, stderr) && rest) take(rest);
}

type ChildEnd = { code: number | null; signal: NodeJS.Signals | null; error?: Error };

/**
 * Each whole line of `chunks` handed to `take`, the thread let go every
 * {@link GREP_LINES} lines; what follows the last newline, or null where a
 * line still unfinished passes {@link CHILD_OUTPUT_BYTES}, where it stops.
 */
async function linesOf(chunks: AsyncIterable<string>, take: (line: string) => void): Promise<string | null> {
  const pending = { pieces: [] as string[], chars: 0 };
  let lines = 0;
  const slice = { since: performance.now() };
  for await (const chunk of chunks) {
    for (const line of wholeLines(pending, chunk)) {
      if (line) take(line);
      // A minified file's line can be megabytes, so a slice of time lets the thread go as well as a count of lines.
      if (++lines % GREP_LINES === 0 || sliceDone(slice)) await letGo(slice);
    }
    if (pending.chars > CHILD_OUTPUT_BYTES) return null;
  }
  return pending.pieces.join("");
}

/**
 * The lines `chunk` ends, the first joined onto the unfinished line's
 * pieces in `pending`, which then holds what follows the chunk's last
 * newline. Pieces are joined only once their newline comes, so a long line
 * costs its length once.
 */
function wholeLines(pending: { pieces: string[]; chars: number }, chunk: string): string[] {
  const lines = chunk.split("\n");
  const last = lines.pop() ?? "";
  if (lines.length > 0) {
    lines[0] = pending.pieces.join("") + lines[0];
    pending.pieces = [];
    pending.chars = 0;
  }
  pending.pieces.push(last);
  pending.chars += last.length;
  return lines;
}

/** Whether git grep's end answers lines: exit 0 does and exit 1, finding nothing, doesn't; any other end throws with git's stderr. */
function grepEnded(end: ChildEnd, what: string, stderr: string): boolean {
  if (end.error) throw end.error;
  if (end.code === 0) return true;
  if (end.code === 1) return false;
  throw Object.assign(new Error(`${what} ${end.signal ? `was ended by ${end.signal}` : `exited ${end.code}`}: ${stderr.trim()}`), { code: end.code, stderr });
}

/**
 * What `text`, read as the file `path`, names of another client or carries
 * of the product's private identifiers, line by line (AFK-9597): a todo's
 * title or body read before a copy of it leaves the board.
 */
export function scanText(guard: Guard, path: string, text: string): GuardFinding[] {
  if (isEmpty(guard)) return [];
  return text.split("\n").flatMap((line, i) => {
    const f = findingIn(guard, path, line, i + 1);
    return f ? [f] : [];
  });
}

const isEmpty = (guard: Guard) => guard.terms.length === 0 && (!guard.identifiers || guard.identifiers.size === 0);

/** What `text`, at `line` of `path` (null for the path itself), carries: a name first, then an identifier. */
function findingIn(guard: Guard, path: string, text: string, line: number | null): GuardFinding | null {
  const t = matchOf(guard.terms, text);
  if (t) return { path, line, kind: GUARD_KINDS[t.kind] };
  // The list of what is published on purpose is judged by main's copy, never
  // its own lines: otherwise it could never widen (AFK-1197).
  if (!guard.identifiers || path === PUBLISHED_FILE) return null;
  const kind = identifierIn(guard.identifiers, text);
  return kind ? { path, line, kind, identifier: true } : null;
}

/* ---------- the product's private identifiers (AFK-1197) ---------- */

/**
 * The file in a public repo listing what it publishes on purpose (AFK-1197):
 * one value per line, `#` comments. Read from main, never from a landing, so
 * a landing can't allow its own addition: a widening lands first, on its
 * own, as a `.gitleaks.toml` change does. An entry matches a value whole;
 * `*.example.com` allows every host under a third party's domain. Only
 * third parties' public names and ids, and a domain published by decision,
 * belong on it: never the installation's own hosts, addresses or ids.
 */
export const PUBLISHED_FILE = ".afk/published";

export type IdentifierKind = "guid" | "ip" | "host" | "resource" | "email" | "certificate";

/** What a finding says matched: the kind and the repo it came from, never the value. */
export const IDENTIFIER_KINDS: Record<IdentifierKind, string> = {
  guid: "a GUID",
  ip: "an IP address",
  host: "a hostname",
  resource: "a cloud resource id",
  email: "an email address",
  certificate: "a certificate or key body",
};

/**
 * The identifiers a public repo's product keeps in its private repos, held
 * only in memory: each value (lower-case) with the finding it makes, and the
 * windows of each certificate or key body.
 */
export interface PrivateIdentifiers {
  values: Map<string, string>;
  /** Every CERT_WINDOW-long run of a body, at each CERT_STEP, case kept. */
  bodies: Map<string, string>;
  size: number;
  /** Each text file past MAX_PRIVATE_FILE, which wasn't read, by its path and size alone (AFK-8985). */
  unread: UnreadFile[];
}

/** A private text file the guard didn't read, named by its repo, path and size, never by anything it holds. */
export interface UnreadFile {
  repo: string;
  path: string;
  bytes: number;
}

/** A body is matched on any CERT_WINDOW + CERT_STEP - 1 characters of it copied whole. */
const CERT_WINDOW = 48;
const CERT_STEP = 16;
/**
 * Larger than this, a private file isn't read: it's no config, and what a
 * lockfile or a data file holds (a registry's host, a fixture's addresses)
 * would refuse a public repo's own copy of the same. Each text file past it
 * is named in `unread` instead, and in the hub's log once (AFK-8985).
 */
const MAX_PRIVATE_FILE = 1024 * 1024;
/** Where a repo carries the lander's export of the store, as git names paths. */
const DOCS_STORE_PREFIX = `${EXPORT_DIR.split("\\").join("/")}/`;

const LABEL = "[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?";
const HOST = `${LABEL}(?:\\.${LABEL})+`;
const GUID_RE = /(?<![0-9A-Za-z-])[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}(?![0-9A-Za-z-])/g;
const HEX_RE = /(?<![0-9A-Za-z])[0-9a-fA-F]{32}(?![0-9A-Za-z])/g;
const IP_RE = /(?<![0-9A-Za-z.])(?:[0-9]{1,3}\.){3}[0-9]{1,3}(?![0-9A-Za-z]|\.[0-9])/g;
/** A host as a line carries it: the whole dotted run, so `afk.example.com` never matches `zot.afk.example.com`. */
const HOST_RE = new RegExp(`(?<![A-Za-z0-9.-])${HOST}(?![A-Za-z0-9-]|\\.[A-Za-z0-9])`, "g");
const EMAIL_RE = new RegExp(`(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]+@${HOST}(?![A-Za-z0-9-]|\\.[A-Za-z0-9])`, "g");
const NUMBER_RE = /(?<![0-9A-Za-z.])[0-9]{6,}(?![0-9A-Za-z]|\.[0-9])/g;
const ARN_RE = /arn:aws[a-z-]*:[^\s"'<>`,]+/g;
const BASE64_RE = new RegExp(`[A-Za-z0-9+/]{${CERT_WINDOW},}`, "g");
/**
 * A URL's host. A match starts only where a run of letters starts: the leftmost
 * match starts there anyway, and trying one at each letter of a base64 run cost
 * 10 of a 13.5 ms file in AFK-13692's case (AFK-14786).
 */
const URL_HOST_RE = new RegExp(`(?<![A-Za-z])[A-Za-z][A-Za-z0-9+.-]*://(?:[^/@\\s]*@)?(${HOST})`, "g");
/** A whole value in an env, tfvars or values file: `KEY=host`, `key = "host"`, `key: host`, `- host`. */
const VALUE_HOST_RE = new RegExp(`^\\s*(?:[A-Za-z_][\\w.-]*\\s*[=:]|-)\\s*["']?(${HOST})["']?\\s*(?:#.*)?$`, "gm");
const PEM_RE = /-----BEGIN [A-Z0-9 ]+-----([\s\S]*?)-----END [A-Z0-9 ]+-----/g;
/** base64 of `-----BEGIN`: a PEM wrapped once more, as a kubeconfig's CA is. */
const WRAPPED_PEM_RE = /LS0tLS1CRUdJTi[A-Za-z0-9+/=]+/g;

/** Where a whole value is read as a hostname: the installation's config files. */
const VALUE_FILE = /(?:^|\/)(?:[^/]*\.env|[^/]*\.tfvars|values[^/]*\.ya?ml)$/;

/**
 * Top-level domains a hostname may end in. The common generic ones and every
 * two-letter country code but those that are also file extensions, so
 * `values.yaml` or `run.sh` is no hostname; `.test` and `.example` too, for
 * fixtures.
 */
const GENERIC_TLDS = new Set(
  "com net org edu gov mil int io dev app ai co cloud info biz me tech xyz site online page run test example invalid internal store shop blog email systems network services solutions digital agency group global team works zone today live news media".split(" "),
);
const EXTENSIONS = new Set("sh js ts go py md rb pl cs hs ml rs mk so ps pm".split(" "));
const realTld = (host: string) => {
  const tld = host.slice(host.lastIndexOf(".") + 1).toLowerCase();
  return GENERIC_TLDS.has(tld) || (/^[a-z]{2}$/.test(tld) && !EXTENSIONS.has(tld));
};

/** An address that maps nothing: unspecified, loopback, broadcast, the cloud metadata address, or a network's base. */
function ordinaryIp(ip: string): boolean {
  const p = ip.split(".").map(Number);
  if (p.some((n) => n > 255)) return true;
  return p[0] === 0 || p[0] === 127 || p[0] === 255 || ip === "169.254.169.254" || p[3] === 0;
}

/** The values one private file holds, by kind. */
export function identifiersOfFile(path: string, text: string): { kind: IdentifierKind; value: string }[] {
  const out: { kind: IdentifierKind; value: string }[] = [];
  const add = (kind: IdentifierKind, value: string) => out.push({ kind, value });
  for (const m of text.matchAll(GUID_RE)) add("guid", m[0]);
  for (const m of text.matchAll(HEX_RE)) add("resource", m[0]);
  for (const m of text.matchAll(IP_RE)) if (!ordinaryIp(m[0])) add("ip", m[0]);
  for (const m of text.matchAll(/projects\/([0-9]{6,})/g)) add("resource", m[1]);
  for (const m of text.matchAll(ARN_RE)) {
    add("resource", m[0]);
    const account = /^arn:[^:]*:[^:]*:[^:]*:([0-9]{12}):/.exec(m[0]);
    if (account) add("resource", account[1]);
  }
  for (const m of text.matchAll(EMAIL_RE)) {
    // `git@github.com:owner/repo` is an ssh remote, not an address.
    if (text[m.index + m[0].length] === ":") continue;
    if (realTld(m[0])) add("email", m[0]);
  }
  const host = (h: string) => {
    if (realTld(h) && !/^[0-9.]+$/.test(h)) add("host", h);
  };
  for (const m of text.matchAll(URL_HOST_RE)) host(m[1]);
  if (VALUE_FILE.test(path)) for (const m of text.matchAll(VALUE_HOST_RE)) host(m[1]);
  for (const m of text.matchAll(PEM_RE)) add("certificate", m[1].replace(/\s+/g, ""));
  for (const m of text.matchAll(WRAPPED_PEM_RE)) {
    add("certificate", m[0]);
    const inner = Buffer.from(m[0], "base64").toString("utf8");
    for (const p of inner.matchAll(PEM_RE)) add("certificate", p[1].replace(/\s+/g, ""));
  }
  return out;
}

/** Main's list of what a public repo publishes on purpose: exact values, and `*.domain` wildcards. */
export function parsePublished(text: string | null): { exact: Set<string>; under: string[] } {
  const exact = new Set<string>();
  const under: string[] = [];
  for (const raw of (text ?? "").split("\n")) {
    const v = raw.replace(/#.*/, "").trim().toLowerCase();
    if (!v) continue;
    if (v.startsWith("*.")) under.push(v.slice(1));
    else exact.add(v);
  }
  return { exact, under };
}

function published(allow: { exact: Set<string>; under: string[] }, kind: IdentifierKind, value: string): boolean {
  if (allow.exact.has(value)) return true;
  return kind === "host" && allow.under.some((d) => value.endsWith(d));
}

/** One private repo's main, as the guard reads it: its name, and a git dir holding it. */
export interface PrivateSource {
  repo: string;
  gitDir: string;
  /** The commit to read; the git dir's HEAD where absent. */
  rev?: string;
}

/**
 * Every identifier the product's private repos hold on main, but what the
 * public repo's main lists as published (`PUBLISHED_FILE`), read now. Each
 * text file up to 1 MB is read. A private repo's file under `docs/store/`
 * whose header names a document the public repo's own export carries is a
 * copy of that document (AFK-4676, the Security standard's amendment in
 * AFK-4901): `exported` gives that document's content in the store now, and
 * the copy is read without the document's id and what that content holds,
 * since the public export is guarded on its own content and a new document's
 * id would otherwise refuse it. Where the copy holds more than that, it is
 * also read without what every document `exportedIds` names holds in the
 * store now, since text moved into another exported document is published
 * there while the copy is a step behind (AFK-9405). Whatever else the copy
 * holds still counts, so a copy forged or edited on the private side hides
 * nothing, and a header naming no exported document discounts nothing.
 */
export async function privateIdentifiers(
  sources: PrivateSource[],
  publishedText: string | null,
  exported: (id: string) => Promise<string | null> = async () => null,
  exportedIds: () => Promise<string[]> = async () => [],
): Promise<PrivateIdentifiers> {
  const held: HeldSource[] = [];
  for (const src of sources) {
    const sha = (await git(src.gitDir, ["rev-parse", "--verify", "--quiet", src.rev ?? "HEAD"])).trim();
    const at = await heldOf(src.gitDir, sha);
    held.push({ repo: src.repo, files: at.files, unread: at.unread });
  }
  const carried = async (id: string, path: string) => {
    const content = await exported(id);
    return content === null ? null : carriedKeys(id, path, content);
  };
  return identifiersHeld(held, publishedText, carried, everyCarried(exportedIds, carried));
}

/** One private file that holds identifiers: its path, the document it is a copy of where its header names one, and what it holds. */
interface HeldFile {
  path: string;
  copyOf: string | null;
  found: { kind: IdentifierKind; value: string }[];
}

/** What one private repo's main holds, by file, and each text file too large to read. */
interface HeldSource {
  repo: string;
  files: HeldFile[];
  unread: { path: string; bytes: number }[];
}

/**
 * Each file of `rev` in `gitDir` that holds an identifier, as `privateIdentifiers` reads them, and each it didn't read.
 * The files are read in slices (`inSlices`): reading afk-deploy's main whole held the hub leader's thread 501 ms at
 * once on 11 Dec 2026 (AFK-13692).
 */
async function heldIn(gitDir: string, rev: string): Promise<Omit<HeldSource, "repo">> {
  const out: HeldFile[] = [];
  const { files, unread } = await textFilesAt(gitDir, rev);
  await inSlices(files, ({ path, text }) => {
    const found = identifiersOfFile(path, text);
    if (found.length > 0) out.push({ path, copyOf: path.startsWith(DOCS_STORE_PREFIX) ? exportedIdOf(text) : null, found });
  });
  return { files: out, unread };
}

/**
 * How long a loop here holds the thread at most before it lets it go: the
 * 50 ms a long task starts at in the W3C's Long Tasks API, which a page's
 * thread is held to for the same reason, that whatever waits behind it waits
 * no longer.
 */
const SLICE_MS = 50;

/**
 * `each` over `items`, the thread let go after an item wherever what the
 * slice has held, with one more item costing what the last did, would pass
 * SLICE_MS, and once more after the last item, so what the caller does next
 * starts a slice of its own. Checked only once the slice had passed it, a
 * slice ran to SLICE_MS and a whole item: about 90 ms of a file each 40 ms at
 * one shared CPU (AFK-14786). An item costing more than SLICE_MS alone still
 * holds the thread that long. `now` is the clock, a test's where it gives one.
 */
export async function inSlices<T>(items: Iterable<T>, each: (item: T) => void | Promise<void>, now: () => number = () => performance.now()): Promise<void> {
  const turn = () => new Promise((resolve) => setImmediate(resolve));
  let since = now();
  let held = false;
  for (const item of items) {
    const start = now();
    await each(item);
    const end = now();
    held = true;
    if (end - since + (end - start) > SLICE_MS) {
      await turn();
      since = now();
      held = false;
    }
  }
  if (held) await turn();
}

/** Whether `slice` has held the thread SLICE_MS. */
const sliceDone = (slice: { since: number }) => performance.now() - slice.since >= SLICE_MS;

/** Let the thread go until the next turn; then a new slice begins. */
async function letGo(slice: { since: number }): Promise<void> {
  await new Promise((resolve) => setImmediate(resolve));
  slice.since = performance.now();
}

/** How many times a private repo's main has been read for its identifiers since the process began: once a sha (AFK-13692). */
export const heldReads = { files: 0 };

/**
 * What `gitDir`'s commit `sha` holds, read once a sha whoever asks: a
 * landing's guard, a Verify's, a scan or a document write's. The first
 * read of a sha reads every text file in it (`heldIn`), and each read
 * before main moves again is that one.
 */
async function heldOf(gitDir: string, sha: string): Promise<{ sha: string; files: HeldFile[]; unread: HeldSource["unread"]; read: boolean }> {
  const kept = heldAt.get(gitDir);
  if (kept?.sha === sha) return { ...kept, read: false };
  heldReads.files++;
  const at = { sha, ...(await heldIn(gitDir, sha)) };
  heldAt.set(gitDir, at);
  return { ...at, read: true };
}

/** The unread files already in the hub's log, by repo, path and size: each is said once (AFK-8985). */
const unreadSaid = new Set<string>();

/** How an identifier is matched against what an exported document carries: its kind and value, a certificate's case kept. */
const identifierKey = (kind: IdentifierKind, value: string) => `${kind}:${kind === "certificate" ? value : value.toLowerCase()}`;

/** What a private copy at `path` of exported document `id` is read without, given the document's content in the store: its id and every identifier it holds. */
function carriedKeys(id: string, path: string, content: string): Set<string> {
  return new Set([identifierKey("guid", id), ...identifiersOfFile(path, content).map((i) => identifierKey(i.kind, i.value))]);
}

/**
 * What every exported document `ids` names is read without, as `carried`
 * gives each, all in one set: read only where a copy holds more than its own
 * document (AFK-9405).
 */
function everyCarried(ids: () => Promise<string[]>, carried: (id: string, path: string) => Promise<Set<string> | null>): () => Promise<Set<string>> {
  return async () => {
    const out = new Set<string>();
    for (const id of await ids()) for (const key of (await carried(id, `${DOCS_STORE_PREFIX}${id}.md`)) ?? []) out.add(key);
    return out;
  };
}

/**
 * What a private file at `path` is read without, as a test of each
 * identifier's key: nothing, unless `copyOf` names a document the public
 * export carries (`carried`), and then that document's discount, or where it
 * misses, `every` exported document's, read once a `discounts` (AFK-9405).
 */
function discounts(carried: (id: string, path: string) => Promise<Set<string> | null>, every: () => Promise<Set<string>>) {
  let everyKeys: Set<string> | null = null;
  return async (copyOf: string | null, path: string): Promise<(key: string) => Promise<boolean>> => {
    const own = copyOf ? await carried(copyOf, path) : null;
    if (!own) return async () => false;
    return async (key) => own.has(key) || (everyKeys ??= await every()).has(key);
  };
}

/** Add one value a private file holds to what guards, as its finding: a certificate's windows, or the value but what `ids.allow` publishes. */
function hold(ids: Pick<PrivateIdentifiers, "values" | "bodies"> & { allow: ReturnType<typeof parsePublished> }, kind: IdentifierKind, value: string, finding: string): void {
  if (kind === "certificate") {
    for (let i = 0; i + CERT_WINDOW <= value.length; i += CERT_STEP) {
      const w = value.slice(i, i + CERT_WINDOW);
      if (!ids.bodies.has(w)) ids.bodies.set(w, finding);
    }
    return;
  }
  const v = value.toLowerCase();
  if (!ids.values.has(v) && !published(ids.allow, kind, v)) ids.values.set(v, finding);
}

/**
 * The identifiers `held` adds up to, but what `publishedText` lists, with
 * AFK-4676's discount for a copy of an exported document: `carried` gives
 * what a copy at a path of the document with that id is read without, or
 * null where the public export carries no such document. What such a copy
 * holds beyond that is read without `every`, what every exported document
 * holds now: a copy a step behind the store still holds text since moved
 * into another exported document, which that document's export publishes
 * (AFK-9405).
 */
async function identifiersHeld(
  held: HeldSource[],
  publishedText: string | null,
  carried: (id: string, path: string) => Promise<Set<string> | null>,
  every: () => Promise<Set<string>>,
): Promise<PrivateIdentifiers> {
  const ids = { values: new Map<string, string>(), bodies: new Map<string, string>(), allow: parsePublished(publishedText) };
  const discountOf = discounts(carried, every);
  // A file at a time, in slices: afk-deploy's main holds thousands of values (AFK-14786).
  await inSlices(held.flatMap((src) => src.files.map((file) => ({ repo: src.repo, ...file }))), async ({ repo, path, copyOf, found }) => {
    const discounted = await discountOf(copyOf, path);
    for (const { kind, value } of found) {
      if (!(await discounted(identifierKey(kind, value)))) hold(ids, kind, value, `${IDENTIFIER_KINDS[kind]} from ${repo}`);
    }
  });
  const unread = held.flatMap((src) => src.unread.map((u) => ({ repo: src.repo, ...u })));
  for (const u of unread) {
    const key = `${u.repo}\0${u.path}\0${u.bytes}`;
    if (unreadSaid.has(key)) continue;
    unreadSaid.add(key);
    log.warn("public-guard", `${u.repo}'s ${u.path} (${u.bytes} bytes) is past ${MAX_PRIVATE_FILE} bytes, so the public guard didn't read it for identifiers`);
  }
  return { values: ids.values, bodies: ids.bodies, size: ids.values.size + ids.bodies.size, unread };
}

/**
 * What each private repo's main held when a guard last read it, by its bare
 * repo (`heldOf`), and each public repo's `PUBLISHED_FILE` on main by the
 * blob a document write read it from (AFK-6326). Either is read again only
 * once main has moved.
 */
const heldAt = new Map<string, { sha: string; files: HeldFile[]; unread: HeldSource["unread"] }>();
const publishedAt = new Map<string, { oid: string; text: string }>();
/**
 * What a private copy of each exported document is read without
 * (`carriedKeys`), by the document's id and the copy's path, beside the
 * `updated_at` of the content it was read from (AFK-12557), as the Ops
 * policy's parses are kept (AFK-2129). Every write to a document's content
 * moves its `updated_at`, so a write's guard reads and scans again only the
 * documents written since: reading every one the export carries, a
 * statement each, and scanning them all took about a second of the hub
 * leader's thread on each write to afk's tree.
 */
const carriedAt = new Map<string, { updatedAt: string; keys: Set<string> }>();

/**
 * How often a document write's guard has read a private repo's files, or a
 * public repo's `PUBLISHED_FILE`, from git (AFK-6326), and how many exported
 * documents it has read from the store to discount their private copies
 * (AFK-12557).
 */
export const docWriteReads = { files: 0, published: 0, exported: 0 };

/**
 * The identifiers guarding `repo`'s export of `doc`, as `publicGuard` reads
 * them at landing (AFK-6326): those on the main of each of the product's
 * repos that isn't public, but what `PUBLISHED_FILE` on `repo`'s main lists.
 * A private copy of a document the export carries is read without what the
 * store holds of it, and of `doc` itself, without what this write leaves it
 * holding, and where it holds more, without what every exported document
 * holds (AFK-9405), as the landing of its export will read it.
 */
async function docWriteIdentifiers(product: Product, repo: ProductRepo, doc: PublishedDocText): Promise<PrivateIdentifiers | null> {
  const held: HeldSource[] = [];
  for (const r of product.repos) {
    if (r.name === repo.name || r.public) continue;
    const bare = bareRepoPath(product.slug, r.name);
    await prepareBare(bare, r.localPath);
    const sha = (await git(bare, ["rev-parse", "--verify", "--quiet", "HEAD"]).catch(() => "")).trim();
    // A repo with nothing on main yet holds nothing to guard.
    if (!sha) continue;
    const at = await heldOf(bare, sha);
    if (at.read) docWriteReads.files++;
    held.push({ repo: r.name, files: at.files, unread: at.unread });
  }
  if (held.every((h) => h.files.length === 0)) return null;
  const bare = bareRepoPath(product.slug, repo.name);
  await prepareBare(bare, repo.localPath);
  const oid = (await git(bare, ["rev-parse", "--verify", "--quiet", `HEAD:${PUBLISHED_FILE}`]).catch(() => "")).trim();
  let list = oid ? publishedAt.get(bare) : undefined;
  if (oid && list?.oid !== oid) {
    docWriteReads.published++;
    list = { oid, text: await git(bare, ["cat-file", "blob", oid]) };
    publishedAt.set(bare, list);
  }
  let listed: Map<string, string> | null = null;
  const listing = async () => (listed ??= new Map(exportedSelection(await listDocsFor({ productId: product.id })).map((d) => [d.id, d.updatedAt])));
  const carried = async (id: string, path: string) => {
    if (id === doc.id) return carriedKeys(id, path, doc.content);
    const at = (await listing()).get(id);
    if (at === undefined) return null;
    const key = `${id}\0${path}`;
    const kept = carriedAt.get(key);
    if (kept?.updatedAt === at) return kept.keys;
    docWriteReads.exported++;
    const read = await getDoc(id);
    const keys = carriedKeys(id, path, read?.content ?? "");
    // Kept by the stamp of the content read, which may be newer than the listing's.
    if (read) carriedAt.set(key, { updatedAt: read.updatedAt, keys });
    return keys;
  };
  return identifiersHeld(held, list?.text ?? null, carried, everyCarried(async () => [...(await listing()).keys()], carried));
}

/** What identifier of the product's `text` carries, as its finding, or null. */
export function identifierIn(ids: PrivateIdentifiers, text: string): string | null {
  if (ids.size === 0) return null;
  for (const re of [GUID_RE, HEX_RE, IP_RE, EMAIL_RE, HOST_RE, NUMBER_RE, ARN_RE]) {
    for (const m of text.matchAll(re)) {
      const hit = ids.values.get(m[0].toLowerCase());
      if (hit) return hit;
    }
  }
  if (ids.bodies.size > 0) {
    for (const m of text.matchAll(BASE64_RE)) {
      for (let i = 0; i + CERT_WINDOW <= m[0].length; i++) {
        const hit = ids.bodies.get(m[0].slice(i, i + CERT_WINDOW));
        if (hit) return hit;
      }
    }
  }
  return null;
}

/** What a whole-tree grep narrows to: each value, and each body's windows. */
function needlesOf(ids: PrivateIdentifiers | null): string[] {
  return ids ? [...ids.values.keys(), ...ids.bodies.keys()] : [];
}

/**
 * Each text file of `rev` in `gitDir` up to MAX_PRIVATE_FILE, read in one
 * `cat-file --batch`, and each text file past it, by path and size alone,
 * which git tells from a binary in a child of its own, so this process never
 * holds it.
 */
async function textFilesAt(gitDir: string, rev: string): Promise<{ files: { path: string; text: string }[]; unread: { path: string; bytes: number }[] }> {
  const listing = await git(gitDir, ["ls-tree", "-r", "-z", "-l", rev]);
  const blobs: { path: string; oid: string }[] = [];
  const large = new Map<string, number>();
  for (const entry of listing.split("\0")) {
    const m = /^\d+ blob ([0-9a-f]+)\s+(\d+)\t([\s\S]+)$/.exec(entry);
    if (!m) continue;
    if (Number(m[2]) <= MAX_PRIVATE_FILE) blobs.push({ path: m[3], oid: m[1] });
    else large.set(m[3], Number(m[2]));
  }
  const unread = await textOf(gitDir, rev, large);
  if (blobs.length === 0) return { files: [], unread };
  const out = await new Promise<Buffer>((resolve, reject) => {
    const child = spawn("git", ["cat-file", "--batch"], { cwd: gitDir });
    const chunks: Buffer[] = [];
    child.stdout.on("data", (c: Buffer) => chunks.push(c));
    child.on("error", reject);
    child.on("close", (code) => (code === 0 ? resolve(Buffer.concat(chunks)) : reject(new Error(`git cat-file exited ${code}`))));
    child.stdin.end(blobs.map((b) => b.oid).join("\n") + "\n");
  });
  const files: { path: string; text: string }[] = [];
  let at = 0;
  for (const b of blobs) {
    const nl = out.indexOf(0x0a, at);
    const size = Number(out.subarray(at, nl).toString().split(" ")[2]);
    const body = out.subarray(nl + 1, nl + 1 + size);
    at = nl + 1 + size + 1;
    // A NUL says binary, as git's own test does.
    if (!body.includes(0)) files.push({ path: b.path, text: body.toString("utf8") });
  }
  return { files, unread };
}

/** The text files of `large` at `rev`, by git's numstat against the empty tree, which counts a binary as `-`. */
async function textOf(gitDir: string, rev: string, large: Map<string, number>): Promise<{ path: string; bytes: number }[]> {
  if (large.size === 0) return [];
  const empty = (await git(gitDir, ["hash-object", "-t", "tree", "/dev/null"])).trim();
  const out: { path: string; bytes: number }[] = [];
  // Literal paths, a few hundred at a time, however many and whatever they hold.
  const paths = [...large.keys()];
  for (let i = 0; i < paths.length; i += 200) {
    const numstat = await git(gitDir, ["--literal-pathspecs", "diff", "--numstat", "-z", "--no-renames", empty, rev, "--", ...paths.slice(i, i + 200)]);
    for (const e of numstat.split("\0")) {
      const m = /^(\d+|-)\t(\d+|-)\t([\s\S]+)$/.exec(e.replace(/^\n+/, ""));
      if (m && m[1] !== "-") out.push({ path: m[3], bytes: large.get(m[3]) ?? 0 });
    }
  }
  return out;
}

/** One finding as it reads: `path:line: kind`, or `path (its path): kind`, never the term matched. */
export const describeFinding = (f: GuardFinding) => `${f.path}${f.line === null ? " (its path)" : `:${f.line}`}: ${f.kind}`;

/** Findings as a refusal reads them: `path:line: kind`, at most MAX_FINDINGS. */
export function describeFindings(findings: GuardFinding[]): string[] {
  const lines = findings.slice(0, MAX_FINDINGS).map(describeFinding);
  if (findings.length > MAX_FINDINGS) lines.push(`…and ${findings.length - MAX_FINDINGS} more`);
  return lines;
}

/**
 * What guards a public repo, read now: other clients' names from the store,
 * and the identifiers on the main of each of its product's repos that isn't
 * public (AFK-1197), but what `.afk/published` at `mainSha` in `gitDir` lists.
 * The lander's guard and the ask for a Verify (AFK-3174) both read it here.
 */
export async function publicGuard(product: Product, repo: ProductRepo, gitDir: string, mainSha: string): Promise<Guard> {
  const [terms, identifiers] = await Promise.all([guardTerms(product, repo), guardIdentifiers(product, repo, gitDir, mainSha)]);
  return { terms, identifiers };
}

/** The identifiers guarding public `repo`, as `publicGuard` reads them: the private repos' mains, but what `.afk/published` at `mainSha` lists. */
async function guardIdentifiers(product: Product, repo: ProductRepo, gitDir: string, mainSha: string): Promise<PrivateIdentifiers> {
  const sources: PrivateSource[] = [];
  for (const r of product.repos) {
    if (r.name === repo.name || r.public) continue;
    const bare = bareRepoPath(product.slug, r.name);
    await prepareBare(bare, r.localPath);
    // A repo with nothing on main yet holds nothing to guard.
    if (await git(bare, ["rev-parse", "--verify", "--quiet", "HEAD"]).then(() => true, () => false)) sources.push({ repo: r.name, gitDir: bare });
  }
  const list = await git(gitDir, ["show", `${mainSha}:${PUBLISHED_FILE}`]).catch(() => null);
  const exported = exportedOf(product);
  return privateIdentifiers(sources, list, exported.content, exported.ids);
}

/** The documents the public repo's own export carries: the content in the store now of each, and their ids. */
interface Exported {
  content: (id: string) => Promise<string | null>;
  ids: () => Promise<string[]>;
}

/** What `product`'s public export carries, as `syncDocsStore` selects them for a repo that isn't an installation's, listed once. */
function exportedOf(product: Product): Exported {
  let carried: Promise<Set<string>> | null = null;
  const ids = () => (carried ??= listDocsFor({ productId: product.id }).then((docs) => new Set(exportedSelection(docs).map((d) => d.id))));
  return {
    content: async (id) => ((await ids()).has(id) ? ((await getDoc(id))?.content ?? "") : null),
    ids: async () => [...(await ids())],
  };
}

/** Where a private repo's change adds a value a public repo's main already holds (AFK-14153): the public repo, and each place there, as a finding. */
export interface PublicMeeting {
  repo: string;
  findings: GuardFinding[];
}

/**
 * Where what a landing on private `repo` adds meets a public repo of its
 * product (AFK-14153): the guard harvests the private repos' mains, so a
 * value the landing adds that a public repo's main already holds would turn
 * that line into a finding, refusing the public repo's next publication and
 * every landing there that meets it. The added lines are read as `heldOf`
 * reads a private file: text files up to MAX_PRIVATE_FILE at `change.head`,
 * with AFK-4676's discount for a `docs/store/` copy of an exported document.
 * Of what they hold, only the values neither the public repo's main
 * `.afk/published` lists nor the private repos' mains already hold count, so
 * a value already a finding on public main never holds up a landing that
 * didn't add it. Each public main is grepped for those alone, at its head.
 */
export async function privateChangeMeets(product: Product, repo: ProductRepo, gitDir: string, change: LandingChange): Promise<PublicMeeting[]> {
  const publics = product.repos.filter((r) => r.public && r.name !== repo.name);
  if (repo.public || publics.length === 0) return [];
  const files = await addedHeld(gitDir, change);
  if (files.length === 0) return [];
  const exported = exportedOf(product);
  const out: PublicMeeting[] = [];
  for (const pub of publics) {
    const findings = await meetingsIn(product, pub, { repo: repo.name, files, unread: [] }, exported);
    if (findings.length > 0) out.push({ repo: pub.name, findings });
  }
  return out;
}

/** What `change` adds, by file, as `heldOf` reads a private file: text files up to MAX_PRIVATE_FILE at its head, a `docs/store/` copy named by its header. */
async function addedHeld(gitDir: string, change: LandingChange): Promise<HeldFile[]> {
  const files: HeldFile[] = [];
  // A binary's numstat counts no lines, and a file of no added lines adds no value.
  for (const c of change.files.filter((f) => f.added !== null && f.patch.added.length > 0)) {
    const bytes = Number((await git(gitDir, ["cat-file", "-s", `${change.head}:${c.path}`]).catch(() => "")).trim());
    if (!(bytes > 0 && bytes <= MAX_PRIVATE_FILE)) continue;
    const found = identifiersOfFile(c.path, c.patch.added.map((a) => a.text).join("\n"));
    if (found.length === 0) continue;
    const copyOf = c.path.startsWith(DOCS_STORE_PREFIX) ? exportedIdOf(await git(gitDir, ["show", `${change.head}:${c.path}`])) : null;
    files.push({ path: c.path, copyOf, found });
  }
  return files;
}

/**
 * Where public `pub`'s main holds a value of `added` that its `.afk/published`
 * doesn't list and no private repo's main already holds, each as a finding.
 */
async function meetingsIn(product: Product, pub: ProductRepo, added: HeldSource, exported: Exported): Promise<GuardFinding[]> {
  const bare = bareRepoPath(product.slug, pub.name);
  await prepareBare(bare, pub.localPath);
  const sha = (await git(bare, ["rev-parse", "--verify", "--quiet", "HEAD"]).catch(() => "")).trim();
  if (!sha) return [];
  const list = await git(bare, ["show", `${sha}:${PUBLISHED_FILE}`]).catch(() => null);
  const carried = async (id: string, path: string) => {
    const content = await exported.content(id);
    return content === null ? null : carriedKeys(id, path, content);
  };
  const fresh = await identifiersHeld([added], list, carried, everyCarried(exported.ids, carried));
  const held = await guardIdentifiers(product, pub, bare, sha);
  for (const v of held.values.keys()) fresh.values.delete(v);
  for (const w of held.bodies.keys()) fresh.bodies.delete(w);
  fresh.size = fresh.values.size + fresh.bodies.size;
  return await scanTree(bare, sha, { terms: [], identifiers: fresh });
}

/** Why a landing on private `repo` is refused, or null: each value it adds that a public repo's main already holds (`privateChangeMeets`), by kind and place, never the value. */
export function meetingsWords(repo: ProductRepo, meetings: PublicMeeting[]): string | null {
  if (meetings.length === 0) return null;
  const places = meetings.flatMap((m) => describeFindings(m.findings).map((d) => `${m.repo}'s ${d}`));
  const repos = meetings.map((m) => m.repo).join(" and ");
  return `What this landing adds to ${repo.name} carries a value that ${repos}, a public repo of this product, already holds on main, and the public guard reads ${repo.name} as private, so once it lands every publication of ${repos}, and every landing there that meets the value, is refused: ${places.join("; ")}. Where it is a generic or third party's value published on purpose, land it on ${repos}'s main \`${PUBLISHED_FILE}\` first, in a landing of its own, and then this one; never the installation's own hosts, addresses or ids. Otherwise reword it here.`;
}

/** The fixtures a refusal recommends: none is a name or identifier the guard reads, whatever a private repo holds (AFK-6111). */
export const NEUTRAL_FIXTURES = "acme, globex, fixture; app.localhost, 127.0.0.x, a made-up GUID";

/**
 * What the guard says of the names and identifiers it found in a change, in
 * the lander's words: each reason, and what to do instead. `why` is empty
 * where it found none. Secrets are the lander's to word, as only it runs
 * gitleaks.
 */
export function guardWords(findings: GuardFinding[]): { names: string[]; identifiers: string[]; why: string[]; next: string[] } {
  const names = describeFindings(findings.filter((f) => !f.identifier));
  const identifiers = describeFindings(findings.filter((f) => f.identifier));
  const why: string[] = [];
  if (names.length > 0) why.push(`what it adds names another client at ${names.length === 1 ? names[0] : `${names.length} places`}`);
  if (identifiers.length > 0) why.push(`what it adds carries an identifier from this product's private repos at ${identifiers.length === 1 ? identifiers[0] : `${identifiers.length} places`}`);
  const next = [
    `Cite this product's own refs and neutral fixtures instead (${NEUTRAL_FIXTURES}).`,
    findings.some((f) => f.path.startsWith(MESSAGE_PREFIX)) ? "A commit's message goes wherever the code goes, so reword each one named and push the rewritten branch." : null,
    identifiers.length > 0 ? `A value published on purpose, such as a third party's public host, goes on main's \`${PUBLISHED_FILE}\` first, in a landing of its own; never the installation's own hosts, addresses or ids.` : null,
  ].filter((l): l is string => l !== null);
  return { names, identifiers, why, next };
}

/**
 * Why a Verify on a public repo's branch is refused before its round
 * (AFK-3174), or null: the guard's names and identifiers over what the
 * branch adds from where it leaves main, and over its commits' messages.
 * gitleaks runs beside it as a check does, at the product's check place
 * (`secretsOfBranch` in `lander.ts`, AFK-3541), never here.
 */
export async function guardBranch(product: Product, repo: ProductRepo, gitDir: string, mainSha: string, change: LandingChange): Promise<string | null> {
  const guard = await publicGuard(product, repo, gitDir, mainSha);
  const findings = [...scanChange(change, guard), ...(await scanMessages(gitDir, change.base, change.head, guard))];
  const words = guardWords(findings);
  if (words.why.length === 0) return null;
  const listed = [...words.names, ...words.identifiers].join("; ");
  return `${repo.name} is public, so its code reaches people outside its client, and ${words.why.join(", and ")}: ${listed}. No Verify was asked for. ${words.next.join(" ")} Push again and ask for your Verify again.`;
}

/** Findings counted per file, `path: n`, in the order the files were first met (AFK-1559). */
export function countByFile(findings: GuardFinding[]): string[] {
  const counts = new Map<string, number>();
  for (const f of findings) counts.set(f.path, (counts.get(f.path) ?? 0) + 1);
  return [...counts].map(([p, n]) => `${p}: ${n}`);
}


/**
 * Where a landing's scan finds main's `.gitleaks.toml` (AFK-1146): at the
 * scan tree's root, where no file of the landing can be, since each of those
 * sits under its commit's `<sha12>/`.
 */
export const MAIN_GITLEAKS_CONFIG = "main.gitleaks.toml";

/** Where a landing's scan finds a commit's message (AFK-1465): `<sha12>.message`, beside that commit's directory. */
export const MESSAGE_FILE = ".message";

/**
 * gitleaks over a landing's additions (AFK-1146). Every marker is ignored
 * (`--ignore-gitleaks-allow`): a `gitleaks:allow` sits on the secret's own
 * line, so a branch could otherwise add a real key with one beside it. What
 * is allowed is main's `.gitleaks.toml` alone, where main has one, matching
 * paths as `<sha12>/<path>`.
 */
export const GITLEAKS_LANDING = {
  ...GITLEAKS,
  command: [
    "cd /work",
    `if [ -f ${MAIN_GITLEAKS_CONFIG} ]; then set -- --config ${MAIN_GITLEAKS_CONFIG}; fi`,
    `gitleaks dir . "$@" --ignore-gitleaks-allow --no-banner --no-color --redact --verbose --exit-code ${GITLEAKS_FOUND_EXIT}`,
  ].join(" && "),
  memoryBytes: 256 * 1024 * 1024,
};

/**
 * What a public repo's landing scan prints where its second step, the
 * publication's reading, found what its first step let through (AFK-14153).
 */
export const PUBLICATION_READING_FOUND = "afk: the publication's reading found it: no .gitleaks.toml, gitleaks:allow honoured";

/**
 * gitleaks over a public repo's landing's additions, in two steps in one pod
 * (AFK-14153). The first is `GITLEAKS_LANDING`'s scan, whose finding keeps
 * its own end. Where it passes, the second reads the additions as the
 * publication's scan (`GITLEAKS`) reads main: a copy without main's config,
 * any `.gitleaks.toml` or `.gitleaksignore`, and the commits' messages, which
 * the publication never reads, with no config and every `gitleaks:allow`
 * honoured. So a fake that main's `.gitleaks.toml` allows but whose line
 * lacks the marker, which would stop the next publication of main, is a
 * finding here, and `PUBLICATION_READING_FOUND` says which step found it. A
 * second step that stops keeps its own exit code, as `gitleaksStopped` reads
 * it. Only a public repo's landing and branch scans run it: an image's scan
 * counts on main's config (AFK-12416), and a todo's text is never published.
 */
export const GITLEAKS_PUBLIC_LANDING = {
  ...GITLEAKS_LANDING,
  command: [
    GITLEAKS_LANDING.command,
    "mkdir -p /tmp/publication",
    "tar -C /work --exclude=./.git --exclude=.gitleaksignore --exclude=.gitleaks.toml -cf - . | tar -C /tmp/publication -xf -",
    `rm -f /tmp/publication/${MAIN_GITLEAKS_CONFIG} /tmp/publication/*${MESSAGE_FILE}`,
    "cd /tmp/publication",
    `{ gitleaks dir . --no-banner --no-color --redact --verbose --exit-code ${GITLEAKS_FOUND_EXIT} || { s=$?; if [ $s -eq ${GITLEAKS_FOUND_EXIT} ]; then echo "${PUBLICATION_READING_FOUND}"; fi; exit $s; }; }`,
  ].join(" && "),
};

/** Whether a public repo's landing scan found its secret in its second step, the publication's reading (AFK-14153). */
export function foundByPublicationReading(scan: { state: string; exitCode?: number; output: string }): boolean {
  return gitleaksFound(scan) && scan.output.includes(PUBLICATION_READING_FOUND);
}

/**
 * The most a landing's additions may hold and still declare
 * `GITLEAKS_LANDING.memoryBytes` (AFK-2582). Measured in its image by the
 * container's `memory.peak`, page cache included: 26 MiB over a few KB, 34
 * over 0.3 MB, 87 over 20 MB and 127 over 51 MB. So 256 MiB is twice the
 * largest reading, and holds only up to what was measured. Past it the scan
 * declares the whole-tree scan's 1 GiB and waits for room as that does,
 * since a scan killed at its limit refuses the landing, and a retry meets
 * the same limit. A public repo's scan (`GITLEAKS_PUBLIC_LANDING`, AFK-14153)
 * runs gitleaks twice, one after the other, over the same additions and a
 * copy of them: with the pinned 8.30.1 binary on 15 Dec 2026 each run's peak
 * resident set was 59 to 67 MiB at 0.3, 20 and 51 MB, the same as one run's,
 * so its peak adds about the copy's own size in page cache, at most 49 MiB
 * here, to the readings above: about 176 MiB over 51 MB, inside 256 MiB.
 * No cgroup was there to read `memory.peak` itself.
 */
export const LANDING_SCAN_MEASURED_BYTES = 48 * 1024 * 1024;

/** What a landing's scan declares, by how many bytes its additions' tree holds, summed across every commit. */
export function landingScanMemory(additionsBytes: number): number {
  return additionsBytes <= LANDING_SCAN_MEASURED_BYTES ? GITLEAKS_LANDING.memoryBytes : GITLEAKS.memoryBytes;
}

/**
 * How many more files `dir` holds than the tree written from it
 * (AFK-12416): git never indexes some names (`.git`, and an embedded
 * repository's files), so a file it left out would otherwise pass unread.
 */
export async function filesLeftOut(gitDir: string, tree: string, dir: string): Promise<number> {
  const disk = await exec("find", [dir, "-type", "f", "-printf", "."], { maxBuffer: CHILD_OUTPUT_BYTES }).catch(rethrowNamed);
  const held = await exec("git", ["ls-tree", "-r", "-z", "--name-only", tree], { cwd: gitDir, maxBuffer: CHILD_OUTPUT_BYTES }).catch(rethrowNamed);
  return disk.stdout.length - held.stdout.split("\0").filter(Boolean).length;
}

/** How many bytes a tree's blobs hold, every one, at any depth. */
export async function treeBytes(gitDir: string, tree: string): Promise<number> {
  const { stdout } = await exec("git", ["ls-tree", "-r", "-l", "-z", tree], { cwd: gitDir, maxBuffer: CHILD_OUTPUT_BYTES }).catch(rethrowNamed);
  return stdout
    .split("\0")
    .map((e) => Number(e.split(/\s+/)[3]))
    .filter((n) => Number.isFinite(n))
    .reduce((a, b) => a + b, 0);
}

/**
 * Write what each commit after `base` up to `head` adds into `dir`, one file
 * per path it adds or changes, under the commit's first twelve hex digits
 * (`<sha12>/<path>`), with each added line at its own line number and every
 * other line blank (AFK-1146), and its message as `<sha12>.message`
 * (AFK-1465). Each commit lands on main and in the git of
 * record, so a secret one commit adds and a later one removes is still
 * published, and a scan of the tip alone would miss it; lines main already
 * had are left out, so a fake on main never holds a landing up. A binary is
 * written whole. Main's `.gitleaks.toml`, where it has one, goes at the root
 * as `MAIN_GITLEAKS_CONFIG`. Returns the tree of `dir`, written into the
 * repo's objects with a scratch index, or null when there is no commit.
 */
export async function treeOfAdditions(gitDir: string, base: string, head: string, dir: string, indexFile: string): Promise<string | null> {
  const { mkdir, writeFile } = await import("node:fs/promises");
  const path = await import("node:path");
  await removeTree(dir);
  await mkdir(dir, { recursive: true });
  let wrote = 0;
  for (const { sha, message, patch } of await commitsAdding(gitDir, base, head)) {
    const files = new Map<string, string[]>();
    for (const a of additionsOf(patch)) {
      const lines = files.get(a.file) ?? files.set(a.file, []).get(a.file)!;
      while (lines.length < a.line - 1) lines.push("");
      lines[a.line - 1] = a.text;
    }
    const binary = await binariesOf(gitDir, sha, patch);
    const prefix = sha.slice(0, 12);
    // Every write stays inside the commit's own directory (AFK-2410): not beside it, where main's config and each message are, nor anywhere above.
    const root = path.resolve(/*turbopackIgnore: true*/ dir, prefix);
    const inside = (p: string) => {
      const out = path.resolve(/*turbopackIgnore: true*/ root, p);
      if (!out.startsWith(root + path.sep)) throw new Error(`commit ${prefix} names a path that would be written outside its own directory, ${JSON.stringify(p)}: nothing was written for it, and the landing is refused`);
      return out;
    };
    // Its message lands too (AFK-1465): beside the commit's directory, where no file of it can be.
    await writeFile(path.join(/*turbopackIgnore: true*/ dir, `${prefix}${MESSAGE_FILE}`), message);
    wrote++;
    for (const [p, lines] of files) {
      const out = inside(p);
      await mkdir(path.dirname(out), { recursive: true });
      await writeFile(out, lines.join("\n") + "\n");
      wrote++;
    }
    for (const p of binary) {
      const out = inside(p);
      await mkdir(path.dirname(out), { recursive: true });
      const { stdout } = await exec("git", ["cat-file", "blob", `${sha}:${p}`], { cwd: gitDir, encoding: "buffer", maxBuffer: CHILD_OUTPUT_BYTES }).catch(rethrowNamed);
      await writeFile(out, stdout);
      wrote++;
    }
  }
  if (wrote === 0) return null;
  return await treeOfDir(gitDir, base, dir, indexFile);
}

/** How `treeOfAdditions` reads a commit's patch: what it adds or changes, every added line numbered. */
const ADDED_PATCH = ["-U0", "--no-renames", "--no-color", "--no-ext-diff", "--src-prefix=a/", "--dst-prefix=b/", "--diff-filter=AM"];

/**
 * Each commit after `base` up to `head`, oldest first, merges left out, with
 * its message as `git log -1 --format=%B` prints it and the patch `git show
 * --format=` prints of what it adds or changes: in one read of the range for
 * the messages, shared with the code-health reading (`commitsIn`), and one
 * for the patches (AFK-14743), where a read of each
 * commit took three. A range whose patches pass the bound one child's output
 * may take is read a commit at a time, as before, so nothing read whole
 * before is refused.
 */
async function commitsAdding(gitDir: string, base: string, head: string): Promise<{ sha: string; message: string; patch: string }[]> {
  // The range's commits as the code-health reading reads them, in the same read; `log -1` ends a message in one more newline.
  const listed = await commitsIn(gitDir, base, head);
  if (!listed) throw new Error(`git log failed: the commits in ${base.slice(0, 7)}..${head.slice(0, 7)} couldn't be read`);
  const commits = listed
    .filter((c) => c.parents.length <= 1)
    .reverse()
    .map((c) => ({ sha: c.sha, message: `${c.message}\n` }));
  let patches: Map<string, string> | null = new Map();
  try {
    // A commit that adds and changes nothing has no entry; each entry's patch follows a blank line `show` doesn't print.
    const out = await git(gitDir, ["log", "--reverse", "--no-merges", "-p", ...ADDED_PATCH, "--format=%x00%H", `${base}..${head}`]);
    for (const entry of out.split("\0").slice(1)) {
      const nl = entry.indexOf("\n");
      patches.set(entry.slice(0, nl), entry.slice(nl + 1).replace(/^\n/, ""));
    }
  } catch (e) {
    if (!isOverrun(e)) throw e;
    patches = null;
  }
  const out: { sha: string; message: string; patch: string }[] = [];
  for (const c of commits) out.push({ ...c, patch: patches ? (patches.get(c.sha) ?? "") : await git(gitDir, ["show", "--format=", ...ADDED_PATCH, c.sha]) });
  return out;
}

/**
 * The paths a commit adds or changes as binaries, from its patch, where git
 * says `Binary files … differ` in place of hunks; a commit with one whose
 * name the patch can't say plainly is asked for its numstat, whose `-\t-\t`
 * marks a binary by its path as it is under -z.
 */
async function binariesOf(gitDir: string, sha: string, patch: string): Promise<string[]> {
  const found: string[] = [];
  for (const s of sectionsOf(patch)) {
    const header = s.text.split("\n@@ ")[0];
    if (!/^Binary files .* differ$/m.test(header)) continue;
    if (s.path === null) {
      const numstat = await git(gitDir, ["show", "--format=", "--numstat", "-z", "--no-renames", "--diff-filter=AM", sha]);
      return numstat
        .split("\0")
        .map((e) => e.replace(/^\n+/, ""))
        .filter((e) => e.startsWith("-\t-\t"))
        .map((e) => e.slice(4));
    }
    found.push(s.path);
  }
  return found;
}

/**
 * Write `files` into `dir`, each at its own path, for gitleaks to read as
 * text that was never committed (AFK-9597): a todo's title and body before a
 * copy of it is written on staging. Main's `.gitleaks.toml` goes at the
 * root as `treeOfAdditions` puts it. Returns the tree of `dir`, written into
 * `gitDir`'s objects with a scratch index.
 */
export async function treeOfText(gitDir: string, base: string, files: { path: string; text: string }[], dir: string, indexFile: string): Promise<string> {
  const { mkdir, writeFile } = await import("node:fs/promises");
  const path = await import("node:path");
  await removeTree(dir);
  await mkdir(dir, { recursive: true });
  for (const f of files) {
    // Only a plain name: the caller's own, never one read from the text.
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(f.path) || f.path === MAIN_GITLEAKS_CONFIG) throw new Error(`${JSON.stringify(f.path)} is no plain file name`);
    await writeFile(path.join(/*turbopackIgnore: true*/ dir, f.path), f.text);
  }
  return await treeOfDir(gitDir, base, dir, indexFile);
}

/** `dir`, with main's `.gitleaks.toml` at `base` beside what it holds, written as a tree into `gitDir`'s objects. */
export async function treeOfDir(gitDir: string, base: string, dir: string, indexFile: string): Promise<string> {
  const { rm, writeFile } = await import("node:fs/promises");
  const path = await import("node:path");
  const config = await exec("git", ["show", `${base}:.gitleaks.toml`], { cwd: gitDir, maxBuffer: CHILD_OUTPUT_BYTES }).then((r) => r.stdout, () => null);
  if (config !== null) await writeFile(path.join(/*turbopackIgnore: true*/ dir, MAIN_GITLEAKS_CONFIG), config);
  const env = { ...process.env, GIT_INDEX_FILE: indexFile };
  // No index is an empty one, as `read-tree --empty` would write it, with no process to start (AFK-14743).
  await rm(indexFile, { force: true });
  await exec("git", ["-c", "core.autocrlf=false", "-c", "core.safecrlf=false", `--work-tree=${dir}`, "add", "-A", "-f", "--", "."], { cwd: gitDir, env, maxBuffer: CHILD_OUTPUT_BYTES }).catch(rethrowNamed);
  const { stdout } = await exec("git", ["write-tree"], { cwd: gitDir, env });
  return stdout.trim();
}
