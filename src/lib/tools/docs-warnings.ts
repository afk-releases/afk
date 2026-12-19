import { existingDocIds } from "../store/bound/docs";
import { getProduct } from "../store/bound/products";
import type { Doc, DocMeta } from "../domain/documents";
import { DOC_SPLIT_AT, POLICY_TITLE_KEYS, policyWarning } from "../policies";
import { docLinkIds, linkWarningFor } from "../doc-lint";
import { evidenceWarning } from "../rule-text";

/** The warnings a document write hands back beside what it wrote, moved out of `docs.ts` (AFK-14555). */

/**
 * A policy, known by its title whoever owns it, is never warned by its size
 * (AFK-3345): a stated cap became the thing managed. It is warned where a
 * section a session reads by part no longer returns in one read_doc, or a
 * policy with no shape doesn't, and where a `<repo>:` prefix names no repo of
 * its product (`policyWarning`). No warning names a number.
 */
export async function sizeWarning(doc: Doc): Promise<{ warning?: string }> {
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
export function evidenceWarningOf(before: string, doc: Doc): { evidenceWarning?: string } {
  if (doc.todoId || doc.sessionId || !POLICY_TITLE_KEYS.includes(doc.title.toLowerCase())) return {};
  const warning = evidenceWarning(before, doc.content);
  return warning ? { evidenceWarning: warning } : {};
}

/**
 * A `doc:` link to no document (AFK-1973), at any altitude: nothing else
 * notices one, since a link target is plain text. Warned, as sizeWarning is.
 */
export async function linkWarning(doc: Doc): Promise<{ linkWarning?: string }> {
  const ids = docLinkIds(doc.content);
  const found = await existingDocIds(ids);
  return linkWarningFor(ids.filter((id) => !found.has(id)));
}

/**
 * A document in a product's or a client's tree carries a description
 * (AFK-1970): create_doc writes one without, and says so rather than
 * refusing, as `sizeWarning` does.
 */
export function descriptionWarning(doc: DocMeta): { descriptionWarning?: string } {
  if (doc.description !== "" || doc.roleJob || !(doc.productId || doc.clientId)) return {};
  return {
    descriptionWarning:
      "This document is in a tree and has no description. Every tree document carries one line on what it covers, which list_docs and the Docs tree show beside its title: add it with update_doc's description.",
  };
}
