import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { CHILD_OUTPUT_BYTES, rethrowNamed } from "./child-output";
import { docsMatchingAny } from "./store/bound/docs";
import type { Doc } from "./domain/documents";

/**
 * The store documents that still name what a branch removes (AFK-12959): a
 * path it deletes or renames away, or an identifier the files it touches
 * exported at the merge base that the tree at its head no longer holds. Its
 * notice opens the branch's Verify round, never refuses it, since a document
 * may name a removed thing in the past tense on purpose. The `docs/store/`
 * copy is left out on both sides: the lander exports it from the store.
 */

/** What a branch removed, as a document would name it. */
export interface RemovedName {
  /** The words searched for: a path's shortest suffix no path at the head shares, or the identifier. */
  term: string;
  kind: "path" | "identifier";
  /** A path whose every suffix some head path still ends with, searched whole and never after a `/`, so `.devcontainer/Dockerfile` doesn't read as the removed `Dockerfile`. */
  rooted?: true;
}

export interface NamingLine {
  docId: string;
  title: string;
  term: string;
  line: string;
}

/**
 * The most lines the notice lists. It joins the other notices in the answer
 * to the Do's `wait_for`, which the Do reads whole before its round's verdict:
 * 20 lines of at most LINE_MAX characters keep it under about 6,000, a screen
 * of reading, while a branch that removes a much-named file still shows each
 * document it touches first. Past it the notice says how many were left out.
 */
export const NOTICE_LINES = 20;

/**
 * The most names one read searches the store for. Each is a regex Postgres
 * compiles, and it keeps only 32 compiled at once, so the statement's time
 * grows with the names: over 784 documents (14 MB) on PGlite it took 0.3 s
 * with 5, 1.6 s with 30, 6.5 s with 100 and 19 s with 300, holding a store
 * connection towards the 30 s statement_timeout. Past it the notice names
 * the ones it didn't search, for the Do to search itself.
 */
export const NAMES_SEARCHED = 30;
const LINE_MAX = 240;

const STORE_COPY = "docs/store/";
const CODE_FILE = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
const EXPORTED = "export[[:space:]]+(default[[:space:]]+)?(declare[[:space:]]+)?(async[[:space:]]+)?(abstract[[:space:]]+)?(function\\*?|const|let|var|class|interface|type|enum)[[:space:]]+[A-Za-z_$][A-Za-z0-9_$]*";

/**
 * An identifier that reads as code rather than a word of prose: five
 * characters or more, holding a capital, a digit or an underscore, so a
 * removed `verify` never matches every sentence that says the word.
 */
export function codeLike(name: string): boolean {
  return name.length >= 5 && /[A-Z0-9_]/.test(name);
}

/**
 * The shortest suffix of `removed`, cut at a `/`, that no path at the head
 * ends with, which is how a document most likely names it: `foo-bar.ts`
 * where no other file has that name. Null where every suffix, the whole path
 * included, is still some head path's, as a root `Dockerfile` beside a
 * `.devcontainer/Dockerfile` is: `removedNames` then searches the whole path,
 * rooted.
 */
export function shortestUniqueSuffix(removed: string, headPaths: readonly string[]): string | null {
  const parts = removed.split("/");
  for (let k = 1; k <= parts.length; k++) {
    const suffix = parts.slice(-k).join("/");
    if (!headPaths.some((p) => p === suffix || p.endsWith(`/${suffix}`))) return suffix;
  }
  return null;
}

const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * A name's match, as a regex both Postgres and JavaScript read alike: an
 * identifier on its edges, so a removed `listDocs` doesn't match
 * `listDocsFor`; a path where it starts the text or follows a `/` or a
 * character no path holds, and ends where no path goes on, so `bar.ts`
 * doesn't match `foobar.ts` or `bar.tsx`, while a sentence's full stop
 * after it still ends it. A rooted path never follows a `/`.
 */
export function nameRegex(name: RemovedName): string {
  const t = escapeRegex(name.term);
  if (name.kind === "identifier") return `(?<![A-Za-z0-9_$])${t}(?![A-Za-z0-9_$])`;
  return `(?<![A-Za-z0-9_.${name.rooted ? "/" : ""}-])${t}(?![A-Za-z0-9_/-]|\\.[A-Za-z0-9_])`;
}

const exec = promisify(execFile);

/** git's stdout; with `grep`, exit 1 is git grep finding nothing, read as no lines. */
async function lines(git: string, args: string[], grep = false): Promise<string> {
  try {
    return (await exec("git", args, { cwd: git, maxBuffer: CHILD_OUTPUT_BYTES }).catch(rethrowNamed)).stdout;
  } catch (e) {
    if (grep && (e as { code?: number }).code === 1) return "";
    throw e;
  }
}

const zsplit = (out: string) => out.split("\0").filter(Boolean);

/** What the branch from `base` to `head` removes: the paths it deletes or renames away, and the exported identifiers gone from the head's tree. */
export async function removedNames(git: string, base: string, head: string): Promise<RemovedName[]> {
  const notCopy = (p: string) => !p.startsWith(STORE_COPY);
  const [deleted, touched, headPaths] = await Promise.all([
    lines(git, ["diff", "--no-renames", "--diff-filter=D", "--name-only", "-z", base, head]).then(zsplit),
    lines(git, ["diff", "--no-renames", "--diff-filter=DM", "--name-only", "-z", base, head]).then(zsplit),
    lines(git, ["ls-tree", "-r", "-z", "--name-only", head]).then(zsplit),
  ]);
  const paths = new Map<string, RemovedName>();
  for (const p of deleted.filter(notCopy)) {
    const suffix = shortestUniqueSuffix(p, headPaths);
    const name: RemovedName = suffix === null ? { term: p, kind: "path", rooted: true } : { term: suffix, kind: "path" };
    paths.set(`${name.term}\0${!!name.rooted}`, name);
  }
  const code = touched.filter((p) => notCopy(p) && CODE_FILE.test(p));
  const exported = code.length === 0 ? "" : await lines(git, ["grep", "-h", "-o", "-I", "-E", "-e", EXPORTED, base, "--", ...code], true);
  const candidates = [...new Set(exported.split("\n").map((l) => /([A-Za-z_$][A-Za-z0-9_$]*)$/.exec(l.trim())?.[1]).filter((n): n is string => !!n && codeLike(n)))];
  let identifiers: string[] = [];
  if (candidates.length > 0) {
    // One grep over the head for every candidate: a name found anywhere but the store's copy is still in the tree.
    const found = await lines(git, ["grep", "-h", "-o", "-I", "-F", "-w", ...candidates.flatMap((n) => ["-e", n]), head, "--", ".", `:(exclude)${STORE_COPY}`], true);
    const present = new Set(found.split("\n").map((l) => l.trim()));
    identifiers = candidates.filter((n) => !present.has(n));
  }
  return [...paths.values()].concat(identifiers.map((term): RemovedName => ({ term, kind: "identifier" })));
}

/** Each line of `docs` that names one of `names`, in the documents' order. */
export function namingLines(docs: readonly Doc[], names: readonly RemovedName[]): NamingLine[] {
  const matchers = names.map((n) => ({ term: n.term, re: new RegExp(nameRegex(n)) }));
  const out: NamingLine[] = [];
  for (const d of docs) {
    for (const line of d.content.split("\n")) {
      const hit = matchers.find((m) => m.re.test(line));
      if (hit) out.push({ docId: d.id, title: d.title, term: hit.term, line: line.trim() });
    }
  }
  return out;
}

/** The notice, or undefined where no document names anything removed and every name was searched. */
export function removedNamesNotice(hits: readonly NamingLine[], unsearched: readonly RemovedName[] = []): string | undefined {
  const named = unsearched.slice(0, NOTICE_LINES).map((n) => `\`${n.term}\``).join(", ") + (unsearched.length > NOTICE_LINES ? ` and ${unsearched.length - NOTICE_LINES} more` : "");
  const skipped = unsearched.length === 0 ? [] : [`Your branch removes ${unsearched.length} more ${unsearched.length === 1 ? "name" : "names"} than afk searches the store for (${NAMES_SEARCHED}): search_docs each yourself: ${named}.`];
  if (hits.length === 0) return skipped.length > 0 ? skipped[0] : undefined;
  const cut = (s: string) => (s.length > LINE_MAX ? `${s.slice(0, LINE_MAX - 1)}…` : s);
  const shown = hits.slice(0, NOTICE_LINES).map((h) => `- *${h.title}* (doc ${h.docId}) names \`${h.term}\`: "${cut(h.line)}"`);
  const left = hits.length - shown.length;
  return [
    "These store documents still name a path or an identifier your branch removes. Correct each your change makes untrue with edit_doc before your Verify reads it; one that names it in the past tense on purpose can stay.",
    ...shown,
    ...(left > 0 ? [`…and ${left} more ${left === 1 ? "line" : "lines"} not shown: search_docs each name for the rest.`] : []),
    ...skipped,
  ].join("\n");
}

/** The notice for the branch from `base` to `head` in the product's repo at `git`: the store documents of the product and its client that name what it removes. */
export async function removedNamesBefore(owners: { productId: string; clientId: string | null }, git: string, base: string, head: string): Promise<string | undefined> {
  const names = await removedNames(git, base, head);
  if (names.length === 0) return undefined;
  const searched = names.slice(0, NAMES_SEARCHED);
  const docs = await docsMatchingAny(searched.map(nameRegex), owners);
  return removedNamesNotice(namingLines(docs, searched), names.slice(NAMES_SEARCHED));
}
