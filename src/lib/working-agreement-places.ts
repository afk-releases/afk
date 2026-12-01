import { listConnections } from "./store/bound/connections";
import { getProduct } from "./store/bound/products";
import { signedDocFor } from "./store/bound/docs";
import { agreementPausedAt } from "./store/bound/upstream";
import { adapterFor } from "./connections/check";
import { agreementInForce, agreementRefusal, type AgreementPlaces } from "./working-agreement";
import { writesAgreement } from "./domain/amendments";

/**
 * What the Working agreement's checks read beyond the body (AFK-2654): the
 * product's connections, and whether its tracker's tool offers a
 * confidential route, read before a store transaction so the check inside
 * it awaits nothing.
 */
export async function agreementPlacesFor(productId: string): Promise<AgreementPlaces> {
  const rows = await listConnections(productId);
  const of = (kind: "code" | "tracker" | "wiki") => rows.find((r) => r.kind === kind) ?? null;
  const code = of("code");
  const tracker = of("tracker");
  const wiki = of("wiki");
  return {
    code: code ? { tool: code.tool, place: code.place } : null,
    tracker: tracker ? { tool: tracker.tool, place: tracker.place, confidential: adapterFor(tracker.tool)?.capabilities.confidential ?? null } : null,
    wiki: wiki ? { tool: wiki.tool, place: wiki.place } : null,
  };
}

/**
 * The check a body of the ops manager's document must pass on this product,
 * ready to call synchronously: on an unmanaged product, the Working
 * agreement's (`agreementRefusal`) against its connections as they stand
 * now; nothing on a managed one.
 */
export async function agreementCheckFor(productId: string, document: string): Promise<(content: string) => string | null> {
  const product = await getProduct(productId);
  if (!writesAgreement(product, document)) return () => null;
  const places = await agreementPlacesFor(productId);
  return (content) => agreementRefusal(content, places);
}

/**
 * Whether this product's Working agreement is in force (AFK-2654):
 * accepted, and not paused by the team. Until it is, afk writes nothing in
 * the team's tools. The paused state is the product's field (AFK-2655),
 * which the issue sweep sets (AFK-2656); `opts.paused` stands in for it. A
 * managed product has none, so nothing there is ever in force.
 */
export async function workingAgreementInForce(productId: string, opts: { paused?: boolean } = {}): Promise<ReturnType<typeof agreementInForce>> {
  const product = await getProduct(productId);
  if (product?.managed !== false) return { inForce: false, why: "none" };
  const paused = opts.paused ?? (await agreementPausedAt(productId)) !== null;
  return agreementInForce(await signedDocFor(productId, "ops_manager"), paused);
}
