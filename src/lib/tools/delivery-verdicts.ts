import { z } from "zod";
import { GUARDRAIL_VERDICTS } from "../domain/delivery-chains";
import { defTool, type HarnessTool } from "../harness-tool";
import { giveDeliveryVerdict } from "../delivery/verdict-holds";
import { getDeliveryVerdict, listDeliveryVerdicts, openDeliveryVerdicts } from "../store/bound/delivery-verdicts";
import { getDelivery } from "../store/bound/deliveries";

/** Whose verdict a role gives: the Security lead's under its Security standard, the ops manager's under its Ops policy. */
type Judge = "security_lead" | "ops_manager";

const DOCUMENT: Record<Judge, string> = { security_lead: "Security standard", ops_manager: "Ops policy" };

/**
 * A role's share of delivery verdicts (AFK-9443, part 6 of AFK-9415's plan):
 * what a delivery's change set waits on in place of the user's card, read
 * and judged as a held guarded file is (`recommend_guardrail`'s shape).
 */
export function deliveryVerdictTools(productId: string, sessionId: string, judge: Judge): HarnessTool[] {
  const doc = DOCUMENT[judge];
  return [
    defTool(
      "read_delivery_verdicts",
      `Read the deliveries on this product whose change sets wait on your verdict under its ${doc}, in place of the user's card: on an \`ask-data\` line what staging didn't prove, and on an \`ask-security\` line every change. Each with its id, target, version, the evaluated delivery that asked and its asker (\`askerJob\`, \`askerSessionId\`, never its judge), the lines you judge, the verdict with its rule and why where given, the trust todo a widen waits on, and the outcome. \`id\` reads one, with the whole change set of the delivery that asked; otherwise your open ones, and \`settled\` adds the last twenty.`,
      {
        id: z.string().optional().describe("One verdict, by id"),
        settled: z.boolean().optional().describe("Add the last twenty settled"),
      },
      async ({ id, settled }) => {
        if (id) {
          const v = await getDeliveryVerdict(id);
          if (!v || v.productId !== productId || v.judge !== judge) throw new Error(`no delivery verdict ${id} of yours on this product`);
          const d = await getDelivery(v.deliveryId);
          return JSON.stringify({ ...v, changeSet: d?.changeText ?? null, deliveryState: d?.state ?? null });
        }
        const open = (await openDeliveryVerdicts(productId)).filter((v) => v.judge === judge);
        const done = settled ? (await listDeliveryVerdicts(productId, 60)).filter((v) => v.judge === judge && v.outcome && v.outcome !== "superseded").slice(0, 20) : [];
        return JSON.stringify({ open, ...(settled ? { settled: done } : {}) });
      },
    ),
    defTool(
      "judge_delivery",
      `Give your verdict on a delivery's change set, under this product's ${doc}. It is final: \`approve\` lets its asker deliver it (afk confirms its own promotion at once; a session is told to confirm again), and where it deletes something that holds data the user's card follows; \`decline\` refuses the delivery and tells its asker your rule and why. \`widen\` is for a change that is wanted and that the ${doc} doesn't accept yet: file one amendment to the ${doc} with file_trust first, worded as the rule every change of that kind will meet, its body naming this delivery, and pass the trust todo as \`trust\`; the delivery waits on the user's answer, comes back to you on Accept, and is declined on Decline. \`rule\` is the section of the ${doc} behind the verdict. Refused from the session that asked for the delivery.`,
      {
        id: z.string().min(1).describe("The verdict's id, from read_delivery_verdicts"),
        verdict: z.enum(GUARDRAIL_VERDICTS),
        rule: z.string().min(1).max(200).describe(`The section of the ${doc} behind it`),
        why: z.string().min(1).max(2000).describe("Why, in a sentence or three: what the change set does, and why the rule allows or refuses it. A refused asker reads it"),
        trust: z.string().min(1).max(40).optional().describe(`For widen only: the trust todo's ref, with your amendment to the ${doc}`),
      },
      async ({ id, verdict, rule, why, trust }) => JSON.stringify(await giveDeliveryVerdict(productId, judge, sessionId, id, { verdict, rule, why, trust })),
    ),
  ];
}
