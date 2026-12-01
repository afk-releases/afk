import { openFirstDraftFor } from "./store/bound/amendments";
import { getTodo } from "./store/bound/products";
import { type AmendedDocument } from "./domain/amendments";
import { type PolicyAmendment } from "./domain/policy-amendments";
import { type Todo } from "./domain/todos";

/**
 * The first draft of this document waiting on an open trust todo (AFK-3547):
 * that trust todo's, whatever its answer so far, since a declined one is
 * redrawn on it. While one is, no second first draft is filed and the
 * role's drafting wakes don't fire. Apart from `amendments.ts`, so the
 * roles' wakes read it without loading the drafting (AFK-8853).
 */
export async function openFirstDraft(productId: string, document: AmendedDocument): Promise<{ trust: Todo; amendment: PolicyAmendment } | null> {
  const amendment = await openFirstDraftFor(productId, document);
  const trust = amendment ? await getTodo(amendment.trustTodoId) : null;
  return amendment && trust ? { trust, amendment } : null;
}
