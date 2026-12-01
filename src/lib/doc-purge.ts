import type { DocVersionMeta } from "./domain/documents";
import type { Actor, RoleScope } from "./domain/jobs";

/**
 * Purging a deleted document (AFK-6802): *Purge a deleted document* in
 * Settings at All clients. A deleted document keeps its versions under the
 * owner it last had, so text that should never have been written there, such
 * as another client's data a session copied into its own todo's documents,
 * stays readable through `read_doc`'s `version`. An Admin at All clients,
 * alone and only as a person, purges them: every version goes, a tombstone
 * version names who purged it and when, and Audit records it under Purges.
 * A document that still exists is refused, so it is deleted first.
 */

/** What the card shows of a document id before the purge. */
export type PurgeLookup =
  | { state: "none" }
  | { state: "exists"; title: string }
  | { state: "purged"; title: string; by: string | null; at: string }
  | { state: "deleted"; title: string; owner: string; versions: number; deletedAt: string };

async function db() {
  return {
    ...(await import("./store/bound/clients")),
    ...(await import("./store/bound/doc-versions")),
    ...(await import("./store/bound/docs")),
    ...(await import("./store/bound/products")),
    ...(await import("./store/bound/sessions")),
  };
}

/** The last owner in words, the scope Audit records the purge at, and the todo's ref where a todo owned it. */
async function ownerOf(v: DocVersionMeta): Promise<{ owner: string; scope: RoleScope; ref: string | null }> {
  const store = await db();
  if (v.productId) {
    const product = await store.getProduct(v.productId);
    return { owner: product ? `${product.name}${v.roleJob ? `, a role's` : ""}` : "a product", scope: { kind: "product", id: v.productId }, ref: null };
  }
  if (v.clientId) return { owner: (await store.getClient(v.clientId))?.name ?? "a client", scope: { kind: "client", id: v.clientId }, ref: null };
  if (v.todoId) {
    const todo = await store.getTodo(v.todoId);
    return todo ? { owner: todo.ref, scope: { kind: "product", id: todo.productId }, ref: todo.ref } : { owner: "a todo", scope: { kind: "all" }, ref: null };
  }
  const session = v.sessionId ? await store.getSession(v.sessionId) : null;
  return { owner: session ? `the session "${session.title}"` : "a session", scope: { kind: "all" }, ref: null };
}

export async function purgeLookup(documentId: string): Promise<PurgeLookup> {
  const store = await db();
  const doc = await store.getDoc(documentId);
  if (doc) return { state: "exists", title: doc.title };
  const latest = await store.latestDocVersion(documentId);
  if (!latest) return { state: "none" };
  if (latest.kind === "purge") return { state: "purged", title: latest.title, by: latest.personName, at: latest.at };
  return { state: "deleted", title: latest.title, owner: (await ownerOf(latest)).owner, versions: latest.version, deletedAt: latest.at };
}

export class PurgeRefused extends Error {}

/** The words a refusal of a purged version says, for `read_doc` and `doc_history`. */
export function purgedLine(documentId: string, tombstone: Pick<DocVersionMeta, "title" | "personName" | "at">): string {
  return `document ${documentId} ("${tombstone.title}") was purged by ${tombstone.personName ?? "an Admin"} at ${tombstone.at}: none of its versions can be read`;
}

/** Purge a deleted document's versions as `person`, and record it on Audit. */
export async function purgeDocument(documentId: string, person: Actor): Promise<{ title: string; purged: number }> {
  const before = await purgeLookup(documentId);
  if (before.state === "none") throw new PurgeRefused("no document ever had that id");
  if (before.state === "exists") throw new PurgeRefused(`"${before.title}" still exists: delete it first, then purge it`);
  if (before.state === "purged") throw new PurgeRefused(`"${before.title}" was already purged`);
  const store = await db();
  const done = await store.purgeDocVersions(documentId, person);
  if (!done) throw new PurgeRefused("it changed while you were purging it: look it up again");
  const { scope, ref } = await ownerOf(done.tombstone);
  const { recordDecisionOrThrow } = await import("./approvals");
  await recordDecisionOrThrow({
    person,
    kind: "purge",
    what: `Purged the ${done.purged} version${done.purged === 1 ? "" : "s"} of the deleted document "${done.tombstone.title}" (${documentId}), last owned by ${before.owner}`,
    scope,
    on: ref,
  });
  return { title: done.tombstone.title, purged: done.purged };
}
