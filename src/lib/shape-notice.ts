import { signedDocFor } from "./store/bound/docs";
import { log } from "./log";
import type { Verification } from "./domain/chrome-status";
import type { Product } from "./domain/products";
import { liftingRuling, shapeGateUnmet, shapeOfRound, type RelationshipStanding, type ShapeGate } from "./shape-gate";

/**
 * What a Do hears of the shape gate when it asks for its Verify (AFK-7110),
 * beside the round it parks on, rather than from a send-back hours later.
 * It refuses nothing: the round opens and reads the rest of the change while
 * a person's Accept is pending. The gate itself, and the refusal of a pass,
 * stay `shape-gate.ts`'s; this only reads its exports.
 *
 * - **Only where the gate binds.** The architect off or its Architecture
 *   unaccepted, nothing is read, so such a product pays no git read.
 * - **Nothing where it is met, or a person's ruling lifts it.**
 * - **Nothing where the change can't be read**, which is logged: the round's
 *   brief reads it again and says so.
 */

function relationshipWords(s: RelationshipStanding): string {
  const r = s.relationship;
  const what = `touches what this product gives ${r.consumerName} (${r.kind}: ${r.crosses})`;
  switch (s.state) {
    case "none":
      return `${what}, with no consultation recorded for this todo and branch`;
    case "owing":
      return `${what}, whose consultation ${s.consultation} still waits on ${(s.owing ?? []).join(", ")}`;
    case "objected":
      return `${what}, whose consultation ${s.consultation} has an objection`;
    case "agreed":
      return `${what}, whose consultation ${s.consultation} agreed`;
  }
}

/** The notice for an unmet gate, in the Do's words; null where the gate is met or off. */
export function shapeNoticeWords(round: number, g: ShapeGate): string | null {
  if (!shapeGateUnmet(g)) return null;
  const lines = [
    ...g.undrawn.map((k) => `adds ${k}, which neither the accepted Architecture nor its Architecture reference cites`),
    ...g.stillDrawn.map((k) => `removes ${k}, which the accepted Architecture or its Architecture reference still cites`),
    ...g.relationships.filter((s) => s.state !== "agreed").map(relationshipWords),
  ];
  return `The shape gate is unmet, so round ${round} can't pass this change yet: it ${lines.join("; ")}. The round still opens and reads the rest of the change. Before this turn ends, ask your architect (ask_questions, kind architecture) to draft the Architecture amendment for each key, which a person accepts, or to consult with this todo and branch on each relationship: the Verify reads the gate again when it records, so an amendment accepted meanwhile counts.`;
}

/** The notice over a round's head, or null where the gate doesn't bind, is met, or a person's ruling lifts it. */
export async function shapeNotice(
  product: Pick<Product, "id" | "rolesOn">,
  v: Pick<Verification, "productId" | "todoId" | "repoName" | "branch" | "headSha" | "round" | "rulings">,
  earlier: readonly Pick<Verification, "findings">[],
): Promise<string | null> {
  if (!product.rolesOn.includes("architect")) return null;
  if (!(await signedDocFor(product.id, "architect"))?.acceptedAt) return null;
  if (liftingRuling(v.rulings, earlier)) return null;
  try {
    const read = await shapeOfRound(v);
    return read ? shapeNoticeWords(v.round, read.gate) : null;
  } catch (e) {
    log.warn("verify", `the shape gate couldn't be read for round ${v.round} at ${v.headSha.slice(0, 7)}, so its Do hears no notice: ${(e as Error).message.slice(0, 300)}`);
    return null;
  }
}
