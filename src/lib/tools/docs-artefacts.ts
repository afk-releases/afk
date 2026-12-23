import { knownTodoPrefixes } from "../store/bound/identity";
import { createDoc, listDocsFor } from "../store/bound/docs";
import { normalizeFolder } from "../store/docs";
import { sourcesChanged, type ArtefactPlace, type Doc, type DocMeta } from "../domain/documents";
import { artefactFindings, artefactRefusal } from "../artefact-check";
import { refuseSourcesOff, sourcesField, sourcesFor, sourceView, type SourceView } from "./artefact-sources";
import { artefactSourcesOf } from "../store/bound/doc-versions";
import { confluenceField, placeFor } from "./artefact-place";
import { ownerFrom, ownerOf, requireOwnerWrite, type WriteGate } from "./docs-owners";
import { descriptionWarning, sizeWarning } from "./docs-warnings";
import { voiceOf } from "./voice";

/**
 * An artefact's handling in the doc tools (AFK-14482), moved out of `docs.ts`
 * (AFK-14555): its listing group, the checks on each write of one, and
 * create_doc's artefact path.
 */

/**
 * A product's artefacts as a listing's group of their own (AFK-14482), apart
 * from its tree: `{ artefacts }` where it has any, nothing where it has none,
 * each marked `behind` where a source has changed since its newest version.
 */
export async function artefactsGroup(productId: string): Promise<{ artefacts?: (DocMeta & { sources?: SourceView[]; behind?: true })[] }> {
  const artefacts = await listDocsFor({ productId, artefact: true });
  if (artefacts.length === 0) return {};
  const sources = await artefactSourcesOf(artefacts.map((a) => a.id));
  // `behind` where a source has changed since (AFK-14943), decided as the Docs page's mark is.
  return {
    artefacts: artefacts.map((a) => {
      const own = sources.get(a.id);
      return own ? { ...a, sources: own.map(sourceView), ...(sourcesChanged(own) ? { behind: true as const } : {}) } : a;
    }),
  };
}

/**
 * Every write of an artefact is refused while it holds anything of afk's
 * (AFK-14482, `artefact-check.ts`), the first included: what it would read
 * as once written, title, description and content.
 */
async function requireArtefactClean(doc: { title: string; description: string; content: string }): Promise<void> {
  const findings = artefactFindings(doc, await knownTodoPrefixes());
  if (findings.length > 0) throw new Error(artefactRefusal(findings));
}

/** update_doc on an artefact (AFK-14482): no folder, and its text as it would stand, checked. Nothing on any other document. */
export async function requireArtefactUpdate(before: Doc, patch: { title?: string; description?: string; content?: string; folder?: string }): Promise<void> {
  if (!before.artefact) return;
  if (normalizeFolder(patch.folder ?? "") !== "") throw new Error("an artefact takes no folder: it is listed under the product's Artefacts, apart from the tree. Nothing was written.");
  await requireArtefactClean({ title: patch.title ?? before.title, description: patch.description ?? before.description, content: patch.content ?? before.content });
}

/** edit_doc on an artefact (AFK-14482): its text as the edit leaves it, checked. Nothing on any other document. */
export async function requireArtefactEdit(doc: Doc, content: string): Promise<void> {
  if (doc.artefact) await requireArtefactClean({ ...doc, content });
}

/** move_doc on an artefact (AFK-14482): refused, since no owner a move names carries the kind. */
export function refuseArtefactMove(doc: DocMeta): void {
  if (doc.artefact) throw new Error(`"${doc.title}" is an artefact, and an artefact stays one where it was written: move_doc moves no document into or out of the artefacts. Write a new document with create_doc instead. Nothing was moved.`);
}

/** What create_doc, update_doc and edit_doc take of an artefact alone: its sources (AFK-14485) and its place in Confluence (AFK-14487). */
export const artefactFields = { ...sourcesField, ...confluenceField };

/** update_doc's and edit_doc's `sources` and `confluence`, each as the JSON the version keeps, or undefined where the write names none. */
export async function artefactWritesFor(doc: Doc, sources: string[] | undefined, confluence: ArtefactPlace | null | undefined): Promise<[string | undefined, string | undefined]> {
  return [await artefactSourcesFor(doc, sources), await placeFor(doc, confluence)];
}

/** update_doc's and edit_doc's `sources` (AFK-14485): refused off an artefact, checked on one, as the JSON its version keeps. */
async function artefactSourcesFor(doc: Doc, sources: string[] | undefined): Promise<string | undefined> {
  refuseSourcesOff(doc, sources);
  return doc.artefact ? await sourcesFor(doc.productId!, sources) : undefined;
}

/** What create_doc's handler takes, as artefactFirst hands it on. */
interface CreateArgs {
  title: string;
  description?: string;
  content: string;
  artefact?: boolean;
  sources?: string[];
  confluence?: ArtefactPlace | null;
  product_id?: string;
  client_id?: string;
  todo_id?: string;
  epic_id?: string;
  session_id?: string;
  [other: string]: unknown;
}

/** Who writes, where, through which gate: what createArtefact needs of its surface. */
interface WriteContext {
  writer: string | null;
  product: string | undefined;
  gate: WriteGate | undefined;
}

/** create_doc's handler with an artefact taken first (AFK-14482), so the general handler never sees one. */
export function artefactFirst<A extends CreateArgs>(handler: (args: A) => Promise<string>, ctx: WriteContext): (args: A) => Promise<string> {
  return async (args) => {
    if (args.artefact) return await createArtefact(args, ctx);
    refuseSourcesOff({ artefact: false }, args.sources);
    await placeFor({ id: null, artefact: false }, args.confluence);
    return await handler(args);
  };
}

/**
 * create_doc with `artefact` (AFK-14482): a product's own document, named by
 * product_id alone, with none of the other kinds' arguments, and its text
 * checked before it is written.
 */
async function createArtefact(args: CreateArgs, { writer, product, gate }: WriteContext): Promise<string> {
  const { title, description, content, artefact: _artefact, sources, confluence, product_id, epic_id, session_id, ...others } = args;
  const owners = { product_id, epic_id, session_id };
  const doc = { title, description, content };
  const clash = Object.entries(others).filter(([, v]) => v !== undefined && v !== false).map(([k]) => k);
  if (clash.length > 0) throw new Error(`an artefact is a product's own document, written with product_id alone: leave out ${clash.join(", ")}. Nothing was written.`);
  if (owners.product_id === undefined) throw new Error("an artefact is a product's own: name the product with product_id. Nothing was written.");
  const named = (await ownerFrom(owners)) as { productId: string };
  await requireOwnerWrite(named, writer, `Created document "${doc.title}"`, product);
  await gate?.(null);
  await requireArtefactClean({ title: doc.title, description: doc.description ?? "", content: doc.content });
  const drawnFrom = await sourcesFor(named.productId, sources);
  const place = await placeFor({ id: null, artefact: true, productId: named.productId }, confluence);
  const made = await createDoc({ productId: named.productId, artefact: true }, doc.title, doc.content, "", writer, {
    description: doc.description ?? "",
    sources: drawnFrom ?? null,
    confluence: place ?? null,
  });
  return JSON.stringify({
    id: made.id,
    title: made.title,
    ...ownerOf(made),
    ...(await sizeWarning(made)),
    ...descriptionWarning(made),
    ...voiceOf([{ text: doc.title }, { text: doc.content }], "doc"),
  });
}
