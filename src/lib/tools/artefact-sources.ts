import { z } from "zod";
import { artefactSourcesOf, sourceCandidates } from "../store/bound/doc-versions";
import type { SourceCandidate } from "../store/doc-versions";
import { getProduct } from "../store/bound/products";
import type { ArtefactSource } from "../domain/documents";

/**
 * An artefact's sources (AFK-14485): the documents in the tree of its
 * product or of its client that a version drew on, each kept with the
 * version it stood at then, beside the artefact rather than in it, since an
 * artefact names nothing of afk. A write that names none keeps the sources the version
 * before had, and `[]` clears them (`artefactSourcesOf`).
 */

/**
 * The most sources one write names: it bounds the documents one write looks
 * up and the list each version keeps, which every read of the artefact
 * reads whole. A design draws on a handful of documents.
 */
export const SOURCES_LIMIT = 20;

const SOURCES_HINT =
  `On an artefact only: the ids of the documents in the tree of its product or of its client that this version draws on, at most ${SOURCES_LIMIT}. afk keeps each with the version it stands at now, and read_doc and list_docs mark one \`behind\` once it has moved on, so you can draft the next version from it. Left out, the version keeps the sources the one before named; [] clears them. A draft, a record, a plan, another artefact, a todo's attachment, a role's document and another product's or client's document are refused.`;

/** `sources`, as create_doc, edit_doc and update_doc take it. */
export const sourcesField = { sources: z.array(z.string().min(1)).max(SOURCES_LIMIT).optional().describe(SOURCES_HINT) };

/** Why a document can't be an artefact's source, or null where it can: only the tree of its product or of its client. */
async function whyNotSource(c: SourceCandidate, productId: string, clientId: string | null): Promise<string | null> {
  if (c.sessionId) return `${c.id} is ${c.plan ? "a plan" : c.record ? "a record" : "a draft"}, a session's own`;
  if (c.todoId) return `${c.id} is a todo's attachment`;
  if (c.artefact) return `${c.id} is an artefact`;
  if (c.clientId) return c.clientId === clientId ? null : `${c.id} is another client's document`;
  if (c.productId === productId) return c.roleJob ? `${c.id} is a role's own document, outside the tree` : null;
  const other = c.productId ? await getProduct(c.productId) : null;
  return other && other.clientId === clientId ? `${c.id} is another product's document` : `${c.id} is another client's document`;
}

/**
 * The sources an artefact's write names, checked, as the JSON its version
 * keeps: each id once, in the order named, with the version it stands at
 * now. Undefined where the write names none. Every id that is no document
 * of the product's tree or its client's refuses the write, each named.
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
    throw new Error(`an artefact's sources are documents in the tree of its product or of its client: ${refused.join("; ")}. Nothing was written.`);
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

/** An artefact's sources as its version `version` drew on them, for read_doc of that version; undefined where it names none. */
export async function sourcesOfVersion(id: string, version: number): Promise<SourceView[] | undefined> {
  return (await artefactSourcesOf([id], version)).get(id)?.map(sourceView);
}
