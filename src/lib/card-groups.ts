import type { ApproverGroup } from "./domain/delivery-chains";
import { DECLARED_TOOL_CARD, DELIVERY_TOOL, OPS_POLICY_TOOL, REPO_GUARDS_CARD } from "./transcript";

/**
 * Which approver group a card waits on (AFK-1041, ADR 0079), pure so a
 * card in the browser and the gate on the server read one rule. Every
 * delivery card (a delivery the Ops policy reserves to people, or a target
 * declared, changed or removed) and a declared tool's card on prd are
 * Production approvers'; a repo's loosened guards, which guard landing, are
 * Guardrail approvers' (AFK-2003); a signed policy's change is Policy
 * approvers'.
 * Any other card is answered by whoever steers the session.
 */

/** Whether a delivery target's or a tool step's name is prd. */
export function isProductionStep(name: string | null | undefined): boolean {
  return !!name && /(^|[-_.])(prd|prod|production)($|[-_.])/i.test(name);
}

/** The approver group a card waits on, from its tool and proposal; null for a card anyone who steers answers. */
export function groupOfCard(tool: string | null | undefined, proposal?: unknown): ApproverGroup | null {
  if (tool === DELIVERY_TOOL) return "production";
  if (tool === REPO_GUARDS_CARD) return "guardrail";
  if (tool === OPS_POLICY_TOOL) return "policy";
  if (tool === DECLARED_TOOL_CARD) {
    const p = (proposal ?? {}) as { kind?: unknown; step?: unknown; spec?: { steps?: { step?: unknown }[] } | null };
    if (p.kind === "call") return isProductionStep(typeof p.step === "string" ? p.step : null) ? "production" : null;
    const steps = p.spec?.steps ?? [];
    return steps.some((s) => isProductionStep(typeof s.step === "string" ? s.step : null)) ? "production" : null;
  }
  return null;
}


/**
 * Whether a card is the one Delivery-tool item Proof session may accept or
 * decline (AFK-11839; trusts AFK-11853 and AFK-11856, the Security
 * standard's *Staging, promotion and rollback*): a repo's *Pull requests*
 * item, which sets how a repo lands through its own pull requests. The
 * answer routes refuse it every other card by this before anything is
 * recorded; whether this one is a fixture repo's is `proofSessionMayVote`'s,
 * in `approvals.ts`.
 */
export function isProofSessionItem(tool: string | null | undefined, proposal?: unknown): boolean {
  return tool === DELIVERY_TOOL && (proposal as { kind?: unknown } | null | undefined)?.kind === "pull-requests";
}
