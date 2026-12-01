import { getDesign } from "./store/bound/designs";
import { getTodo } from "./store/bound/products";
import type { DesignMeta } from "./designs";

/**
 * Whether a session may draw a proposal on this design (AFK-1951): its own
 * draft, which `propose` then moves into the product's tree, or a design in
 * this product's tree or on one of its todos. Null where it may not. One
 * decider for `propose` and for a question that names the proposal by its
 * design before it is proposed (AFK-3500).
 */
export async function proposalDesign(designId: string, productId: string, sessionId: string): Promise<{ design: DesignMeta; ownDraft: boolean } | null> {
  const design = await getDesign(designId);
  if (!design) return null;
  const ownDraft = design.sessionId === sessionId && !design.plan;
  const here = design.productId === productId || (!!design.todoId && (await getTodo(design.todoId))?.productId === productId);
  return ownDraft || here ? { design, ownDraft } : null;
}
