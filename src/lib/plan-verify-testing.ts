import { createPlanVerification, endPlanVerification } from "./store/bound/plan-verifications";
import { planDraftOf, type PlanDraft } from "./plan-verify";

/**
 * A plan Verify's pass on a draft as it stands (AFK-1750), for a test whose
 * subject is what make_plan does once it is let through, not the gate.
 */
export async function passPlanDraft(productId: string, explorationSessionId: string, draft: PlanDraft): Promise<void> {
  const read = (await planDraftOf(draft))!;
  const v = await createPlanVerification({
    productId,
    explorationSessionId,
    docId: "docId" in draft ? draft.docId : null,
    designId: "designId" in draft ? draft.designId : null,
    contentKey: read.contentKey,
    round: 1,
    context: "",
    rulings: [],
  });
  await endPlanVerification(v.id, "passed", [], null);
}
