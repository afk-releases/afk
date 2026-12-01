import { z } from "zod";
import { getProduct, listProducts } from "../store/bound/products";
import { readableRelationships } from "../relationships";
import { releaseRefWords } from "../contract-words";
import { callerFor, readableProducts } from "../reach";
import { defTool, type HarnessTool } from "../harness-tool";

/**
 * `read_relationships` (AFK-2428): what products of a client give each
 * other, served to every job. A session reads a relationship only where its
 * reach reads both ends (`relationships.ts`).
 */
export function relationshipTools(opts: { productId: string; sessionId: string }): HarnessTool[] {
  return [
    defTool(
      "read_relationships",
      "What products give each other: each relationship recorded between two products of one client, by provider and consumer, with the kind (api, data, hosting, access or other), what crosses, the contract, the evidence (path globs in the provider's repos whose change touches it), the roles consulted on it, and who accepted it when; where the provider is a product another team runs, which ref counts as its release, the consumer's pin, the newest release afk read in its mirror and whether it is past the pin, and what the consumer's architect said of it (note_release). Only an accepted Architecture change records or removes one. Without `product` it reads this product's; with it, that product's, where your reach reads it. A relationship shows only where your reach covers both products. It writes nothing.",
      { product: z.string().min(1).max(200).optional().describe("A product's id or name, where not this one") },
      async ({ product }) => {
        const caller = await callerFor(opts.sessionId, opts.productId);
        let target = opts.productId;
        if (product) {
          const wanted = product.trim();
          const readable = readableProducts(caller);
          const named = (p: { name: string; slug: string }) => p.name.toLowerCase() === wanted.toLowerCase() || p.slug === wanted.toLowerCase();
          // A name is matched among the products this session reads first, so another client's product of the same name never shadows its own.
          const found = (await getProduct(wanted)) ?? (await listProducts()).filter(named).find((p) => !readable || readable.includes(p.id));
          // One outside reach is refused as an unknown one is, so a name never confirms another client's product.
          if (!found || (readable && !readable.includes(found.id))) throw new Error(`no product ${JSON.stringify(wanted)} — list_products gives each product's id and name`);
          target = found.id;
        }
        const rows = await readableRelationships(caller, [target]);
        return JSON.stringify({
          relationships: rows.map((r) => ({
            provider: r.provider.name,
            consumer: r.consumer.name,
            kind: r.kind,
            crosses: r.crosses,
            ...(r.contract ? { contract: r.contract } : {}),
            evidence: r.evidence,
            roles: r.roles,
            recordedBy: r.recordedBy === r.providerId ? "provider" : "consumer",
            acceptedAt: r.acceptedAt,
            ...(r.acceptedBy ? { acceptedBy: r.acceptedBy.name } : {}),
            ...(r.release
              ? {
                  release: releaseRefWords(r.release, r.contract),
                  ...(r.pin ? { pin: r.pin.release } : {}),
                  ...(r.watch ? { newest: r.watch.newest, newestAt: r.watch.newestAt, pastPin: r.watch.past } : {}),
                  ...(r.releaseRead ? { read: { release: r.releaseRead.release, finding: r.releaseRead.finding } } : {}),
                }
              : {}),
          })),
        });
      },
    ),
  ];
}
