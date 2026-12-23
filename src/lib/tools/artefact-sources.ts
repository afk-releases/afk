import { z } from "zod";
import { artefactSourcesOf, sourceCandidates } from "../store/bound/doc-versions";
import { SOURCES_KEPT, type SourceCandidate } from "../store/doc-versions";
import { getProduct } from "../store/bound/products";
import type { ArtefactSource } from "../domain/documents";

/**
 * An artefact's sources (AFK-14485): the documents in the tree of its
 * product or of its client, and its product's role documents (AFK-14942),
 * that a version drew on, each kept with the version it stood at then,
 * beside the artefact rather than in it, since an artefact names nothing of
 * afk. A write that names none keeps the sources the version before had,
 * and `[]` clears them (`artefactSourcesOf`).
 */

/** The most sources one write names: the bound `SOURCES_KEPT` gives, there with its reason. */
export const SOURCES_LIMIT = SOURCES_KEPT;

const SOURCES_HINT =
  `On an artefact only: the ids of the documents this version draws on, at most ${SOURCES_LIMIT}: those in the tree of its product or of its client, and the role documents of its product, such as the Architecture, the Security standard and the Quality register. afk keeps each with the version it stands at now, and read_doc and list_docs mark one \`behind\` once it has moved on, so you can draft the next version from it. Left out, the version keeps the sources the one before named; [] clears them. A draft, a record, a plan, another artefact, a todo's attachment, a role document of its client, and a document of another product or client, role documents included, are refused.`;

/** `sources`, as create_doc, edit_doc and update_doc take it. */
export const sourcesField = { sources: z.array(z.string().min(1)).max(SOURCES_LIMIT).optional().describe(SOURCES_HINT) };

/** The kind of document no artefact draws on, as a refusal names it, or null for a tree's or a role's. */
function kindRefused(c: SourceCandidate): string | null {
  if (c.sessionId) return `${c.plan ? "a plan" : c.record ? "a record" : "a draft"}, a session's own`;
  if (c.todoId) return "a todo's attachment";
  return c.artefact ? "an artefact" : null;
}

/** Whose a document is, as a refusal names it, or null for the artefact's product's or its client's. */
async function placeRefused(c: SourceCandidate, productId: string, clientId: string | null): Promise<string | null> {
  if (c.clientId) return c.clientId === clientId ? null : "another client's";
  if (c.productId === productId) return null;
  const other = c.productId ? await getProduct(c.productId) : null;
  return other && other.clientId === clientId ? "another product's" : "another client's";
}

/**
 * Why a document can't be an artefact's source, or null where it can: the
 * tree of its product or of its client, and its product's own role
 * documents (AFK-14942), never a role document of its client's.
 */
async function whyNotSource(c: SourceCandidate, productId: string, clientId: string | null): Promise<string | null> {
  const kind = kindRefused(c);
  if (kind) return `${c.id} is ${kind}`;
  const place = await placeRefused(c, productId, clientId);
  if (!c.roleJob) return place ? `${c.id} is ${place} document` : null;
  if (place) return `${c.id} is ${place} role document`;
  return c.clientId ? `${c.id} is a role document of its client, not of its product` : null;
}

/**
 * The sources an artefact's write names, checked, as the JSON its version
 * keeps: each id once, in the order named, with the version it stands at
 * now. Undefined where the write names none. Every id that is no document
 * of the product's tree or its client's, nor a role document of the
 * product's, refuses the write, each named.
 */
export async function sourcesFor(productId: string, named: string[] | undefined): Promise<string | undefined> {
  if (named === undefined) return undefined;
  if (named.length > SOURCES_LIMIT) throw new Error(`an artefact's version names at most ${SOURCES_LIMIT} sources, and this write names ${named.length}. Nothing was written.`);
  const ids = [...new Set(named)];
  const found = new Map((await sourceCandidates(ids)).map((c) => [c.id, c]));
  const clientId = (await getProduct(productId))?.clientId ?? null;
  const refused: string[] = [];
  for (const id of ids) {
    const c = found.get(id);
    const why = c ? await whyNotSource(c, productId, clientId) : `${id} is no document`;
    if (why) refused.push(why);
  }
  if (refused.length > 0) {
    throw new Error(`an artefact's sources are documents in the tree of its product or of its client, or role documents of its product: ${refused.join("; ")}. Nothing was written.`);
  }
  return JSON.stringify(ids.map((id) => ({ id, version: found.get(id)!.version })));
}

/** `sources` on a document that is no artefact: refused. */
export function refuseSourcesOff(doc: { artefact: boolean }, sources: string[] | undefined): void {
  if (sources !== undefined && !doc.artefact) {
    throw new Error("sources are an artefact's alone: a tree document's own links say what it draws on. Nothing was written.");
  }
}

/** One source as a tool's answer gives it: `behind` where it has moved on, `gone` where it was deleted since. */
export interface SourceView {
  id: string;
  title: string;
  version: number;
  now?: number;
  gone?: true;
  behind: boolean;
}

/** An `ArtefactSource` as a tool's answer gives it. */
export function sourceView(s: ArtefactSource): SourceView {
  return {
    id: s.id,
    title: s.title,
    version: s.version,
    ...(s.now === null ? { gone: true as const } : { now: s.now }),
    behind: s.now !== null && s.now > s.version,
  };
}

/**
 * Each artefact among `docs` with its sources, at `version` where given;
 * every other document, and an artefact that names none, as it was. One
 * read for the whole list.
 */
export async function withSources<T extends { id: string; artefact: boolean }>(docs: T[], version?: number): Promise<(T & { sources?: SourceView[] })[]> {
  const ids = docs.filter((d) => d.artefact).map((d) => d.id);
  if (ids.length === 0) return docs;
  const sources = await artefactSourcesOf(ids, version);
  return docs.map((d) => {
    const own = sources.get(d.id);
    return own ? { ...d, sources: own.map(sourceView) } : d;
  });
}

/** read_doc of version `version`: an artefact's with the sources that version drew on, where it names any; any other as it came. */
export async function versionWithSources<V extends { artefact: boolean }>(read: V, id: string, version: number): Promise<V & { sources?: SourceView[] }> {
  if (!read.artefact) return read;
  const drew = (await artefactSourcesOf([id], version)).get(id);
  return drew ? { ...read, sources: drew.map(sourceView) } : read;
}
