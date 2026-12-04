/* ---------- signed documents' amendments ---------- */

/** Which signed document an amendment edits, by the role that keeps it: the Ops policy, the Security standard, the Quality register (AFK-2051), or the Balance standard (AFK-2421). */
export const AMENDED_DOCUMENTS = ["ops_manager", "security_lead", "tech_lead", "delivery_lead", "architect"] as const;

export type AmendedDocument = (typeof AMENDED_DOCUMENTS)[number];

/** An amendment in words, by the document it edits: the Inbox's subject and a trust todo's ref icon alike (AFK-11181). */
export const AMENDMENT_SUBJECT: Record<AmendedDocument, string> = {
  ops_manager: "Ops policy amendment",
  security_lead: "Security standard amendment",
  tech_lead: "Quality register amendment",
  delivery_lead: "Balance standard amendment",
  architect: "Architecture change",
};

/** The chip on an amendment, or a set, that names no earlier decision (AFK-13045): its row, its pane's head and its push. */
export const NEW_DECISION = "New decision";

/** The ops manager's amendment on an unmanaged product, whose document is its Working agreement. */
export const AGREEMENT_SUBJECT = "Working agreement amendment";

/**
 * Whether the document a role signs on this product is its Working agreement
 * (AFK-2654): the ops manager's, on a product afk doesn't manage. The one
 * place that decides it (AFK-11833), for a signed write, an amendment's
 * words and a trust todo's alike.
 */
export function writesAgreement(product: { managed?: boolean } | null | undefined, document: string): boolean {
  return document === "ops_manager" && product?.managed === false;
}
