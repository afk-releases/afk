import { z } from "zod";
import { writeWikiPage } from "../upstream/file";
import { getClient, listClients } from "../store/bound/clients";
import { getDesign, moveDesign, searchDesigns } from "../store/bound/designs";
import { latestDocVersion } from "../store/bound/doc-versions";
import { createDoc, deleteDoc, getDoc, listDocsFor, listDocsLinkingTo, existingDocIds, moveDoc, searchDocs as searchDocsOnly, setDocAccepted, signedDocFor, updateDoc } from "../store/bound/docs";
import { settleMovedRewrites, settleStaleEdits } from "../store/bound/amendments";
import { knownTodoPrefixes, uuidFor } from "../store/bound/identity";
import { getProduct, getTodo, listProductNames, todosByIds } from "../store/bound/products";
import { getSession, sessionsByIds } from "../store/bound/sessions";
import { normalizeFolder, type DocOwner } from "../store/docs";
import { AMENDED_DOCUMENTS, type AmendedDocument } from "../domain/amendments";
import { type Doc, type DocMeta, type DocSearchHit } from "../domain/documents";
import { ROLE_LABEL, type Actor, type RoleJob } from "../domain/jobs";
import { type Product } from "../domain/products";
import { ARCHITECTURE_TITLE, QUESTION_KIND_ROLE, OPS_POLICY_TITLE, QUALITY_REFERENCE_TITLE, QUALITY_REGISTER_TITLE, ROLE_REFERENCE_TITLES, SIGNED_ROLE_DOCS, WORKING_AGREEMENT_TITLE, referenceRoleOf, signedDocTitle } from "../domain/sessions";
import { agreementCheckFor } from "../working-agreement-places";
import { documentName, fileFirstDraft, staleEditCheck } from "../amendments";
import { lineLabelRefusal } from "../line-labels";
import { qualityReferenceRefusal, registerShapeRefusal } from "../register-shape";
import { acceptedArchitecture, ARCHITECT_UNSIGNED } from "../architect";
import { DOC_SPLIT_AT, headingsOf, POLICY_TITLE_KEYS, policyWarning, sectionOf } from "../policies";
import { docLinkIds, linkWarningFor } from "../doc-lint";
import { evidenceWarning } from "../rule-text";
import { askPlanVerify, planPassFor, type PlanDraft } from "../plan-verify";
import { FINDING_CAP, VERIFY_BACKSTOP } from "../verify-rounds";
import { addAssetTool, readAssetTool } from "./assets";
import { docDescriptionSchema, docTitleSchema } from "./catalogue";
import { designTools } from "./designs";
import { EPIC_RETIRED, epicRefused } from "./epic-retired";
import { exportDocsTool } from "./export-docs";
import { LEFT_OUT } from "../docs-export";
import { addedToPublishedDoc, NEUTRAL_FIXTURES, PUBLISHED_FILE, type GuardFinding, type PublishedDocText } from "../public-guard";
import type { DesignOwner } from "../designs";
import { applyEdit } from "../apply-edit";
import { artefactFindings, artefactRefusal } from "../artefact-check";
import { refuseSourcesOff, sourcesField, sourcesFor, versionWithSources, withSources, type SourceView } from "./artefact-sources";
import { confluenceField, placeFor, withPlace } from "./artefact-place";
import type { ArtefactPlace } from "../domain/documents";
import {
  EDIT_HINT,
  NEW_STRING_HINT,
  OLD_STRING_HINT,
  REPLACE_ALL_HINT,
} from "./edit";
import { wheresFor } from "../session-where";
import { callerFor, placeOf, placeOfRow, reachableHits, requireEdit, requireRead, type Owner } from "../reach";
import { defTool, type HarnessTool } from "../harness-tool";
import { voiceOf, withVoice } from "./voice";
import { docHistoryTool, readDocVersion } from "./doc-history";
import { partsFields, refuseMisplacedPaths, wholeOrPartsMet } from "./policy-parts-read";
import type { ApprovePolicy, PolicyProposal } from "../session-channels";
export type { PolicyProposal } from "../session-channels";
export type { ApprovePolicy } from "../session-channels";

/**
 * Doc CRUD, written once. `docsSurface` is the factory every doc surface is
 * built from — they differ only in a DocsSurfaceScope — plus the altitudes
 * assembled here: one owner (ownerDocsTools) or a pair to choose between
 * (todoDocsTools). The surfaces served whole to a server live in
 * surfaces.ts.
 */

/**
 * One level of a document listing (AFK-1970): the documents filed exactly in
 * `folder`, each as its id, title and description, and the folders directly
 * under it, each with how many documents sit beneath it at any depth. A tree
 * listed whole outgrew a tool result (afk's 261 came to about 71,000
 * characters with descriptions), and a level of one stays small however the
 * tree grows: list_docs names a folder to go down into it.
 */
export interface DocLevel {
  /** An artefact's carries its sources, where it names any (AFK-14485). */
  documents: { id: string; title: string; description: string; sources?: SourceView[] }[];
  folders?: { folder: string; documents: number }[];
}

export function docLevel(docs: (DocMeta & { sources?: SourceView[] })[], folder = ""): DocLevel {
  const at = normalizeFolder(folder);
  const prefix = at === "" ? "" : `${at}/`;
  const documents = docs
    .filter((d) => d.folder === at)
    .map((d) => ({ id: d.id, title: d.title, description: d.description, ...(d.sources ? { sources: d.sources } : {}) }));
  const counts = new Map<string, number>();
  for (const d of docs) {
    if (d.folder === at || !d.folder.startsWith(prefix)) continue;
    const child = prefix + d.folder.slice(prefix.length).split("/")[0];
    counts.set(child, (counts.get(child) ?? 0) + 1);
  }
  const folders = [...counts]
    .sort(([a], [b]) => a.toLowerCase().localeCompare(b.toLowerCase()))
    .map(([f, n]) => ({ folder: f, documents: n }));
  return { documents, ...(folders.length > 0 ? { folders } : {}) };
}

/**
 * A product's artefacts as a listing's group of their own (AFK-14482), apart
 * from its tree: `{ artefacts }` where it has any, nothing where it has none.
 */
async function artefactsGroup(productId: string): Promise<{ artefacts?: (DocMeta & { sources?: SourceView[] })[] }> {
  const artefacts = await listDocsFor({ productId, artefact: true });
  return artefacts.length > 0 ? { artefacts: await withSources(artefacts) } : {};
}

/**
 * What list_docs lists for an owner it names: that owner's documents, and
 * for a product holding artefacts, its tree and its artefacts as two groups
 * (AFK-14482), so a product with none lists as it always did.
 */
async function ownerListing(owner: DocOwner): Promise<DocMeta[] | Record<string, DocMeta[]>> {
  const docs = await listDocsFor(owner);
  if (!("productId" in owner)) return docs;
  const group = await artefactsGroup(owner.productId);
  return group.artefacts ? { tree: docs, ...group } : docs;
}

/** Whether a level lists nothing at all: a folder named that holds nothing here. */
const emptyLevel = (level: DocLevel) => level.documents.length === 0 && !level.folders;

export const LIST_SHAPE =
  "Each level lists the documents filed in it (id, title, description) and the folders under it, each with how many documents sit beneath it; pass folder to list one.";

const LIST_FOLDER_HINT =
  "The folder to list, as a listing names it ('adr', 'architecture/cells'); omit for the root. Each group of the listing is listed at that folder.";

export const LINKING =
  'Link to other documents with the doc: scheme — [Link text](doc:<doc_id>) — which the app renders as an in-app link. Relative file paths do not work; documents live in a database, not on disk.';

export const CONTENT_HINT =
  "Content is markdown rendered Confluence-style in the app — GitHub-flavoured tables and mermaid code fences render natively. One coherent topic per document.";

export const SEARCH_FIRST =
  "Before creating: search_docs and list_docs first — a doc already covering the topic gets updated, not duplicated, and new docs follow the folder and naming conventions already in use.";

export const FOLDER_HINT =
  "Slash-separated folder path within the owner's tree, e.g. 'architecture/decisions'. Omit for the tree's root. Folders exist implicitly — no need to create them.";

export const SEARCH_RESULTS =
  "Terms are ANDed. A term matches its letters and digits in that order, with only spaces or punctuation between them, in any case and anywhere in a document however long; a term with a non-ASCII letter or digit matches only as the word index reads it, which misses it past a long document's 16,383rd word, after a `<script>` or `<style>` and inside any `<…>`, so read such a document whole. Each owner searched gives at most 20 hits, those the word index finds ranked ahead of those only the text holds. Returns matches with a «highlighted» snippet plus the ids needed for read_doc or doc: links. Designs match too, by title, board titles and notes: such a hit has kind \"design\" and the design: link read_design takes";

/** A design a search found (AFK-846), beside the documents: its link is what read_design and prose take. */
export interface DesignHit {
  kind: "design";
  id: string;
  title: string;
  link: string;
  latest: number;
  productId: string | null;
  clientId: string | null;
  todoId: string | null;
  sessionId: string | null;
  snippet: string;
}

export type SearchHit = DocSearchHit | DesignHit;

type SearchOpts = Parameters<typeof searchDocsOnly>[1];

/**
 * search_docs' one search: the documents, then the designs, under the same
 * owner — a design is owned as a document is, and its notes are the prose a
 * reader searches for.
 */
export async function searchDocs(query: string, opts?: SearchOpts): Promise<SearchHit[]> {
  const o = opts ?? {};
  const [docs, designs] = await Promise.all([
    searchDocsOnly(query, opts),
    searchDesigns(query, {
      productId: o.productId,
      clientId: o.clientId,
      todoId: o.todoId,
      sessionId: o.sessionId,
      limit: o.limit,
    }),
  ]);
  return [
    ...docs,
    ...designs.map(
      (d): DesignHit => ({
        kind: "design",
        id: d.id,
        title: d.title,
        link: `design:${d.id}`,
        latest: d.latest,
        productId: d.productId,
        clientId: d.clientId,
        todoId: d.todoId,
        sessionId: d.sessionId,
        snippet: d.snippet,
      }),
    ),
  ];
}

export const UPDATE_DOC_HINT = `For a change smaller than the document, use edit_doc — it takes an old_string and a new_string, the same contract as Claude Code's Edit, and never needs you to reproduce what you are not changing. This tool replaces the whole markdown body, so reach for it only for a genuine rewrite: read_doc first, edit, then send the full result. A title- or folder-only change needs no read and resends nothing. ${LINKING}`;

/**
 * Reads and writes reach every altitude of what the session's reach covers
 * (AFK-993, ADR 0074): its own product, its client, its client's other
 * products unless they are kept apart, and another client's work only by a
 * grant — afk's own sessions read everything, logged where each client sees
 * it. Within that, nothing refuses an altitude: `requireReadable` and
 * `requireWritable` below hold the reach, and nothing else asks.
 *
 * It was not always so. Writes used to pin to the session's own altitude, on
 * the reasoning that one product's session rewriting another's canon is how a
 * canonical document stops being safe to believe. What that actually bought,
 * across AFK-18, AFK-19 and AFK-28, was three faces of one defect and a
 * hand-written UPDATE into `~/.afk/afk.db` to get round it. The wall never
 * stopped a session reasoning wrongly about where a document belonged — it
 * turned every *correct* cross-altitude write into a refusal, and since reads
 * had already been widened, ids flowed freely regardless. It stopped the
 * write and not the confusion.
 *
 * What holds a document at the right altitude now is the pair that was always
 * doing the real work: the **default** — a create_doc that names no owner
 * lands where this session's work naturally belongs — and the **doctrine**,
 * stated in the preamble and repeated on the tools that place a document. It
 * is one system with one user; discovering the right altitude is the problem,
 * and a refusal was never the thing that solved it.
 *
 * A role-owned document is the one exception (AFK-372's *Documents a role
 * owns*, AFK-374): `requireWritable`, below, is the one scope check any doc
 * tool makes, and it only ever refuses a document carrying `role_job`.
 */
async function requireDoc(docId: string): Promise<Doc> {
  const doc = await getDoc(docId);
  if (!doc) throw new Error(`no document with id ${docId}`);
  return doc;
}

/**
 * The one scope every doc tool keeps since AFK-993 (ADR 0074): a session reads
 * its own product's documents, its client's, its siblings' unless the client
 * keeps its products apart, and another client's only by a grant. afk's own
 * sessions read them all, logged where that client sees it.
 */
async function requireReadable(doc: DocMeta, sessionId: string | null, product?: string): Promise<void> {
  await requireRead(await callerFor(sessionId, product), await placeOfRow(doc), { what: `Read document "${doc.title}"` }, doc.id);
}

/** An owner a session names, to read: held to its reach. */
async function requireOwnerRead(owner: DocOwner | undefined, sessionId: string | null, what: string, product?: string): Promise<void> {
  if (!owner || !("productId" in owner || "clientId" in owner || "todoId" in owner)) return;
  await requireRead(await callerFor(sessionId, product), await placeOf(owner as Owner), { what });
}

/** An owner a session names, to write into: held to what it may edit. */
async function requireOwnerWrite(owner: DocOwner | undefined, sessionId: string | null, what: string, product?: string): Promise<void> {
  if (!owner || !("productId" in owner || "clientId" in owner || "todoId" in owner)) return;
  await requireEdit(await callerFor(sessionId, product), await placeOf(owner as Owner), { what });
}

/** What a role is called, in prose. */
function roleLabel(job: RoleJob): string {
  return ROLE_LABEL[job] ?? job;
}

/**
 * The write gate a role-owned document holds every other document to none of
 * (AFK-372's *Documents a role owns*, AFK-374): `update_doc`, `edit_doc`,
 * `move_doc` and `delete_doc` all call this on the document they are about
 * to change, and it is silent for every document `role_job` is null on —
 * which is every document but a role's own, so nothing here narrows what the
 * rest of this file's own comment says about scope.
 *
 * A session may write a role's document only doing that job, on the same
 * product the document is on — checked against the session row
 * fresh on every call, never cached, the same way every other permission
 * check on this surface is. `sessionId` is `docsSurface`'s own `writer`: null
 * on the store-wide HTTP surface, which therefore can never satisfy this —
 * the web app has no document editor either, so a role's document is written
 * only from that role's own session, by construction.
 */
async function requireWritable(doc: DocMeta, sessionId: string | null, product?: string): Promise<void> {
  await requireEdit(await callerFor(sessionId, product), await placeOfRow(doc), { what: `Edited document "${doc.title}"` }, doc.creatorSessionId);
  if (!doc.roleJob) return;
  const session = sessionId ? await getSession(sessionId) : null;
  const onOwner = doc.productId && session?.altitude === "product" && session.attachId === doc.productId;
  if (session?.job === doc.roleJob && onOwner) return;
  if (isQualityRegister(doc) && (await registerOpen(doc.productId, sessionId, product))) return;
  throw new Error(
    `"${doc.title}" is the ${roleLabel(doc.roleJob)}'s document — only that role's own session may write it. ${routeToRole(doc.roleJob)}`,
  );
}

/**
 * Whether a document is a product's Quality register (AFK-1743): the tech
 * lead's own document under its title.
 */
function isQualityRegister(doc: { roleJob: DocMeta["roleJob"]; title: string }): boolean {
  return doc.roleJob === "tech_lead" && doc.title === QUALITY_REGISTER_TITLE;
}

/**
 * Whether a session not doing the tech lead's job may write a product's
 * Quality register (AFK-1743, on AFK-1676's answer): only while that
 * product's tech lead is off, and only from a session on that product. Every
 * such write still parks on the user's card, which is the gate; this only
 * says who may put one there. The other signed documents keep their
 * owner-only rule whether or not their role is on, since a wider rule would
 * let any session open an Ops policy or Security standard change.
 */
async function registerOpen(productId: string | null, sessionId: string | null, product?: string): Promise<boolean> {
  if (!productId || !sessionId) return false;
  const caller = await callerFor(sessionId, product);
  if (caller.kind !== "session" || caller.productId !== productId) return false;
  return !(await getProduct(productId))?.rolesOn.includes("tech_lead");
}

/**
 * Where a create_doc of a Quality register in a product's tree goes
 * (AFK-1743): among the tech lead's own documents, where it is signed, so a
 * register is never an ordinary tree document by its title. Refused where the
 * tech lead is on, or the session is not on that product, or the product has
 * one already. Any other owner is handed back as it came.
 */
async function registerOwner(owner: DocOwner, title: string, writer: string | null, product?: string): Promise<DocOwner> {
  if (title !== QUALITY_REGISTER_TITLE || !("productId" in owner) || ("roleJob" in owner && owner.roleJob)) return owner;
  if (!(await registerOpen(owner.productId, writer, product))) {
    throw new Error(
      `the ${QUALITY_REGISTER_TITLE} is the Tech lead's document, and while the tech lead is off there, only a session on that product writes it — nothing was written. ${routeToRole("tech_lead")}`,
    );
  }
  const existing = await signedDocFor(owner.productId, "tech_lead");
  if (existing) {
    throw new Error(`this product has a ${QUALITY_REGISTER_TITLE} already (doc_id ${existing.id}) — change it with edit_doc or update_doc, which need the user's Accept on a card`);
  }
  return { productId: owner.productId, roleJob: "tech_lead" };
}

/**
 * Whether a session is a product's own role of `job`, on that product:
 * checked against the session row fresh, as `requireWritable` checks a role's.
 */
async function isRoleOn(productId: string, sessionId: string | null, job: RoleJob): Promise<boolean> {
  const session = sessionId ? await getSession(sessionId) : null;
  return session?.job === job && session.altitude === "product" && session.attachId === productId;
}

/** Who writes each role's reference, as its refusal names them, and the todo that made it: the Ops reference's, then the two that followed it. */
const REFERENCE_WRITER: Partial<Record<RoleJob, { who: string; ref: string }>> = {
  ops_manager: { who: "ops manager", ref: "AFK-6984" },
  architect: { who: "architect", ref: "AFK-7225" },
  tech_lead: { who: "tech lead", ref: "AFK-7225" },
};

function referenceRefused(job: RoleJob): string {
  const writer = REFERENCE_WRITER[job]!;
  return `only this product's ${writer.who} writes its ${ROLE_REFERENCE_TITLES[job]}, among its own documents (${writer.ref}) — nothing was written. ${routeToRole(job)}`;
}

/**
 * Where a create_doc of a role's reference on a product goes (AFK-6984,
 * AFK-7225): among that product's role's own documents — the ops manager's
 * Ops reference, the architect's Architecture reference, the tech lead's
 * Quality reference — where only that role writes, whichever product owner
 * it named. Refused to every other session, so no session plants a document
 * under one of those titles anywhere on a product. Any other owner or title
 * is handed back as it came.
 */
async function referenceOwner(owner: DocOwner, title: string, writer: string | null): Promise<DocOwner> {
  const job = referenceRoleOf(title);
  if (!job || !("productId" in owner)) return owner;
  if (!(await isRoleOn(owner.productId, writer, job))) throw new Error(referenceRefused(job));
  return { productId: owner.productId, roleJob: job };
}

/**
 * A rename onto a reference's title, or a move of a document under one onto
 * a product, by any write but its role's to its own document (AFK-6984,
 * AFK-7225): refused, as `referenceOwner` refuses a create. `to` is where
 * the document would stand after the write.
 */
function requireReferencePlace(to: { productId: string | null; roleJob: DocMeta["roleJob"]; title: string }): void {
  const job = referenceRoleOf(to.title);
  if (!job || !to.productId || to.roleJob === job) return;
  throw new Error(referenceRefused(job));
}

/**
 * A write that leaves the tech lead's Quality reference with a breach of its
 * shape it lacked before (AFK-7225): refused, against the product's Quality
 * register as it stands. `before` is null for a create or a rename onto the
 * title.
 */
async function requireQualityReferenceShape(
  after: { productId: string | null; roleJob: DocMeta["roleJob"]; title: string; content: string },
  before: string | null,
): Promise<void> {
  if (after.roleJob !== "tech_lead" || after.title !== QUALITY_REFERENCE_TITLE || !after.productId) return;
  const register = await signedDocFor(after.productId, "tech_lead");
  const registerContent = register ? ((await getDoc(register.id))?.content ?? null) : null;
  const refusal = qualityReferenceRefusal(before, after.content, registerContent);
  if (refusal) throw new Error(refusal);
}

/**
 * Where a session refused by `requireWritable` goes instead (AFK-437): the
 * role that owns the document, by the question kind that reaches it. Before
 * this the refusal said only no, and a client Do's session had nowhere to take
 * what it needed. The Ops policy says more, because the ops manager does not
 * grant it either — it brings it to the user as a recommendation.
 */
function routeToRole(job: RoleJob): string {
  const kind = (Object.keys(QUESTION_KIND_ROLE) as (keyof typeof QUESTION_KIND_ROLE)[]).find(
    (k) => QUESTION_KIND_ROLE[k] === job,
  );
  if (job === "ops_manager") {
    return "If you need something the Ops policy does not cover, ask the ops manager — an ask_questions question of kind ops, or a loose end — and the ops manager brings it to the user as a recommendation to amend the policy. Nobody else writes it, and no one-off yes replaces it.";
  }
  return kind
    ? `If it needs to change, ask the ${roleLabel(job)}: an ask_questions question of kind ${kind}, or a loose end.`
    : `If it needs to change, say so to the ${roleLabel(job)} as a loose end.`;
}

/**
 * Whether a document is one only the user's acceptance changes (AFK-992): a
 * role's own document under the title `SIGNED_ROLE_DOCS` names for it — the
 * ops manager's Ops policy, the security lead's Security standard, and the
 * ops manager's Working agreement on an unmanaged product (AFK-2654). Read
 * off a document as it stands, or as a write would leave it, so a rename onto
 * or off the title counts both ways.
 */
function isSignedDoc(doc: { roleJob: DocMeta["roleJob"]; title: string }): boolean {
  if (doc.roleJob === "ops_manager" && doc.title === WORKING_AGREEMENT_TITLE) return true;
  return doc.roleJob !== null && SIGNED_ROLE_DOCS[doc.roleJob] === doc.title;
}

/**
 * What a write of a signed document hands back beside the usual fields: its
 * acceptance stamp, read off the document as it stands after the write, so a
 * rename onto or off the title counts. An Ops policy write once also handed
 * the derive into auto-mode entries, retired with them (AFK-1010).
 */
function policyFollowUp(doc: DocMeta): { acceptedAt?: string | null } {
  return isSignedDoc(doc) ? { acceptedAt: doc.acceptedAt } : {};
}

/** Where a tree's document is warned to split: `DOC_SPLIT_AT` in `policies.ts`, which also briefs a long policy by its contents. */
export { DOC_SPLIT_AT };

/**
 * A policy, known by its title whoever owns it, is never warned by its size
 * (AFK-3345): a stated cap became the thing managed. It is warned where a
 * section a session reads by part no longer returns in one read_doc, or a
 * policy with no shape doesn't, and where a `<repo>:` prefix names no repo of
 * its product (`policyWarning`). No warning names a number.
 */
async function sizeWarning(doc: Doc): Promise<{ warning?: string }> {
  if (doc.todoId || doc.sessionId) return {};
  if (POLICY_TITLE_KEYS.includes(doc.title.toLowerCase())) {
    const product = doc.productId ? await getProduct(doc.productId) : null;
    const warning = policyWarning(doc.content, product ? product.repos.map((r) => r.name) : null);
    return warning ? { warning } : {};
  }
  if (doc.content.length <= DOC_SPLIT_AT) return {};
  const size = `This document is now ${doc.content.length.toLocaleString("en-GB")} characters, past the ${DOC_SPLIT_AT.toLocaleString("en-GB")} at which read_doc's result risks being too large to return whole, so sessions would read it from a saved file in slices.`;
  return {
    warning: doc.roleJob
      ? `${size} Sessions read a role's document by title as one page, so trim it rather than splitting it: cut what the todo list or another document already contains down to a line that points there.`
      : `${size} Split it along its top-level headings into a folder of parts, each one reading whole in a single read_doc and titled by its subject so search_docs finds it; move the text verbatim rather than rewriting it. Keep this document, with the same id and folder, as the index: a short page saying what the parts cover, with a doc: link to each, so every link to this id still lands.`,
  };
}

/**
 * A write to a policy, known by its title whoever owns it, that adds a date,
 * a commit id or an "until" clause to a rule's text (AFK-6573): evidence
 * goes in the record its section links; or that adds a sentence to a rule's
 * statement, which is one sentence (AFK-9071). Warned, never refused, and
 * never on a record, which carries no policy's title, or a draft on a todo or
 * session.
 */
function evidenceWarningOf(before: string, doc: Doc): { evidenceWarning?: string } {
  if (doc.todoId || doc.sessionId || !POLICY_TITLE_KEYS.includes(doc.title.toLowerCase())) return {};
  const warning = evidenceWarning(before, doc.content);
  return warning ? { evidenceWarning: warning } : {};
}

/**
 * A `doc:` link to no document (AFK-1973), at any altitude: nothing else
 * notices one, since a link target is plain text. Warned, as sizeWarning is.
 */
async function linkWarning(doc: Doc): Promise<{ linkWarning?: string }> {
  const ids = docLinkIds(doc.content);
  const found = await existingDocIds(ids);
  return linkWarningFor(ids.filter((id) => !found.has(id)));
}

/**
 * A document in a product's or a client's tree carries a description
 * (AFK-1970): create_doc writes one without, and says so rather than
 * refusing, as `sizeWarning` does.
 */
function descriptionWarning(doc: DocMeta): { descriptionWarning?: string } {
  if (doc.description !== "" || doc.roleJob || !(doc.productId || doc.clientId)) return {};
  return {
    descriptionWarning:
      "This document is in a tree and has no description. Every tree document carries one line on what it covers, which list_docs and the Docs tree show beside its title: add it with update_doc's description.",
  };
}

const POLICY_DECLINED = "The user declined. Nothing was written.";

/**
 * Stamp a signed document accepted, or clear the stamp, as `setDocAccepted`
 * does, and settle every rewrite of it still waiting on a version that is
 * no longer the accepted one (AFK-6983), and every edit that no longer
 * applies to it as written (AFK-10265): a card write a person let through
 * moves the document as an amendment's Accept does. Its role hears it from
 * the amendment retry sweep.
 */
async function stampAccepted(id: string, accepted: boolean, by: Actor | null, writer: string | null): Promise<Doc | null> {
  const doc = await setDocAccepted(id, accepted, by, writer);
  if (doc && accepted) {
    await settleMovedRewrites(id);
    if (doc.productId && isAmendedDocument(doc.roleJob)) await settleStaleEdits(id, await staleEditCheck(doc.productId, doc.roleJob));
  }
  return doc;
}

/**
 * Put a policy write to the user, and say what the tool returns if they
 * decline — or, when they accepted, who did, for `setDocAccepted` to record
 * beside the date (AFK-2050). Refuses outright where there is nobody to ask,
 * and afterwards where the policy moved while the card was waiting, since
 * what was accepted is then not what would be written.
 */
async function parkPolicyWrite(
  approve: ApprovePolicy | undefined,
  proposal: Omit<PolicyProposal, "product" | "document">,
  productId: string | null,
  before: { id: string; updatedAt: string; roleJob?: DocMeta["roleJob"] } | null,
): Promise<{ declined: string } | { by: Actor | null }> {
  // A Quality register keeps its shape (AFK-3674), whoever writes it and
  // before anyone is asked: a write that leaves the tech lead's document
  // under the register's title. A rename onto the title is held as a
  // register with nothing before it; a move, a delete and a rename off it pass.
  if (before?.roleJob && proposal.proposed && isQualityRegister({ roleJob: before.roleJob, title: proposal.proposed.title })) {
    const was = proposal.current?.title === QUALITY_REGISTER_TITLE ? proposal.current.content : null;
    const refusal = registerShapeRefusal(was, proposal.proposed.content);
    if (refusal) throw new Error(refusal);
  }
  // An Architecture's line labels stay short (AFK-7268), held as its Accept holds them: a rename onto the title is held whole.
  if (before?.roleJob === "architect" && proposal.proposed?.title === ARCHITECTURE_TITLE) {
    const was = proposal.current?.title === ARCHITECTURE_TITLE ? proposal.current.content : null;
    const refusal = lineLabelRefusal(was, proposal.proposed.content);
    if (refusal) throw new Error(refusal);
  }
  // A Working agreement's block is checked against the connections before anyone is asked (AFK-2654).
  if (productId && before?.roleJob === "ops_manager" && proposal.proposed?.title === WORKING_AGREEMENT_TITLE) {
    const refusal = (await agreementCheckFor(productId, "ops_manager"))(proposal.proposed.content);
    if (refusal) throw new Error(refusal);
  }
  const signed = [...Object.values(SIGNED_ROLE_DOCS), WORKING_AGREEMENT_TITLE];
  const document = [proposal.current?.title, proposal.proposed?.title].find((t) => t && signed.includes(t)) ?? OPS_POLICY_TITLE;
  if (!approve) {
    throw new Error(
      `the ${document} changes only when the user accepts the change on a card, and this surface has no card to raise — nothing was written`,
    );
  }
  const product = (productId ? (await getProduct(productId))?.name : null) ?? "this product";
  const verdict = await approve({ ...proposal, document, product });
  if (!verdict.approved) {
    return {
      declined: JSON.stringify({
        approved: false,
        ...(verdict.reason ? { reason: verdict.reason } : {}),
        note: POLICY_DECLINED,
      }),
    };
  }
  if (before && (await getDoc(before.id))?.updatedAt !== before.updatedAt) {
    throw new Error(
      `the ${document} changed while the card was open, so what was accepted is not what would be written; nothing was written — read_doc it and propose again`,
    );
  }
  return { by: verdict.by ?? null };
}

/**
 * A signed document's first draft, as `create_doc` files it (AFK-3547, P1 of
 * AFK-3531's plan): an amendment that creates the document, on a trust todo
 * of its own, waiting in the user's Inbox. Nothing parks on a card, whether
 * or not a person is in the conversation, so no session is held by it, and
 * nothing is written until a person's Accept there (`acceptAmendment`).
 *
 * While a first draft of that document waits on an open trust todo, a
 * second create files nothing: it says which, and that `draft_amendment`
 * redraws it there. That is a result, not an error, since the work it asks
 * for is already waiting, and a security pass reads it as done.
 */
async function fileFirstDraftOf(
  approve: ApprovePolicy | undefined,
  productId: string,
  document: AmendedDocument,
  writer: string | null,
  content: string,
  headline: string | undefined,
  why: string | undefined,
): Promise<string> {
  const name = documentName(document, (await getProduct(productId))?.managed !== false);
  // The surfaces built to write a signed document are those carrying its card (`DocsSurfaceScope.approvePolicy`).
  if (!approve) throw new Error(`the ${name} is written only by a person's Accept in the Inbox, and this surface files no first draft of it — nothing was written`);
  const { trust, amendment, filed } = await fileFirstDraft({ productId, document, sessionId: writer, content, headline, why });
  if (!filed) {
    return JSON.stringify({
      written: false,
      waiting: trust.ref,
      note: `A first draft of the ${name} already sits on ${trust.ref}, so nothing was filed. Redraw it there with draft_amendment (trust ${trust.ref}, content), which replaces the draft there.`,
    });
  }
  return JSON.stringify({
    written: false,
    firstDraft: trust.ref,
    amendment: amendment.id,
    note: `Filed as ${trust.ref}: it sits in the user's Inbox as "${name}, first draft", and nothing is written until a person accepts it there. You are told the answer. Once it is accepted, close ${trust.ref}; where it is declined or sent back for a change, redraw it with draft_amendment (trust ${trust.ref}, content), or close ${trust.ref} as won't do.`,
  });
}

/** create_doc's two words for a signed document's first draft (AFK-3547), read only there. */
const firstDraftFields = {
  headline: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .optional()
    .describe("A signed document's first draft only: what it covers, the headline on the Inbox item."),
  why: z
    .string()
    .trim()
    .min(1)
    .max(8000)
    .optional()
    .describe("A signed document's first draft only: what you drew it from and found, in markdown, shown beside it."),
};

/* Scope is the first axis and tense is the second, and a document needs both
   to be placed. A tree that is canonical is present-tense by definition, so a
   proposal for unbuilt work does not belong in one however settled it is —
   which is the half AFK-107 found missing, on a study whose subject really
   was wider than the todo that produced it. Said on both placement sentences
   rather than either, because a session reaches for one or the other
   depending on which surface it is holding, never both.

   AFK-124 narrowed what "moves up" means. It had read as "any proposal is
   promoted once its work lands", which would send an implementation brief
   into the tree the moment the code merged — and a brief is an account of one
   pass talking to the next, present-tense about nothing. What actually leaves
   a todo is the ADRs; everything else the landing made true reaches canon by
   correcting the document that already covers it. This description is where
   that has to be said as well as in the skills, because a tool description
   outranks them (AFK-91). */
export const TENSE =
  "Scope is only half of it: a canonical tree is present-tense, so a proposal for work not yet done goes on the todo for that work, or in the plan of the exploration that drew it, however settled it is. When that work lands, what the landing settled joins the tree, and the record of the pass that settled it stays attached — a brief, a design and a closing record are about a pass, not about the codebase. Where one pass learns both, that is two documents: what is true whether or not the work happens goes to the tree now, and the rest stays attached.";

export const PLACEMENT =
  "Nothing refuses you an altitude, so where a document belongs is your judgement, and the rule is that an artefact goes in one place, at the altitude of its natural scope: a client's tree is what is true of the engagement, a product's tree is canonical for that codebase, a todo's attachments are what one pass settled about one piece of intent, and an exploration's plan is what it drew across the todos it filed — what no single todo covers, and never an epic's, since an epic has no documents. " +
  TENSE;

/* AFK-206 retired the session as a named owner: an epic held what an
   exploration drew across todos, and no tool took `session_id`. AFK-1315
   (ADR 0089) gave the plan back to the exploration and retired the epic as
   an owner in its turn — see EPIC_RETIRED. Reading drops
   the field outright; placing keeps it, only to refuse it, because a zod
   schema strips a field it does not know — and an exploration whose briefing
   still says `session_id` would have its plan land silently in the canonical
   tree, the misfiling AFK-107 recorded.

   AFK-234 brought the owner back, not the argument: an exploration keeps a
   *draft* — a proposal it is still iterating on, before there is an epic or
   a todo to hold it — with `draft: true` on its own create_doc. The surface
   is built with the caller's session, so it already knows whose draft it is,
   and an id argument could only be wrong.

   AFK-100 brought the argument back on `move_doc` alone, and the asymmetry is
   the point. A session-owned document is one a session *starts* — which is
   always its own, so create_doc still refuses the id. A move is the other
   direction: what is being placed is a finished document that belongs to a
   pass, and that pass is usually long ended, so naming it is the only way the
   repair can be made at all. The refusal below is therefore create_doc's,
   which is where it was always doing its work. */
const SESSION_RETIRED =
  "create_doc takes no session_id owner — an exploration keeps a draft on itself with draft: true and turns it into its plan with make_plan, or keeps a record of this pass with record: true; attach what one pass settled about one todo with todo_id. move_doc does take session_id, for placing a finished document on the pass it came from";

/**
 * What an exploration's own create_doc and list_docs say about the two things
 * a session keeps (AFK-100, ADR 0038).
 *
 * Both sentences are here rather than one, because the pair is what makes
 * either legible: a draft is unfinished and will move, a record is finished
 * and will not, and a session reaching for one is deciding between them
 * whether or not it knows it. The canonical tree is named in both, since that
 * is where each was landing wrongly before it had a home.
 */
const DRAFT_RULE =
  "An exploration keeps three kinds of document of its own. A draft is a proposal it is still iterating on: ask for one with draft: true. A plan is a draft it has turned into a plan with make_plan, once the user commits to the work and it files the todos — the plan stays on this exploration, every Do on a todo it filed reads the plan in the briefing, and the plan never moves to an epic. A record is an account of this pass itself — a codebase review, a survey, what was looked at and what was found — finished when it is written and moving nowhere: ask for one with record: true. The canonical tree never contains a proposal or a point-in-time report: what is written there is true of the codebase as it stands, so the next change makes a dated report there false.";

/** The three owners, worded for reading — list_docs and search_docs. */
const reachFields = {
  product_id: z
    .string()
    .min(1)
    .optional()
    .describe(
      "Another product's documents — omit for this session's own. `list_products` has the ids, each with its owning client and how many documents it has.",
    ),
  client_id: z
    .string()
    .min(1)
    .optional()
    .describe(
      "A client's own tree — engagement notes and cross-product material, apart from the product docs. `list_products` lists the owning client of each product.",
    ),
  todo_id: z
    .string()
    .min(1)
    .optional()
    .describe(
      "One todo's attachments, by ref (AFK-71) or id — what a pass settled about that piece of intent. Any todo, on any product.",
    ),
  epic_id: epicRefused,
};

/** The same three, worded for placing — create_doc and move_doc. */
const targetFields = {
  product_id: z
    .string()
    .min(1)
    .optional()
    .describe(
      "Land it in this product's tree, which is canonical for that codebase. `list_products` has the ids.",
    ),
  client_id: z
    .string()
    .min(1)
    .optional()
    .describe(
      "Land it in this client's own tree — what is true of the engagement rather than of any one codebase.",
    ),
  todo_id: z
    .string()
    .min(1)
    .optional()
    .describe(
      "Attach it to this todo, by ref (AFK-71) or id — what one pass settled about one piece of intent. Any todo, on any product, not only this session's: a pass that files a piece of work hangs its design off the todo it just created.",
    ),
  epic_id: epicRefused,
};

/**
 * The fifth field, on create_doc only, present so it can be refused (AFK-206)
 * — a zod schema strips a field it does not know, so leaving it out would let
 * a session that had been told to name one land its document silently in the
 * canonical tree. move_doc declares its own, which it honours.
 */
const createSessionField = {
  session_id: z
    .string()
    .min(1)
    .optional()
    .describe(
      "Refused here: this session's own documents are asked for with draft: true or record: true, never by id. move_doc is what places a document on another session.",
    ),
};

export const REACH_HINT =
  "Reads and writes both reach the whole store: name another owner with product_id, client_id or todo_id, or omit them all for this session's own. A stored document is the canonical copy — prefer it over any copy of it sitting in a repo on disk.";

/**
 * The owner a set of arguments names, or undefined when they name none.
 *
 * A named todo is resolved to its uuid here rather than left as the ref it
 * probably arrived as: `listDocsFor` and `createDoc` resolve refs themselves,
 * but `searchDocs` matches the column raw, so a ref would silently return
 * nothing rather than fail. Validating and normalising in one place is what
 * keeps those two apart from each other.
 */
async function ownerFrom(
  {
    product_id: productId,
    client_id: clientId,
    todo_id: todoId,
    epic_id: epicId,
    session_id: sessionId,
  }: {
    product_id?: string;
    client_id?: string;
    todo_id?: string;
    epic_id?: string;
    session_id?: string;
  },
  /** Only `move_doc` may name a session — see SESSION_RETIRED for why. */
  session?: { record: boolean },
): Promise<DocOwner | undefined> {
  if (epicId !== undefined) throw new Error(EPIC_RETIRED);
  if (sessionId !== undefined && !session) throw new Error(SESSION_RETIRED);
  const named = [productId, clientId, todoId, sessionId].filter(
    (v) => v !== undefined,
  );
  if (named.length > 1) {
    throw new Error(
      `pass at most one of product_id, client_id${session ? ", todo_id or session_id" : " or todo_id"}`,
    );
  }
  if (sessionId !== undefined && session) {
    if (!await getSession(sessionId)) {
      throw new Error(
        `no session ${sessionId} — pass the session uuid, from a search hit or the details pane`,
      );
    }
    return { sessionId, record: session.record };
  }
  if (productId !== undefined) {
    if (!await getProduct(productId)) {
      throw new Error(
        `no product with id ${productId} — call list_products for the valid ids`,
      );
    }
    return { productId };
  }
  if (clientId !== undefined) {
    if (!await getClient(clientId)) {
      throw new Error(
        `no client with id ${clientId} — call list_products, which lists the owning client of each product`,
      );
    }
    return { clientId };
  }
  if (todoId !== undefined) {
    const todo = await getTodo(todoId);
    if (!todo) {
      throw new Error(
        `no todo ${todoId} — pass a ref (AFK-71) or an id, and check the product it is on`,
      );
    }
    return { todoId: todo.id };
  }
  return undefined;
}

/** The owner a stored document has, as `listDocsFor` takes it: an artefact's names the product's artefacts (AFK-14482). */
function storedOwner(doc: DocMeta): DocOwner {
  if (doc.productId && doc.artefact) return { productId: doc.productId, artefact: true };
  if (doc.productId) return { productId: doc.productId, ...(doc.roleJob ? { roleJob: doc.roleJob } : {}) };
  if (doc.clientId) return { clientId: doc.clientId };
  if (doc.todoId) return { todoId: doc.todoId };
  return { sessionId: doc.sessionId!, record: doc.record, plan: doc.plan };
}

/**
 * The product a document's owner publishes it on, where the docs export
 * would carry it to a public repo (AFK-1728): a product's own document, not
 * a role's, not a record, not an artefact (AFK-14482), and not one the
 * export leaves out by title.
 */
async function publishingProduct(owner: DocOwner, title: string): Promise<Product | null> {
  if (!("productId" in owner) || owner.roleJob || LEFT_OUT.has(title)) return null;
  if (owner.artefact) return null;
  const product = await getProduct(owner.productId);
  return product?.repos.some((r) => r.public) ? product : null;
}

const placeOfFinding = (f: GuardFinding) => (f.line === null ? `${f.path}: ${f.kind}` : `line ${f.line}: ${f.kind}`);

/**
 * A write that would add another client's name to a document the docs export
 * publishes is refused (AFK-1728), as is one that would add an identifier
 * from the product's private repos (AFK-6326). The lander would refuse every
 * export of the store while it stood, as it did from 20 to 23 Oct 2026 for a
 * name and four times on 9 and 10 Nov for an identifier, so the copy on main
 * would go stale until somebody noticed. Refused here, it never enters.
 * Names the place and the kind, never the term; only what the export would
 * add is the write's, so an edit that removes one of two isn't refused for
 * the other.
 */
async function requireNothingPrivate(owner: DocOwner, doc: PublishedDocText, before: PublishedDocText | null): Promise<void> {
  const product = await publishingProduct(owner, doc.title);
  if (!product) return;
  const findings = await addedToPublishedDoc(product, doc, before);
  if (findings.length === 0) return;
  const repos = product.repos.filter((r) => r.public).map((r) => r.name).join(" and ");
  const names = findings.some((f) => !f.identifier);
  const identifiers = findings.some((f) => f.identifier);
  const what = [names ? "another client's name" : null, identifiers ? "an identifier from this product's private repos" : null].filter(Boolean).join(" and ");
  throw new Error(
    `nothing was written: ${product.name}'s documents travel in ${repos}'s docs/store/, and this would add ${what} at ${findings.slice(0, 10).map(placeOfFinding).join("; ")}${findings.length > 10 ? `; and ${findings.length - 10} more` : ""}. ` +
      `The lander would refuse every export of the store while it stayed. Cite this product's own refs and neutral fixtures instead (${NEUTRAL_FIXTURES}). ` +
      `What is true of one client goes in that client's own tree (client_id), and a point-in-time account that mentions one goes in a record on your session (record: true), which the export leaves out.` +
      (identifiers
        ? ` An installation's own hosts, addresses and ids go there too; a third party's public host, published on purpose, goes on main's \`${PUBLISHED_FILE}\` first, in a landing of its own.`
        : ""),
  );
}

/**
 * An ADR's number is its tree's alone (AFK-1464). The skill numbers one by
 * listing the `adr` folder and taking the next, and AFK-1007 chose 0090
 * while drafting, then created the document three hours later, by which time
 * AFK-1210 had taken 0090 too. Refused at the write, the number is checked
 * when it is claimed rather than when it was chosen, and the refusal names
 * the next free one.
 */
async function requireAdrNumberFree(
  owner: DocOwner,
  title: string,
  folder: string,
  exceptId?: string,
): Promise<void> {
  if (folder.toLowerCase() !== "adr") return;
  const number = /^(\d{4})\b/.exec(title)?.[1];
  if (!number) return;
  const adrs = (await listDocsFor(owner)).filter(
    (d) => d.folder.toLowerCase() === "adr" && d.id !== exceptId,
  );
  const holder = adrs.find((d) => d.title.startsWith(number));
  if (!holder) return;
  const highest = Math.max(...adrs.map((d) => Number(/^(\d{4})\b/.exec(d.title)?.[1] ?? 0)));
  throw new Error(
    `ADR ${number} is already "${holder.title}" (${holder.id}) — this tree's next free number is ${String(highest + 1).padStart(4, "0")}`,
  );
}

/** The owner as a document carries it, nulls dropped. */
function ownerOf(doc: DocMeta): Record<string, string | boolean> {
  if (doc.productId) return { productId: doc.productId, ...(doc.roleJob ? { roleJob: doc.roleJob } : {}), ...(doc.artefact ? { artefact: true } : {}) };
  if (doc.clientId) return { clientId: doc.clientId, ...(doc.roleJob ? { roleJob: doc.roleJob } : {}) };
  if (doc.todoId) return { todoId: doc.todoId };
  return doc.record
    ? { sessionId: doc.sessionId!, record: true }
    : doc.plan
      ? { sessionId: doc.sessionId!, plan: true }
      : { sessionId: doc.sessionId!, draft: true };
}

/**
 * Every hit says whose it is, in words. A search that can cross products
 * returns rows whose only owner marking is a uuid, and a session holding one
 * would have to go and resolve it before it could tell its own tree's hit
 * from a sibling's. A few lookups for the whole page, never one per row
 * (AFK-728): the product and client names, and the todos and
 * sessions the hits name, each read by id in one statement.
 *
 * A session-owned hit says which product or client that session ran on, and
 * not only what the session was called (AFK-100). Once a codebase pass's
 * review lives on the pass rather than in the tree, an `everywhere` search is
 * how the next pass finds its predecessors — and every pass is titled
 * `Codebase pass · <date>`, which names no codebase at all. Without this
 * the search returns two products' reviews indistinguishable from each other.
 */
async function named<T extends Pick<DocMeta, "productId" | "clientId" | "todoId" | "sessionId">>(
  docs: T[],
): Promise<(T & {
  productName?: string;
  clientName?: string;
  todoRef?: string;
  sessionTitle?: string;
  sessionOn?: string;
})[]> {
  if (docs.length === 0) return [];
  const ids = (key: "todoId" | "sessionId") => docs.flatMap((d) => (d[key] ? [d[key]!] : []));
  const [products, clients, todos, sessions] = await Promise.all([
    listProductNames().then((ps) => new Map(ps.map((p) => [p.id, p.name]))),
    listClients().then((cs) => new Map(cs.map((c) => [c.id, c.name]))),
    todosByIds(ids("todoId")),
    sessionsByIds(ids("sessionId")),
  ]);
  const wheres = await wheresFor([...sessions.values()]);
  return docs.map((d) => {
    const session = d.sessionId ? sessions.get(d.sessionId) : undefined;
    return {
      ...d,
      ...(d.productId ? { productName: products.get(d.productId) } : {}),
      ...(d.clientId ? { clientName: clients.get(d.clientId) } : {}),
      ...(d.todoId ? { todoRef: todos.get(d.todoId)?.ref } : {}),
      // What the session was called, and where it ran.
      ...(session ? { sessionTitle: session.title, sessionOn: wheres.get(session.id)?.title } : {}),
    };
  });
}

const READ_ANY_DOC_DESC =
  "Read one document by id: its title, owner and full markdown content. Reads reach any altitude your reach covers: your own product and client, your client's other products unless it keeps them apart, and another client's documents only where that client gave this product a grant. The stored document is the canonical copy, ahead of any copy of it sitting in a repo on disk.";

const UPDATE_DOC_DESC = `Rewrite the content, title and/or folder of a document. Reaches any document your reach covers, at any altitude — this session's own tree, a sibling product's (unless the client keeps products apart), a todo's attachments, a session's own, and another client's only where that client gave an editing grant. ${UPDATE_DOC_HINT}`;

const UPDATE_FOLDER_HINT =
  "New slash-separated folder path; pass '' to move to the root of the tree it is in. To move it to a different owner, use move_doc.";

/**
 * Deleting a document.
 *
 * Referrers are reported, not blocked: `doc:` links are plain markdown text,
 * so a delete silently strands them and nothing else in the system would
 * notice. Naming them is what lets the caller go and fix them.
 */
function deleteDocTool(writer: string | null, approvePolicy?: ApprovePolicy, product?: string, gate?: DocsSurfaceScope["gate"]): HarnessTool {
  return defTool(
    "delete_doc",
    "Delete a document. Its versions stay, under the owner it had, and doc_history and read_doc's version still read them until an Admin purges them, but the document itself is gone from every listing and nothing restores it. Use edit_doc (or update_doc for a wholesale rewrite) when a document is merely wrong, move_doc when it is merely in the wrong place, and delete when it should never have existed: a duplicate, or something recorded as a document that should be on the todo list (add_todo) instead. The result lists any documents linking to it so you can repair them; the links themselves are left alone.",
    { doc_id: z.string().min(1) },
    async ({ doc_id }) => {
      const doc = await requireDoc(doc_id);
      await requireWritable(doc, writer, product);
      await gate?.(doc.roleJob);
      if (isSignedDoc(doc)) {
        const verdict = await parkPolicyWrite(
          approvePolicy,
          { action: "delete", current: { title: doc.title, content: doc.content }, proposed: null },
          doc.productId,
          doc,
        );
        if ("declined" in verdict) return verdict.declined;
      }
      const referrers = (await listDocsLinkingTo(doc_id)).map((d) => ({ id: d.id, title: d.title }));
      if (!await deleteDoc(doc_id, writer)) throw new Error(`no document with id ${doc_id}`);
      return JSON.stringify({
        deleted: doc.id,
        title: doc.title,
        folder: doc.folder,
        danglingLinksIn: referrers,
        ...(referrers.length > 0
          ? {
              note: `${referrers.length} document(s) still link to this one — those doc: links now point at nothing. Repair them with edit_doc.`,
            }
          : {}),
      });
    },
  );
}
/**
 * The scope adapter behind docsSurface: everything that genuinely varies
 * between the doc surfaces, and nothing else.
 *
 * It used to carry five fields; it carries three, and the two that went are
 * the measure of what dropping the write pin did. `requireOwnDoc` went
 * because no surface has a write scope any more, and with it went the
 * per-surface wording on read_doc, update_doc, edit_doc and delete_doc —
 * four tools that said "one of this product's documents" and now reach
 * everything, identically, everywhere. What is left varies for a reason: a
 * surface's *own* listing and search differ because its own altitude differs,
 * and create differs because where a create that says nothing lands is the
 * one thing a surface still decides.
 */
export interface DocsSurfaceScope {
  /**
   * A role's refusal of a write to a document of a product's that isn't its
   * own, by the written document's role: the architect's, until its
   * Architecture is accepted (AFK-2427). Absent, nothing more is refused.
   */
  gate?: (roleJob: RoleJob | null) => Promise<void>;
  /**
   * Omitted on the store-wide surface, whose listing is list_products. The
   * documents are one list, or groups of them by name (a todo's own and the
   * product's tree), each listed a level at a time (AFK-1970).
   */
  list?: { description: string; docs(): Promise<DocMeta[] | Record<string, DocMeta[]>> };
  search: { description: string; hits(query: string): Promise<SearchHit[]> };
  /**
   * Omitted on the store-wide surface, which has no default owner and so
   * requires one to be named.
   */
  create?: {
    description: string;
    /** Where a create that names no owner lands. */
    defaultOwner?: DocOwner;
    /**
     * The session a `draft: true` create is kept on (AFK-234). Only an
     * exploration's surface sets it, and only there does create_doc take
     * the flag at all.
     */
    draftsOn?: string;
    /**
     * The session a `record: true` create is kept on (AFK-100). An
     * exploration's surface sets it, and so does a standing role's (AFK-707),
     * since the tech lead and the UX manager run the passes on their schedule and
     * a pass's review is a record of that pass; only where it is set does
     * create_doc take the flag.
     */
    recordsOn?: string;
  };
  /**
   * The todo an `add_asset` naming no owner attaches to, where the surface
   * has one. Only the todo surface does — a picture reaching a client's or a
   * product's tree names its document, because a tree is not a thing an image
   * can hang off.
   */
  defaultAssetTodo?: { id: string; ref: string };
  /**
   * Where a `publish_design` naming no owner keeps a new design (AFK-845):
   * a Do's todo, an exploration's or a role's own session as a draft, a
   * client's tree. Omitted, one must be named.
   */
  defaultDesignOwner?: DesignOwner;
  /**
   * The session these tools are built for, recorded as a document's writer
   * and on each edit or move it makes (AFK-233). Omitted on the store-wide
   * surface, which is stateless and has no session row to name.
   */
  writer?: string | null;
  /**
   * The product this surface was built for, whose reach a writer the board
   * does not know falls back to (AFK-993). Omitted on the store-wide surface
   * and a client's.
   */
  reachProduct?: string;
  /**
   * How a write to a signed document waits on the user (AFK-437) — see
   * `ApprovePolicy`. A role's surface has it for its own; a Do's and an
   * exploration's have it for the Quality register, which they may write
   * while the tech lead is off (AFK-1743). The write gate keeps every other
   * signed document to its role; without the card none can be written.
   */
  approvePolicy?: ApprovePolicy;
}

const WIKI_HINT =
  "Write this as a page in the wiki of a product afk doesn't manage (AFK-2655), named by product_id, rather than as afk's own document: it goes under the Working agreement's parent page, through the reach gate, the agreement's terms and afk's judge, and leaves afk for that team to read. A later call with the same title updates the page afk made, and afk updates no other. Without it, create_doc writes afk's store, which keeps afk's own model of that product.";

export const ARTEFACT_HINT =
  "Write it as an artefact of the product named by product_id: a document for readers outside afk, such as a client's high-level design or ADR, kept apart from the product's tree, which never reads it as true of the product. Write for those readers: where the client's tree holds a template for this kind of document, follow it; name nothing of afk — no ref, no doc:, design: or event: link, no session, todo or role — and use no raw HTML or images, since every write is refused while it holds one. An artefact takes no folder, and stays an artefact: move_doc moves none. Name where it goes in the client's Confluence with `confluence`, the place the client's documentation calls for.";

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
async function requireArtefactUpdate(before: Doc, patch: { title?: string; description?: string; content?: string; folder?: string }): Promise<void> {
  if (!before.artefact) return;
  if (normalizeFolder(patch.folder ?? "") !== "") throw new Error("an artefact takes no folder: it is listed under the product's Artefacts, apart from the tree. Nothing was written.");
  await requireArtefactClean({ title: patch.title ?? before.title, description: patch.description ?? before.description, content: patch.content ?? before.content });
}

/** edit_doc on an artefact (AFK-14482): its text as the edit leaves it, checked. Nothing on any other document. */
async function requireArtefactEdit(doc: Doc, content: string): Promise<void> {
  if (doc.artefact) await requireArtefactClean({ ...doc, content });
}

/** move_doc on an artefact (AFK-14482): refused, since no owner a move names carries the kind. */
function refuseArtefactMove(doc: DocMeta): void {
  if (doc.artefact) throw new Error(`"${doc.title}" is an artefact, and an artefact stays one where it was written: move_doc moves no document into or out of the artefacts. Write a new document with create_doc instead. Nothing was moved.`);
}

/** What create_doc, update_doc and edit_doc take of an artefact alone: its sources (AFK-14485) and its place in Confluence (AFK-14487). */
const artefactFields = { ...sourcesField, ...confluenceField };

/** update_doc's and edit_doc's `sources` and `confluence`, each as the JSON the version keeps, or undefined where the write names none. */
async function artefactWritesFor(doc: Doc, sources: string[] | undefined, confluence: ArtefactPlace | null | undefined): Promise<[string | undefined, string | undefined]> {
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
  gate: DocsSurfaceScope["gate"];
}

/** create_doc's handler with an artefact taken first (AFK-14482), so the general handler never sees one. */
function artefactFirst<A extends CreateArgs>(handler: (args: A) => Promise<string>, ctx: WriteContext): (args: A) => Promise<string> {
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
  const place = await placeFor({ id: null, artefact: true }, confluence);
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

/** create_doc with `wiki` (AFK-2655): only a product, which must be unmanaged, and none of what an afk document takes. */
async function wikiPage(
  owners: { product_id?: string; client_id?: string; todo_id?: string; session_id?: string; epic_id?: string },
  doc: { title: string; content: string; folder?: string; description?: string; draft?: boolean; record?: boolean; why?: string; headline?: string },
  writer: string | null,
  ownProductId: string | undefined,
): Promise<string> {
  if (!owners.product_id || owners.client_id || owners.todo_id || owners.session_id || owners.epic_id) {
    throw new Error("a wiki page is written on a product afk doesn't manage: name it with product_id, and no other owner. Nothing was written.");
  }
  const extra = Object.entries({ folder: doc.folder, description: doc.description, draft: doc.draft, record: doc.record, why: doc.why, headline: doc.headline }).filter(([, v]) => v !== undefined).map(([k]) => k);
  if (extra.length) throw new Error(`a wiki page takes a title and content only, under the Working agreement's parent: leave out ${extra.join(", ")}. Nothing was written.`);
  const target = await getProduct(owners.product_id);
  if (!target) throw new Error(`no product ${owners.product_id} — call list_products for the valid ids`);
  if (target.managed !== false) throw new Error(`${target.name} is managed, so it has no team's wiki afk writes to: leave wiki out, and create_doc writes afk's own document. Nothing was written.`);
  const page = await writeWikiPage({ productId: target.id, title: doc.title, content: doc.content, sessionId: writer, ownProductId });
  return JSON.stringify({ wiki: true, product: page.product, title: doc.title.trim(), url: page.url, updated: page.updated });
}

/**
 * The doc-CRUD tools, written once. Every surface — store-wide, product,
 * client, todo — is this factory plus a DocsSurfaceScope. `all` is the tools
 * in canonical order for surfaces that splice them in contiguously; the named
 * fields serve the ones that don't.
 */
export function docsSurface(scope: DocsSurfaceScope) {
  const { list: listScope, create: createScope } = scope;
  const writer = scope.writer ?? null;
  const product = scope.reachProduct;
  const approvePolicy = scope.approvePolicy;
  const reach = reachFields;
  const target = targetFields;

  const list =
    listScope &&
    defTool(
      "list_docs",
      listScope.description,
      { ...reach, folder: z.string().max(200).optional().describe(LIST_FOLDER_HINT) },
      async ({ folder, ...args }) => {
        const owner = await ownerFrom(args);
        await requireOwnerRead(owner, writer, "Listed documents", product);
        const docs = owner ? await ownerListing(owner) : await listScope.docs();
        const at = normalizeFolder(folder ?? "");
        if (Array.isArray(docs)) {
          const level = docLevel(docs, at);
          if (at !== "" && emptyLevel(level)) throw new Error(`no folder "${at}" in this listing — list_docs without folder names the folders`);
          return JSON.stringify({ ...(at ? { folder: at } : {}), ...level }, null, 2);
        }
        const levels = Object.fromEntries(Object.entries(docs).map(([group, ds]) => [group, docLevel(ds, at)]));
        if (at !== "" && Object.values(levels).every(emptyLevel)) {
          throw new Error(`no folder "${at}" in this listing — list_docs without folder names the folders`);
        }
        return JSON.stringify({ ...(at ? { folder: at } : {}), ...levels }, null, 2);
      },
    );

  const search = defTool(
    "search_docs",
    scope.search.description,
    {
      query: z.string().min(1).max(200).describe("Words to search for"),
      ...reach,
      everywhere: z
        .boolean()
        .optional()
        .describe(
          "Search every document in the store, whoever owns it — for when you do not yet know which product or client has the answer. Each hit shows the owner.",
        ),
    },
    async ({ query, everywhere, ...owners }) => {
      if (everywhere && Object.values(owners).some((v) => v !== undefined)) {
        throw new Error(
          "everywhere already searches the whole store — drop product_id/client_id/todo_id, or drop everywhere to search just that one",
        );
      }
      const owner = await ownerFrom(owners);
      await requireOwnerRead(owner, writer, `Searched documents for "${query}"`, product);
      // Store-wide is searchDocs with no owner at all; a named owner narrows
      // to it; neither falls back to whatever this surface calls its own,
      // which for the todo surface is two altitudes rather than one.
      const hits = everywhere
        ? await searchDocs(query)
        : owner
          ? await searchDocs(query, owner)
          : await scope.search.hits(query);
      // One scope can reach a design twice — a session's drafts and its
      // records are one owner to a design — so each is listed once.
      const seen = new Set<string>();
      const all = hits.filter((h) => !seen.has(h.id) && !!seen.add(h.id));
      // Everywhere is everywhere this session reaches (AFK-993).
      const once = everywhere ? await reachableHits(await callerFor(writer, product), all, `Searched documents for "${query}"`) : all;
      if (once.length === 0) return "no matches";
      return JSON.stringify(await named(once), null, 2);
    },
  );

  const read = defTool(
    "read_doc",
    READ_ANY_DOC_DESC,
    {
      doc_id: z.string().min(1),
      section: z
        .string()
        .min(1)
        .max(300)
        .optional()
        .describe(
          "A heading in the document, with or without the #s: only that section comes back, the heading and what sits under it up to the next heading at the same level. The heading number alone (`1.2`, `3`) or the opening words will do, where only one heading has them. For a document too long to read whole, such as a policy the briefing lists by contents.",
        ),
      version: z
        .number()
        .int()
        .min(0)
        .optional()
        .describe(
          "Read the document as it stood at this version, which doc_history lists: a deleted document's versions too. Held to the reach of the owner it was written under, and its text redacted as a transcript's is.",
        ),
      ...partsFields,
    },
    async ({ doc_id, section, version, paths, repo }) => {
      refuseMisplacedPaths({ section, version, paths, repo });
      if (version !== undefined) {
        const v = await withPlace(await versionWithSources(await readDocVersion(doc_id, version, writer, product), doc_id, version), doc_id, version);
        if (section === undefined) return JSON.stringify(v, null, 2);
        const found = sectionOf(v.content, section);
        if (!found || "candidates" in found) {
          throw new Error(`version ${version} of "${v.title}" has no single heading "${section}". The headings: ${headingsOf(v.content).map((h) => h.text).join(" · ") || "none"}`);
        }
        return JSON.stringify({ ...v, section: found.heading.text, content: found.text }, null, 2);
      }
      const doc = await getDoc(doc_id);
      if (!doc) {
        const gone = await latestDocVersion(doc_id);
        throw new Error(
          gone?.kind === "purge"
            ? `no document with id ${doc_id}: it was deleted, and an Admin has since purged its versions`
            : gone
            ? `no document with id ${doc_id}: it was deleted, and its versions still read — doc_history lists them, read_doc with version reads one`
            : `no document with id ${doc_id}`,
        );
      }
      await requireReadable(doc, writer, product);
      const withDrawn = await withPlace((await withSources([doc]))[0], doc.id);
      if (section === undefined) return JSON.stringify(await wholeOrPartsMet(withDrawn, paths, repo), null, 2);
      // One section of a long document (AFK-1742): a Verify applies one rule to one diff.
      const found = sectionOf(doc.content, section);
      if (found && "candidates" in found) {
        throw new Error(
          `"${doc.title}" has ${found.candidates.length} headings "${section}" could match: ${found.candidates.map((h) => h.text).join(" · ")}. Ask for one with more of the heading words.`,
        );
      }
      if (!found) {
        const headings = headingsOf(doc.content).map((h) => h.text);
        throw new Error(
          `"${doc.title}" has no heading "${section}". The headings: ${headings.length > 0 ? headings.join(" · ") : "none"}`,
        );
      }
      const { content: _content, ...meta } = withDrawn;
      return JSON.stringify(
        {
          ...meta,
          section: found.heading.text,
          ...(found.repeats > 0
            ? { note: `${found.repeats} more heading${found.repeats === 1 ? "" : "s"} read "${found.heading.text}"; this is the first.` }
            : {}),
          content: found.text,
        },
        null,
        2,
      );
    },
  );

  const create =
    createScope &&
    defTool(
      "create_doc",
      createScope.description,
      {
        title: docTitleSchema(),
        description: docDescriptionSchema(),
        folder: z.string().max(200).optional().describe(FOLDER_HINT),
        content: z.string().describe("The full markdown body"),
        ...firstDraftFields,
        ...target,
        ...createSessionField,
        ...(createScope.draftsOn
          ? {
              draft: z
                .boolean()
                .optional()
                .describe(
                  "Keep it on this exploration as a draft — a proposal still being worked out, which make_plan turns into this exploration's plan once the user commits to the work. Instead of naming an owner; pass no other owner with it.",
                ),
            }
          : {}),
        ...(createScope.recordsOn
          ? {
              record: z
                .boolean()
                .optional()
                .describe(
                  "Keep it on this session as a record — an account of this pass itself, finished when written and moving nowhere, which is what a codebase review is. Instead of naming an owner; pass no other owner with it.",
                ),
            }
          : {}),
        wiki: z.boolean().optional().describe(WIKI_HINT),
        artefact: z.boolean().optional().describe(ARTEFACT_HINT),
        ...artefactFields,
      },
      // An artefact (AFK-14482) goes to createArtefact before this handler, which never sees one.
      artefactFirst(async ({ title, description, folder, content, draft, record, why, headline, wiki, sources: _sources, confluence: _confluence, ...owners }) => {
        // A page in the wiki of an unmanaged product's team (AFK-2655): it leaves afk, through the gates.
        if (wiki) return await wikiPage(owners, { title, content, folder, description, draft: draft as boolean | undefined, record: record as boolean | undefined, why, headline }, writer, product);
        const named = await ownerFrom(owners);
        await requireOwnerWrite(named, writer, `Created document "${title}"`, product);
        if (draft && record) {
          throw new Error(
            "a document this session keeps is one or the other: draft: true while it is still being worked out, record: true for a finished account of this pass",
          );
        }
        const kept = draft || record;
        if (kept && named) {
          throw new Error(
            `a ${record ? "record" : "draft"} is kept on this session — pass ${record ? "record" : "draft"}: true or an owner, not both`,
          );
        }
        const keptOn = record ? createScope.recordsOn : draft ? createScope.draftsOn : undefined;
        if (kept && !keptOn) {
          throw new Error(`this session keeps no ${record ? "records" : "drafts"} — name an owner instead`);
        }
        const chosen: DocOwner | undefined =
          keptOn
            ? { sessionId: keptOn, record: record === true }
            : (named ?? createScope.defaultOwner);
        if (!chosen) {
          throw new Error(
            "pass one of product_id, client_id or todo_id — this surface has no default owner",
          );
        }
        const owner = await referenceOwner(await registerOwner(chosen, title, writer, product), title, writer);
        const role = "roleJob" in owner ? (owner.roleJob ?? null) : null;
        if ("productId" in owner) await scope.gate?.(role);
        if (isSignedDoc({ roleJob: role, title }) && "productId" in owner) {
          // Which signed document the ops manager has follows the product's kind (AFK-2654).
          const managed = (await getProduct(owner.productId))?.managed !== false;
          const signedTitle = signedDocTitle(role!, managed);
          if (signedTitle !== title) {
            throw new Error(`on ${managed ? "a product afk runs" : "an unmanaged product"} your signed document is the ${signedTitle}: title it so. Nothing was written.`);
          }
          await requireNothingPrivate(owner, { title, folder: folder ?? "", content }, null);
          return withVoice(await fileFirstDraftOf(approvePolicy, owner.productId, role as AmendedDocument, writer, content, headline, why), [{ text: content }], "amendment");
        }
        await requireAdrNumberFree(owner, title, folder ?? "");
        await requireNothingPrivate(owner, { title, folder: folder ?? "", content }, null);
        if ("productId" in owner) await requireQualityReferenceShape({ productId: owner.productId, roleJob: role, title, content }, null);
        const doc = await createDoc(owner, title, content, folder ?? "", writer, { description: description ?? "" });
        // The owner, always: which altitude a document landed at is
        // invisible in every other field, and a document created at the wrong
        // one looks exactly like one created at the right one until someone
        // goes looking for it where it isn't.
        return JSON.stringify({
          id: doc.id,
          title: doc.title,
          folder: doc.folder,
          ...ownerOf(doc),
          ...policyFollowUp(doc),
          ...(await sizeWarning(doc)),
          ...(await linkWarning(doc)),
          ...descriptionWarning(doc),
          ...voiceOf([{ text: title }, { text: content }], "doc"),
        });
      }, { writer, product, gate: scope.gate }),
    );

  const update = defTool(
    "update_doc",
    UPDATE_DOC_DESC,
    {
      doc_id: z.string().min(1),
      title: docTitleSchema(true),
      description: docDescriptionSchema(),
      folder: z.string().max(200).optional().describe(UPDATE_FOLDER_HINT),
      content: z.string().optional().describe("The complete new markdown body"),
      ...artefactFields,
    },
    async ({ doc_id, title, description, folder, content, sources, confluence }) => {
      if ([title, content, folder, description, sources, confluence].every((v) => v === undefined)) {
        throw new Error("nothing to update: pass title, description, folder, content and/or an artefact's sources or confluence");
      }
      const before = await requireDoc(doc_id);
      await requireWritable(before, writer, product);
      await scope.gate?.(before.roleJob);
      await requireArtefactUpdate(before, { title, description, content, folder });
      const [drawnFrom, place] = await artefactWritesFor(before, sources, confluence);
      const after = { roleJob: before.roleJob, title: title ?? before.title };
      if (title !== undefined && title !== before.title) requireReferencePlace({ productId: before.productId, ...after });
      if (title !== undefined || folder !== undefined) {
        await requireAdrNumberFree(storedOwner(before), after.title, folder ?? before.folder, before.id);
      }
      await requireNothingPrivate(
        storedOwner(before),
        { id: before.id, title: after.title, folder: folder ?? before.folder, content: content ?? before.content },
        before,
      );
      await requireQualityReferenceShape(
        { productId: before.productId, ...after, content: content ?? before.content },
        before.title === after.title ? before.content : null,
      );
      // A description alone isn't the signed text, so it waits on no card
      // and leaves the acceptance standing.
      const describesOnly = title === undefined && content === undefined && folder === undefined;
      const policy = !describesOnly && (isSignedDoc(before) || isSignedDoc(after));
      let acceptedBy: Actor | null = null;
      if (policy) {
        const verdict = await parkPolicyWrite(
          approvePolicy,
          {
            action: "update",
            current: { title: before.title, content: before.content },
            proposed: { title: after.title, content: content ?? before.content },
          },
          before.productId,
          before,
        );
        if ("declined" in verdict) return verdict.declined;
        acceptedBy = verdict.by;
      }
      const updated = (await updateDoc(doc_id, { title, content, folder, description, sources: drawnFrom, confluence: place }, writer, { read: before.content }))!;
      const doc = policy ? (await stampAccepted(doc_id, isSignedDoc(updated), acceptedBy, writer))! : updated;
      return JSON.stringify({
        id: doc.id,
        title: doc.title,
        folder: doc.folder,
        updatedAt: doc.updatedAt,
        ...(describesOnly ? {} : policyFollowUp(doc)),
        ...(await sizeWarning(doc)),
        ...evidenceWarningOf(before.content, doc),
        ...(await linkWarning(doc)),
        ...voiceOf([{ text: title, before: before.title }, { text: content, before: before.content }], "doc"),
      });
    },
  );

  const move = defTool(
    "move_doc",
    `Move a document to another owner — a client's tree, a product's, a todo's attachments, or a session's. This is the repair for a document written at the wrong altitude, and the way a document follows work that has moved: a plan's section attached afterwards to the one todo it turned out to describe. An exploration draft does not move to become the plan: make_plan turns it into one where it is, and no document goes on an epic. It moves the other way too: session_id puts a finished document back on the pass that wrote it, which is how a point-in-time report is taken out of a canonical tree it was never true in. The id does not change, so every doc: link pointing at it still works after the move; pass folder to file it on arrival rather than in a second call. ${PLACEMENT}`,
    {
      doc_id: z.string().min(1),
      ...target,
      session_id: z
        .string()
        .min(1)
        .optional()
        .describe(
          "Put it on this session, by uuid — a record of the pass that wrote it, which is where a point-in-time report goes. Any session, not only this one: the pass that wrote a misplaced report has usually long ended, and a document's creatorSessionId gives the uuid.",
        ),
      record: z
        .boolean()
        .optional()
        .describe(
          "With session_id: false leaves it there as a live draft to go on working on, instead of a finished record. Default true. Ignored for every other owner.",
        ),
      folder: z
        .string()
        .max(200)
        .optional()
        .describe(`Where to file it in the tree it is arriving in. ${FOLDER_HINT}`),
    },
    async ({ doc_id, folder, record, ...owners }) => {
      const before = await requireDoc(doc_id);
      await requireWritable(before, writer, product);
      await scope.gate?.(before.roleJob);
      refuseArtefactMove(before);
      const owner = await ownerFrom(owners, { record: record !== false });
      await requireOwnerWrite(owner, writer, `Moved document "${before.title}"`, product);
      if (!owner) {
        throw new Error(
          "pass one of product_id, client_id, todo_id or session_id — where to move it to",
        );
      }
      if ("productId" in owner) requireReferencePlace({ productId: owner.productId, roleJob: owner.roleJob ?? null, title: before.title });
      await requireAdrNumberFree(owner, before.title, folder ?? before.folder, before.id);
      // Already published where it is, what it carries is no move's to add.
      const publishedFrom = await publishingProduct(storedOwner(before), before.title);
      await requireNothingPrivate(
        owner,
        { id: before.id, title: before.title, folder: folder ?? before.folder, content: before.content },
        publishedFrom && "productId" in owner && publishedFrom.id === owner.productId ? before : null,
      );
      // Moved anywhere, it stops being the role's own and so the policy:
      // the user decides that as they decide an edit.
      const policy = isSignedDoc(before);
      let acceptedBy: Actor | null = null;
      if (policy) {
        const verdict = await parkPolicyWrite(
          approvePolicy,
          { action: "move", current: { title: before.title, content: before.content }, proposed: null },
          before.productId,
          before,
        );
        if ("declined" in verdict) return verdict.declined;
        acceptedBy = verdict.by;
      }
      const moved = (await moveDoc(doc_id, owner, folder, writer))!;
      const doc = policy ? (await stampAccepted(doc_id, isSignedDoc(moved), acceptedBy, writer))! : moved;
      return JSON.stringify({
        id: doc.id,
        title: doc.title,
        folder: doc.folder,
        from: ownerOf(before),
        to: ownerOf(doc),
      });
    },
  );

  const edit = defTool(
    "edit_doc",
    `Surgical edit of a document — same contract as Claude Code's Edit tool, applied to the doc's markdown body. ${EDIT_HINT} ${LINKING}`,
    {
      doc_id: z.string().min(1),
      old_string: z.string().min(1).describe(OLD_STRING_HINT),
      new_string: z.string().describe(NEW_STRING_HINT),
      replace_all: z.boolean().optional().describe(REPLACE_ALL_HINT),
      ...artefactFields,
    },
    async ({ doc_id, old_string, new_string, replace_all, sources, confluence }) => {
      const doc = await requireDoc(doc_id);
      await requireWritable(doc, writer, product);
      await scope.gate?.(doc.roleJob);
      const content = applyEdit(doc.content, old_string, new_string, replace_all ?? false);
      await requireArtefactEdit(doc, content);
      const [drawnFrom, place] = await artefactWritesFor(doc, sources, confluence);
      await requireNothingPrivate(storedOwner(doc), { id: doc.id, title: doc.title, folder: doc.folder, content }, doc);
      await requireQualityReferenceShape({ ...doc, content }, doc.content);
      const policy = isSignedDoc(doc);
      let acceptedBy: Actor | null = null;
      if (policy) {
        const verdict = await parkPolicyWrite(
          approvePolicy,
          {
            action: "edit",
            current: { title: doc.title, content: doc.content },
            proposed: { title: doc.title, content },
            edit: { oldString: old_string, newString: new_string, replaceAll: replace_all ?? false },
          },
          doc.productId,
          doc,
        );
        if ("declined" in verdict) return verdict.declined;
        acceptedBy = verdict.by;
      }
      // The edit lands only on the content it was applied to (AFK-727), as
      // `edit_todo`'s does: content changed between the read and the write
      // is read again and the edit applied once more — its old_string may be
      // gone, which refuses as any edit would — and a second change in that
      // window refuses outright. The policy is never re-applied: the user
      // accepted this exact text, against the policy as it stood.
      const write = async (read: Doc) => {
        const edited = read === doc ? content : applyEdit(read.content, old_string, new_string, replace_all ?? false);
        return await updateDoc(doc_id, { content: edited, sources: drawnFrom, confluence: place }, writer, { ifContent: read.content });
      };
      const written = (await write(doc)) ?? (policy ? null : await write(await requireDoc(doc_id)));
      if (!written) {
        throw new Error(
          policy
            ? `the ${doc.title} changed while your edit was on the user's card — read_doc it and make the edit again`
            : `${doc_id} is being changed by someone else right now — read_doc it and make the edit again`,
        );
      }
      const updated = policy ? (await stampAccepted(doc_id, true, acceptedBy, writer))! : written;
      return JSON.stringify({
        id: updated.id,
        title: updated.title,
        updatedAt: updated.updatedAt,
        ...policyFollowUp(updated),
        ...(await sizeWarning(updated)),
        ...evidenceWarningOf(doc.content, updated),
        ...(await linkWarning(updated)),
        ...voiceOf([{ text: new_string, before: old_string }], "doc"),
      });
    },
  );
  const del = deleteDocTool(writer, approvePolicy, product, scope.gate);
  const history = docHistoryTool(writer, product);

  /* The asset pair rides with doc CRUD rather than beside it, because it is
     doc CRUD for the half of a document that is not text: `add_asset` hands
     back markdown for `update_doc` or `update_todo` to write, and `read_asset`
     is how the reference that markdown left behind is read back. Added here,
     they reach every surface at once — including the HTTP one, where an
     outside session's Playwright screenshot is exactly the case. */
  const addAsset = addAssetTool(
    scope.defaultAssetTodo?.id ?? null,
    scope.defaultAssetTodo?.ref ?? null,
    writer,
  );
  const readAsset = readAssetTool(writer);
  /* Designs ride here for the reason assets do: a design is owned as a
     document is, and moves as one does (AFK-845). */
  const designs = designTools(scope.defaultDesignOwner ?? null, writer);
  /* The export rides here too (AFK-1194): it is the repo's copy of the
     documents these tools change, and re-exporting belongs to the landing
     that changed one. */
  const exportDocs = exportDocsTool(writer, product);

  return {
    list,
    search,
    read,
    history,
    create,
    update,
    move,
    edit,
    delete: del,
    addAsset,
    readAsset,
    designs,
    exportDocs,
    all: [
      ...(list ? [list] : []),
      search,
      read,
      history,
      ...(create ? [create] : []),
      update,
      move,
      edit,
      del,
      addAsset,
      readAsset,
      ...designs,
      exportDocs,
    ],
  };
}
/**
 * Docs surface for an exploration: a session started from a prompt on a
 * product or a client (AFK-148). Its own listing and search cover what it
 * keeps — its drafts (AFK-234), its plans (AFK-1315) and its records
 * (AFK-100) — and the tree it runs on, and its create_doc defaults to the
 * tree.
 *
 * A plan an exploration draws stays on it (ADR 0089): an epic owns nothing,
 * so the exploration revived a day later finds its plan where it left it,
 * and every Do on a todo it filed is briefed with it. `make_plan`, below, is
 * the one act that turns a draft into the plan, at the moment the user says
 * to file — where it moved the draft to an epic before.
 *
 * The default stays at the tree for the reason AFK-156 declined to flip it:
 * most explorations that write anything write canon — what the URLs are, a
 * fleet audit — and a plan is asked for outright, with `draft` and then
 * `make_plan`.
 */
export function explorationDocsTools(
  tree: { productId: string } | { clientId: string },
  sessionId: string,
  /** The card a write to the product's Quality register waits on (AFK-1743). */
  approvePolicy?: ApprovePolicy,
): HarnessTool[] {
  const onProduct = "productId" in tree;
  const treeName = onProduct ? "the product's tree" : "the client's own tree";
  const key = onProduct ? "product" : "client";
  const own = { sessionId };

  return [
    ...docsSurface({
      list: {
        description: `List the documents at this session's own altitudes, grouped: this exploration's drafts, plans and records, and ${treeName}. ${LIST_SHAPE} ${DRAFT_RULE} ${PLACEMENT} ${REACH_HINT}`,
        docs: async () => {
          const kept = await listDocsFor(own);
          return {
            drafts: kept.filter((d) => !d.plan && !d.record),
            plans: kept.filter((d) => d.plan),
            records: kept.filter((d) => d.record),
            ...("productId" in tree ? await artefactsGroup(tree.productId) : {}),
            [key]: await listDocsFor(tree),
          };
        },
      },
      search: {
        description: `Free-text search over this exploration's drafts, plans and records and ${treeName} (titles and content). ${REACH_HINT} ${SEARCH_RESULTS}; each hit shows the owner, so sessionId/${key}Id gives the altitude.`,
        hits: async (query) => [
          ...await searchDocs(query, own),
          ...await searchDocs(query, tree),
        ],
      },
      create: {
        description: `Create a document. It lands in ${treeName} unless you say otherwise: draft: true to keep a proposal on this exploration while it is still being worked out — make_plan turns it into this exploration's plan once the work is filed — record: true for an account of this pass, todo_id for what one pass settled about one piece of intent${onProduct ? "" : ", product_id for what is canonical for one of this client's codebases"}. ${DRAFT_RULE} ${PLACEMENT} ${SEARCH_FIRST} ${CONTENT_HINT} ${LINKING}`,
        defaultOwner: tree,
        draftsOn: sessionId,
        recordsOn: sessionId,
      },
      // A design an exploration draws is its draft until make_plan makes it a plan.
      defaultDesignOwner: { sessionId },
      writer: sessionId,
      reachProduct: "productId" in tree ? tree.productId : undefined,
      approvePolicy,
    }).all,
    makePlanTool(sessionId, onProduct ? tree.productId : undefined),
    ...(onProduct ? [verifyPlanTool(tree.productId, sessionId)] : []),
  ];
}

/**
 * The exploration's one act that turns a draft into its plan (AFK-1315, ADR
 * 0089), made when the user says to file — the moment it moved the draft to
 * an epic before. A document or a design, and only one of this session's own
 * drafts: a record is finished as an account of the pass and is not a plan,
 * and another session's draft is that session's to commit to. The plan stays
 * where it is, so its id and every link to it are unchanged.
 */
export function makePlanTool(
  sessionId: string,
  /** The product an exploration on a product runs on: its make_plan waits on a plan Verify's pass (AFK-1750). */
  gatedOn?: string,
): HarnessTool {
  return defTool(
    "make_plan",
    `Turn one of this exploration's drafts — a document (doc_id) or a design (design_id) — into its plan: what the todos it files are worked from. Do it when the user says to file, before or as you file the todos. A plan stays on this exploration, never on an epic: every Do on a todo you filed gets your plans and designs by id in the briefing, and read_todo lists them under the todo's filedBy and the epic's drawnBy. Only your own drafts; a record is not a plan.${
      gatedOn ? " A draft becomes a plan only once a plan Verify has passed it as it stands: ask for one with verify_plan first, and edit nothing between its pass and this call." : ""
    }`,
    {
      doc_id: z.string().min(1).optional().describe("One of this exploration's draft documents"),
      design_id: z.string().min(1).optional().describe("One of this exploration's draft designs, by id or design: link"),
    },
    async ({ doc_id, design_id }) => {
      if ((doc_id === undefined) === (design_id === undefined)) {
        throw new Error("name one draft: doc_id or design_id");
      }
      if (doc_id !== undefined) {
        const doc = await requireDoc(doc_id);
        if (doc.sessionId !== sessionId) {
          throw new Error(`"${doc.title}" is not one of this exploration's own documents — only your own drafts become your plan`);
        }
        if (doc.record) throw new Error(`"${doc.title}" is a record of this pass, which is finished as it is and is not a plan`);
        if (doc.plan) return JSON.stringify({ id: doc.id, title: doc.title, plan: true, note: "already your plan" });
        if (gatedOn) await requirePlanPass(sessionId, { docId: doc.id });
        const made = (await moveDoc(doc.id, { sessionId, plan: true }, undefined, sessionId))!;
        return JSON.stringify({ id: made.id, title: made.title, ...ownerOf(made) });
      }
      const id = design_id!.startsWith("design:") ? design_id!.slice("design:".length).split(/[@#]/)[0] : design_id!;
      const design = await getDesign(id);
      if (!design) throw new Error(`no design ${design_id}`);
      if (design.sessionId !== sessionId) {
        throw new Error(`"${design.title}" is not one of this exploration's own designs — only your own drafts become your plan`);
      }
      if (design.plan) return JSON.stringify({ design: design.id, title: design.title, plan: true, note: "already your plan" });
      if (gatedOn) await requirePlanPass(sessionId, { designId: design.id });
      const made = (await moveDesign(design.id, { sessionId, plan: true }))!;
      return JSON.stringify({ design: made.id, title: made.title, link: `design:${made.id}`, sessionId, plan: true });
    },
  );
}

/** make_plan's gate (AFK-1750): a pass on the draft as it stands, or the refusal that says how to get one. */
async function requirePlanPass(sessionId: string, draft: PlanDraft): Promise<void> {
  const pass = await planPassFor(sessionId, draft);
  if (typeof pass === "string") throw new Error(pass);
}

/**
 * An exploration asks for its plan Verify (AFK-1750): a round on one of its
 * drafts, started at once. It returns at once too, since an exploration can't
 * rest, and the verdict reaches it as a platform message.
 */
export function verifyPlanTool(productId: string, sessionId: string): HarnessTool {
  return defTool(
    "verify_plan",
    `Ask for a plan Verify on one of this exploration's drafts — a document (doc_id) or a design (design_id) — before make_plan makes it your plan: a session of its own reads it, and the designs it links, against the product's policies and the code it touches, and passes it or sends it back with findings. make_plan refuses a draft until one has passed it as it stands. It starts at once and this call returns at once: carry on with the user, and the verdict reaches you as a message in this conversation. Fix each finding in the draft, or put it to the user with ask_questions, naming the finding's id, and their answer is a ruling: pass each on the next verify_plan as its finding and that question, verbatim, and the platform reads the answer from what was recorded. Rulings apply to every later round. A finding sent back ${FINDING_CAP} times under one id needs a ruling before another round, and past ${VERIFY_BACKSTOP} send-backs every finding still open does.`,
    {
      doc_id: z.string().min(1).optional().describe("One of this exploration's draft documents"),
      design_id: z.string().min(1).optional().describe("One of this exploration's draft designs, by id or design: link"),
      context: z
        .string()
        .max(8_000)
        .optional()
        .describe("What the Verify should know that the draft doesn't say: the user's decisions behind it, and what to read hardest. Not the conversation; it can read that itself"),
      rulings: z
        .array(
          z.object({
            finding: z.string().regex(/^F\d{1,3}$/).describe("The last round's finding id"),
            question: z
              .string()
              .min(1)
              .max(2000)
              .optional()
              .describe("The question you put to the user through ask_questions on this finding, exactly as you asked it, naming the finding's id: the platform reads their answer from what was recorded"),
            ruling: z.string().min(1).max(2000).optional().describe("No longer taken: the answer is read from the store. Pass `question`"),
            by: z.string().min(1).max(200).optional().describe("No longer taken: who answered is read from the store. Pass `question`"),
          }),
        )
        .optional()
        .describe("The user's rulings on findings of the last round you would not fix: each with the finding id and the question you asked them"),
    },
    async ({ doc_id, design_id, context, rulings }) => {
      if ((doc_id === undefined) === (design_id === undefined)) throw new Error("name one draft: doc_id or design_id");
      const draft: PlanDraft =
        doc_id !== undefined ? { docId: doc_id } : { designId: design_id!.startsWith("design:") ? design_id!.slice("design:".length).split(/[@#]/)[0] : design_id! };
      const { sessionStarts } = await import("../session-starts");
      const r = await askPlanVerify(productId, sessionId, { draft, context, rulings }, async (v) => await sessionStarts.startVerifyRound("plan", v));
      if (typeof r === "string") throw new Error(r);
      return JSON.stringify({
        round: r.verification.round,
        state: r.already ? "already under way" : "started",
        next: "Carry on: the verdict reaches you as a message in this conversation. Don't make_plan this draft until it passes, and don't edit it while the round reads it.",
      });
    },
  );
}

/**
 * Docs surface for a standing role (AFK-372's *Documents a role owns*,
 * AFK-374): a session doing `roleJob` on a product. Its own
 * listing groups its own documents apart from the tree, the way an
 * exploration's groups its drafts apart — `own` here is what `drafts` is
 * there. Its create_doc defaults to its own documents, the same document set
 * `ROLE_DOCS` names in its preamble; naming `product_id`,
 * `client_id` or `todo_id` instead still reaches the tree or a
 * piece of intent, exactly as an exploration's does.
 *
 * No drafts, no epics-it-created grouping: a role is not an exploration and
 * keeps neither. It does keep records (AFK-707): the tech lead and the UX
 * manager run the architecture and UX passes on their schedule, and a pass's
 * review is an account of that pass, kept on the session that ran it — never
 * a dated report in the tree, which the next change makes false. Its listing
 * and search cover this session's records beside its own documents. Its
 * search then reads the whole product, every role's documents included, as
 * ADR 0043's *Reads stay whole* has it (AFK-11739); only the listing leaves
 * them out of the tree. What makes a role's own documents different from every
 * other owner is enforced two places up, in `requireWritable` — this surface
 * only ever *defaults* new documents onto the role, since `docsSurface`'s
 * create takes no `role_job` argument a caller could name instead.
 */
export function roleDocsTools(
  tree: { productId: string; roleJob: RoleJob },
  sessionId: string,
  /** The ops manager's card for a write to its Ops policy (AFK-437); absent, the policy cannot be written. */
  approvePolicy?: ApprovePolicy,
): HarnessTool[] {
  const treeName = "the product's tree, which excludes every role's own documents";
  const wholeProduct = "every other document on the product, every role's own documents included";
  const own: DocOwner = { productId: tree.productId, roleJob: tree.roleJob };
  const plainTree: DocOwner = { productId: tree.productId };
  const records = { sessionId };

  return docsSurface({
    list: {
      description: `List the documents at this session's own altitudes, grouped: this session's records, your own documents and ${treeName}. ${LIST_SHAPE} ${PLACEMENT} ${REACH_HINT}`,
      docs: async () => ({
        records: await listDocsFor(records),
        own: await listDocsFor(own),
        product: await listDocsFor(plainTree),
        ...(await artefactsGroup(tree.productId)),
      }),
    },
    search: {
      description: `Free-text search over this session's records, your own documents and ${wholeProduct}, in that order (titles and content). ${REACH_HINT} ${SEARCH_RESULTS}.`,
      // The product search names no role, so it reads the tree and every
      // role's documents alike; docsSurface keeps each hit once, where the
      // own search found it first.
      hits: async (query) => [
        ...await searchDocs(query, records),
        ...await searchDocs(query, own),
        ...await searchDocs(query, plainTree),
      ],
    },
    create: {
      description: `Create a document. It lands among your own documents unless you say otherwise: record: true for an account of this pass itself, such as an architecture or UX review, kept on this session; product_id for what is canonical for this codebase, todo_id for what a pass settled about one piece of intent. ${PLACEMENT} ${SEARCH_FIRST} ${CONTENT_HINT} ${LINKING}`,
      defaultOwner: own,
      recordsOn: sessionId,
    },
    defaultDesignOwner: { sessionId },
    writer: sessionId,
    reachProduct: tree.productId,
    approvePolicy,
    ...(tree.roleJob === "architect" ? { gate: architectGate(tree.productId) } : {}),
  }).all;
}

/**
 * The architect corrects the product's other documents on its shape only
 * once its Architecture is accepted (AFK-2427): until then it gates nothing
 * and writes nothing beyond its own baseline.
 */
function architectGate(productId: string): (roleJob: RoleJob | null) => Promise<void> {
  return async (roleJob) => {
    if (roleJob === "architect" || (await acceptedArchitecture(productId))) return;
    throw new Error(`Refused: ${ARCHITECT_UNSIGNED}.`);
  };
}

const TODO_ALTITUDE_RULE =
  "The todo contains what a session declared for it — a design and what it settles, an ask too big to sit in a body, a closing record that outgrew one — whose whole scope is this one piece of intent and the work that delivers it. The product's tree is the wider narrative and it is canonical: what is written there is true of the codebase as it stands, rather than of one todo. " +
  TENSE;

/**
 * Docs surface for a session on a todo. Its own listing and search cover two
 * altitudes — the todo's attachments and its product's tree — and its
 * create_doc defaults to the product's tree.
 *
 * The default stays at the product deliberately, and the reason is which
 * search a later session actually runs. `search_docs` on a todo surface
 * covers this todo's docs and the product's; another todo's attachments are
 * reachable only by naming that todo or asking for `everywhere`, which is a
 * call you make having already guessed a document is out there. So narrative
 * about the codebase attached to a todo is effectively buried the moment that
 * todo closes, while the same narrative in the product's tree is in the
 * default scope of every session after.
 *
 * The default is about reach, not about tense, and AFK-107 is the difference:
 * a proposal for unbuilt work does not belong in a canonical tree however
 * discoverable that tree is, and the session that put one there named
 * `product_id` outright rather than falling through this. What answers that is
 * `TENSE`, appended to `TODO_ALTITUDE_RULE` just above.
 *
 * What belongs on the todo is what only that todo's own readers want: a
 * canvas and what it settles, which the next session on it is handed by
 * `attachmentsClause` before it plans; an ask that outgrew a body; a closing
 * record too long for one. The last of those is why `do-todo` keeps a
 * short why in the body as well rather than moving it wholesale. "Was this
 * done, and why that way?" is asked with `search_todos`, which reads the
 * bodies of closed todos and no attachment at all — so the body is the index
 * and the document is the overflow.
 */
export async function todoDocsTools(
  productId: string,
  todoId: string,
  sessionId: string | null = null,
  /** The card a write to the product's Quality register waits on (AFK-1743). */
  approvePolicy?: ApprovePolicy,
): Promise<HarnessTool[]> {
  // The todo may arrive as a ref (TODO-46); ownership is stored by uuid, and
  // searchDocs matches the column raw.
  todoId = await uuidFor("todos", todoId);
  // The ref, for the description: `todo_id` is how this surface names its own
  // todo now that `at: "todo"` is gone, and a uuid in a tool description is a
  // string an agent has to go and find rather than one it can read and use.
  const ref = (await getTodo(todoId))?.ref ?? todoId;

  return docsSurface({
    list: {
      description: `List the documents at this session's own altitudes, grouped: this todo's own and the product's tree. ${LIST_SHAPE} ${TODO_ALTITUDE_RULE} ${REACH_HINT}`,
      docs: async () => ({
        todo: await listDocsFor({ todoId }),
        product: await listDocsFor({ productId }),
        ...(await artefactsGroup(productId)),
      }),
    },
    search: {
      description: `Free-text search over this todo's documents and the product's (titles and content). ${REACH_HINT} ${SEARCH_RESULTS}; each hit shows the owner, so todoId/productId gives the altitude.`,
      hits: async (query) => [
        ...await searchDocs(query, { todoId }),
        ...await searchDocs(query, { productId }),
      ],
    },
    create: {
      description: `Create a document. It lands in the product's tree unless you name an owner: todo_id for what a pass settled about one piece of intent — this todo (${ref}) or any other, which is how a pass that files a piece of work hangs the design off the todo it just created. ${TODO_ALTITUDE_RULE} ${SEARCH_FIRST} ${CONTENT_HINT} ${LINKING}`,
      defaultOwner: { productId },
    },
    // A screenshot a session takes is a screenshot of the thing this todo is
    // about, so the todo is where it goes unless told otherwise.
    defaultAssetTodo: { id: todoId, ref },
    defaultDesignOwner: { todoId },
    writer: sessionId,
    reachProduct: productId,
    approvePolicy,
  }).all;
}

/** Whether a document's role signs one of the documents amendments edit (AFK-10265). */
function isAmendedDocument(role: string | null): role is AmendedDocument {
  return (AMENDED_DOCUMENTS as readonly (string | null)[]).includes(role);
}
