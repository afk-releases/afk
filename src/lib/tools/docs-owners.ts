import { getClient } from "../store/bound/clients";
import { getDoc } from "../store/bound/docs";
import { getProduct, getTodo } from "../store/bound/products";
import { getSession } from "../store/bound/sessions";
import type { DocOwner } from "../store/docs";
import type { Doc, DocMeta } from "../domain/documents";
import type { RoleJob } from "../domain/jobs";
import { callerFor, placeOf, placeOfRow, requireEdit, requireRead, type Owner } from "../reach";
import { EPIC_RETIRED } from "./epic-retired";
import { isQualityRegister, registerOpen, roleLabel, routeToRole } from "./docs-signed";

/**
 * Who may read and write which document, and the owner a write names or a
 * document carries: the checks every doc tool makes, moved out of `docs.ts`
 * (AFK-14555) so the artefacts' handlers (`docs-artefacts.ts`) share them
 * without importing it.
 */

/** A role's refusal of a write to a document of a product's that isn't its own, by the written document's role (`DocsSurfaceScope.gate`). */
export type WriteGate = (roleJob: RoleJob | null) => Promise<void>;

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
export async function requireDoc(docId: string): Promise<Doc> {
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
export async function requireReadable(doc: DocMeta, sessionId: string | null, product?: string): Promise<void> {
  await requireRead(await callerFor(sessionId, product), await placeOfRow(doc), { what: `Read document "${doc.title}"` }, doc.id);
}

/** An owner a session names, to read: held to its reach. */
export async function requireOwnerRead(owner: DocOwner | undefined, sessionId: string | null, what: string, product?: string): Promise<void> {
  if (!owner || !("productId" in owner || "clientId" in owner || "todoId" in owner)) return;
  await requireRead(await callerFor(sessionId, product), await placeOf(owner as Owner), { what });
}

/** An owner a session names, to write into: held to what it may edit. */
export async function requireOwnerWrite(owner: DocOwner | undefined, sessionId: string | null, what: string, product?: string): Promise<void> {
  if (!owner || !("productId" in owner || "clientId" in owner || "todoId" in owner)) return;
  await requireEdit(await callerFor(sessionId, product), await placeOf(owner as Owner), { what });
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
export async function requireWritable(doc: DocMeta, sessionId: string | null, product?: string): Promise<void> {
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
 * The owner a set of arguments names, or undefined when they name none.
 *
 * A named todo is resolved to its uuid here rather than left as the ref it
 * probably arrived as: `listDocsFor` and `createDoc` resolve refs themselves,
 * but `searchDocs` matches the column raw, so a ref would silently return
 * nothing rather than fail. Validating and normalising in one place is what
 * keeps those two apart from each other.
 */
export async function ownerFrom(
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
export function storedOwner(doc: DocMeta): DocOwner {
  if (doc.productId && doc.artefact) return { productId: doc.productId, artefact: true };
  if (doc.productId) return { productId: doc.productId, ...(doc.roleJob ? { roleJob: doc.roleJob } : {}) };
  if (doc.clientId) return { clientId: doc.clientId };
  if (doc.todoId) return { todoId: doc.todoId };
  return { sessionId: doc.sessionId!, record: doc.record, plan: doc.plan };
}

/** The owner as a document carries it, nulls dropped. */
export function ownerOf(doc: DocMeta): Record<string, string | boolean> {
  if (doc.productId) return { productId: doc.productId, ...(doc.roleJob ? { roleJob: doc.roleJob } : {}), ...(doc.artefact ? { artefact: true } : {}) };
  if (doc.clientId) return { clientId: doc.clientId, ...(doc.roleJob ? { roleJob: doc.roleJob } : {}) };
  if (doc.todoId) return { todoId: doc.todoId };
  return doc.record
    ? { sessionId: doc.sessionId!, record: true }
    : doc.plan
      ? { sessionId: doc.sessionId!, plan: true }
      : { sessionId: doc.sessionId!, draft: true };
}
