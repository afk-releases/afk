import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { removeTree } from "./remove-tree.ts";

/**
 * Exporting a product's documents about its own code — the ADRs and the
 * architecture tree — from the store into `docs/store/`, so the repo carries
 * a readable copy (AFK-1047). Written once and used three ways (AFK-1194):
 * the `export_docs` tool on a Mac writes it where the session names, on a hub
 * it hands the files back for the session's runner to write in its pod, and
 * `scripts/export-docs.mjs` runs it against a board over HTTP. Every one
 * passes the exported product's name, which the index's heading carries, since
 * the lander's sweep exports every product's documents, not afk's alone.
 *
 * The store is canonical: a document is changed there, with `edit_doc`, and
 * the lander's sweep re-exports it into main and lands it (AFK-1463,
 * `syncDocsStore`). The files it writes say so in their first line, and are
 * never edited by hand.
 *
 * Documents about one installation rather than the code stay out
 * (`LEFT_OUT`), and so does a product document marked as a record. Links
 * between exported documents become relative links; a link to anything else
 * keeps its words and loses its target, since the store is not public.
 *
 * A private repo can ask for one installation's fuller set instead (AFK-4411,
 * `.afk/docs.yaml` with `installation: true`): the `LEFT_OUT` documents too,
 * its roles' own documents under `roles/`, and its product's client's own
 * tree under `client/`, records still out, so
 * a person with afk down can read how that installation is meant to look.
 *
 * Shared by the runner and the server, so only erasable TypeScript, and
 * imports carry their `.ts`.
 */

/** Documents about an installation of afk rather than afk, by title. */
export const LEFT_OUT = new Set([
  "Dev Squad's AFK",
  "The M5's cluster",
  "Moving afk to another Mac",
  "Demotion record",
  "Ops policy",
]);

/** Where a repo declares which set its export holds (AFK-4411), read from its main. */
export const DOCS_DECLARATION_PATH = ".afk/docs.yaml";

/** Where the client's tree goes in an installation's export, under `docs/store/`. */
export const CLIENT_FOLDER = "client";

/** Where the export goes, under a checkout's root. */
export const EXPORT_DIR = path.join(/*turbopackIgnore: true*/ "docs", "store");

/** The namespace the lander lands its own export under, `s/afk-docs/store` (AFK-1463): a gate reads a landing under it as the export. */
export const DOCS_REF = "afk-docs";
/** The branch under {@link DOCS_REF} the export is pushed as. */
export const DOCS_BRANCH = "store";
/**
 * The setting holding the export the lander last refused, per repo, as a
 * {@link DocsRefusal}: written where its landing ends, and cleared once an
 * export lands or the store is back in step with main (AFK-4469).
 */
export const docsRefusedKey = (productId: string, repoName: string) => `docs_export_refused:${productId}/${repoName}`;

/**
 * The setting holding the export staged last, per repo: its hash and the
 * commit its branch was staged at, which the landing's end reads to know
 * what it refused, however long it waited and whichever process ends it.
 */
export const docsStagedKey = (productId: string, repoName: string) => `docs_export_staged:${productId}/${repoName}`;

/**
 * How often the lander's sweep runs (`lander-sweep.ts`), and with it each
 * repo's docs export: a refused export's next try comes about this long
 * after it. Here rather than in the sweep, so the docs export's alert reads
 * it without importing the sweep, which imports the lander, which imports
 * the alert.
 */
export const LANDER_SWEEP_MS = 10 * 60_000;

/**
 * A refused export: its hash (null where its staging wasn't recorded), the
 * landing that refused it (null for a bare hash an earlier lander wrote),
 * and since when exports have been refused without one landing between
 * (AFK-9408; null where an earlier lander kept none).
 */
export interface DocsRefusal {
  hash: string | null;
  landing: string | null;
  since: string | null;
}

/**
 * The refusal to keep once `landing` refuses an export at `at`: the streak
 * runs on from one the setting still holds, and starts at `at` otherwise.
 * Read then written with no claim, since one export is in flight per repo;
 * a lost race only starts the streak again.
 */
export function nextDocsRefusal(prior: DocsRefusal | null, hash: string | null, landing: string, at: string): DocsRefusal {
  return { hash, landing, since: prior?.since ?? at };
}

const stringOrNull = (value: unknown): string | null => (typeof value === "string" ? value : null);

/** What {@link docsRefusedKey} holds: a {@link DocsRefusal}, or the bare hash it held before AFK-4469. */
export function readDocsRefusal(value: string | null | undefined): DocsRefusal | null {
  if (!value) return null;
  try {
    const read: unknown = JSON.parse(value);
    if (read && typeof read === "object" && "hash" in read) {
      const { hash, landing, since } = read as Record<string, unknown>;
      return { hash: stringOrNull(hash), landing: stringOrNull(landing), since: stringOrNull(since) };
    }
  } catch {
    // A bare hash.
  }
  return { hash: value, landing: null, since: null };
}

/** The export staged at `head`'s hash, from {@link docsStagedKey}'s value; null where it names another commit or none. */
export function stagedHashAt(value: string | null | undefined, head: string): string | null {
  if (!value) return null;
  try {
    const read = JSON.parse(value) as Record<string, unknown>;
    return read.head === head && typeof read.hash === "string" ? read.hash : null;
  } catch {
    return null;
  }
}

/** A document as the store lists it: what the export selects and files by. */
export interface ListedDoc {
  id: string;
  title: string;
  folder: string;
  record: boolean;
  /** An artefact (AFK-14482), which says nothing true of the product: never exported. */
  artefact?: boolean;
}

/** One file of the export, by its path under `docs/store/`. */
export interface ExportedFile {
  rel: string;
  content: string;
}

/** "0012 A session reads every todo list" → "0012-a-session-reads-every-todo-list.md". */
export function fileName(title: string): string {
  if (/\.md$/i.test(title)) return title;
  const slug = title
    .toLowerCase()
    .replace(/['’]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
  return `${slug}.md`;
}

/**
 * One installation's further documents (AFK-4411): its client's own tree, and
 * the documents its product's roles own as theirs (the policies, the
 * Architecture), which the tree's listing never carries.
 */
export interface InstallationDocs<D extends ListedDoc = ListedDoc> {
  client: D[];
  /** Each already filed under `roles/<role>/` by whoever listed it. */
  roles: D[];
}

/** Where a role's own documents go in an installation's export, under `docs/store/`. */
export const ROLES_FOLDER = "roles";

/**
 * The documents of a listing the export keeps, in the listing's order. With
 * `installation`, an installation's set (AFK-4411): the product's `LEFT_OUT`
 * documents stay in, then its roles' documents, then the client's tree under
 * `client/`. Records and artefacts never go: the tree's listing leaves
 * artefacts out already (AFK-14482), and the selection holds to it whatever
 * a caller lists.
 */
export function exportedSelection<D extends ListedDoc>(listed: D[], installation: InstallationDocs<D> | null = null): D[] {
  if (!installation) return listed.filter((d) => !d.record && !d.artefact && !LEFT_OUT.has(d.title));
  return [
    ...listed.filter((d) => !d.record && !d.artefact),
    ...installation.roles.filter((d) => !d.record),
    ...installation.client.filter((d) => !d.record).map((d) => ({ ...d, folder: path.posix.join(CLIENT_FOLDER, d.folder) })),
  ];
}

/**
 * The first line of an exported file names the document it copies; this reads
 * the id back, from today's head and from the one exports wrote before it,
 * which a repo's main keeps until its next export lands (AFK-9814).
 */
const HEAD_RE =
  /^<!-- (?:Copied by afk's lander|Generated by scripts\/export-docs\.mjs) from afk's document store\. .*\(([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\); change it there(?: and re-export)?\. -->$/;

/** The id of the document an exported file copies, read from its first line, or null where it isn't one. */
export function exportedIdOf(text: string): string | null {
  const nl = text.indexOf("\n");
  return HEAD_RE.exec(nl < 0 ? text : text.slice(0, nl))?.[1] ?? null;
}

/**
 * A link to another document in a stored body, `[words](doc:<id>)`, as the
 * export rewrites it: never published as written. The public guard reads a
 * body's links through this same pattern (AFK-6658).
 */
export const DOC_LINK = /\[([^\]]*)\]\(doc:([0-9a-f-]{36})\)/g;

/**
 * The export of `product`'s listing, `product` being its name: one file per
 * kept document and the index, `README.md`. `content` reads one kept
 * document's body. With
 * `installation`, it is one installation's set ({@link exportedSelection}),
 * for a private repo alone.
 */
export async function exportDocs(
  product: string,
  listed: ListedDoc[],
  content: (id: string) => Promise<string>,
  installation: InstallationDocs | null = null,
): Promise<ExportedFile[]> {
  const kept = exportedSelection(listed, installation);
  const where = new Map(kept.map((d) => [d.id, path.posix.join(d.folder, fileName(d.title))]));
  const files: ExportedFile[] = [];
  for (const doc of kept) {
    const here = where.get(doc.id)!;
    const linked = (id: string) => {
      const there = where.get(id);
      return there && path.posix.relative(path.posix.dirname(here), there);
    };
    const body = (await content(doc.id))
      // [words](doc:<id>) → a relative link where the target is exported, the words alone where not.
      .replace(DOC_LINK, (_, words: string, id: string) => {
        const to = linked(id);
        return to ? `[${words}](${to})` : words;
      });
    const head =
      `<!-- Copied by afk's lander from afk's document store. Do not edit: ` +
      `the canonical copy is the store's "${doc.title}" (${doc.id}); change it there. -->\n\n` +
      `# ${doc.title.replace(/\.md$/i, "")}\n\n`;
    const body1 = body.replace(new RegExp(`^#\\s+${doc.title.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*\\n+`), "");
    files.push({ rel: here, content: head + body1.trimEnd() + "\n" });
  }

  // An index, by folder, in the store's own order.
  const byFolder = new Map<string, ListedDoc[]>();
  for (const d of kept) {
    if (!byFolder.has(d.folder)) byFolder.set(d.folder, []);
    byFolder.get(d.folder)!.push(d);
  }
  const index = installation
    ? [
        "<!-- Generated by afk's lander from its document store. Do not edit. -->",
        "",
        "# This installation's documents",
        "",
        "A private copy of this product's documents, its roles' own documents (under `roles/`) and the client's",
        "own tree (under `client/`), as afk's store holds them, exported by afk's lander so they can be read with",
        "afk down. The store's copy is canonical: change a document there, never here. Records are left out.",
        "",
      ]
    : [
        "<!-- Generated by afk's lander from afk's document store. Do not edit. -->",
        "",
        `# ${product}'s documents`,
        "",
        `A copy of ${product}'s documents as afk's document store holds them, kept in step by afk's lander. The`,
        "store's copy is canonical: change a document there, never here. Records, and documents about one",
        "installation, are left out.",
        "",
      ];
  for (const [folder, ds] of [...byFolder].sort(([a], [b]) => a.localeCompare(b))) {
    index.push(`## ${folder || "General"}`, "");
    for (const d of ds) index.push(`- [${d.title.replace(/\.md$/i, "")}](${where.get(d.id)})`);
    index.push("");
  }
  files.push({ rel: "README.md", content: index.join("\n") });
  return files;
}

/** A path under the export that climbs out of it, or is absolute, is refused. */
function inside(root: string, rel: string): string {
  const file = path.resolve(/*turbopackIgnore: true*/ root, rel);
  if (path.isAbsolute(rel) || !file.startsWith(root + path.sep)) throw new Error(`${rel} is not a path inside ${EXPORT_DIR}`);
  return file;
}

/**
 * Replace a checkout's `docs/store/` with the export: what was there goes, so
 * a document since deleted or retitled leaves no file behind.
 */
export async function writeExport(checkout: string, files: ExportedFile[]): Promise<string> {
  const root = path.join(/*turbopackIgnore: true*/ path.resolve(/*turbopackIgnore: true*/ checkout), EXPORT_DIR);
  const targets = files.map((f) => ({ file: inside(root, f.rel), content: f.content }));
  await removeTree(/*turbopackIgnore: true*/ root);
  for (const t of targets) {
    await mkdir(/*turbopackIgnore: true*/ path.dirname(t.file), { recursive: true });
    await writeFile(/*turbopackIgnore: true*/ t.file, t.content);
  }
  return root;
}

/** What a tool says of an export: never a body, only where and how many. */
export function exportSummary(product: string, files: ExportedFile[], wrote: string): string {
  return JSON.stringify(
    {
      product,
      wrote,
      documents: files.length - 1,
      files: files.length,
      bytes: files.reduce((n, f) => n + Buffer.byteLength(f.content), 0),
      paths: files.map((f) => path.posix.join("docs/store", f.rel)),
      next: "The lander lands docs/store/ itself within about ten minutes of a change to the store (AFK-1463), so there is nothing to commit for it.",
    },
    null,
    2,
  );
}

/**
 * How a hub hands an export to a pod's runner (AFK-1194): a hub can't write a
 * pod's disk, so the files ride in the answer as one resource block under
 * this URI, which the runner writes and takes out before the CLI sees it.
 */
export const EXPORT_URI = "afk-export:docs/store";

/** What a hub hands back: the checkout the session named, and the files to write under it. */
export interface HandedExport {
  dir: string;
  files: ExportedFile[];
}

/** The block a hub's answer carries an export in. */
export function exportBlock(handed: HandedExport): { type: "resource"; resource: { uri: string; mimeType: string; blob: string } } {
  return {
    type: "resource",
    resource: { uri: EXPORT_URI, mimeType: "application/json", blob: Buffer.from(JSON.stringify(handed)).toString("base64") },
  };
}

/** An answer's content with any export taken out of it, and the export it carried. */
export function takeExport(content: unknown[]): { handed: HandedExport | null; rest: unknown[] } {
  let handed: HandedExport | null = null;
  const rest = content.filter((block) => {
    const b = block as { type?: unknown; resource?: { uri?: unknown; blob?: unknown } };
    if (b?.type !== "resource" || b.resource?.uri !== EXPORT_URI || typeof b.resource.blob !== "string") return true;
    handed = JSON.parse(Buffer.from(b.resource.blob, "base64").toString("utf8")) as HandedExport;
    return false;
  });
  return { handed, rest };
}
