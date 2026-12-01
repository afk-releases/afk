import type { Product } from "../domain/products";
import { listClientCredentials, listCredentials } from "../store/bound/credentials";

/** The variables a product's sessions are handed: its own credentials' and its client's. */
export async function credentialVariables(product: Product): Promise<Set<string>> {
  return new Set([...(await listCredentials(product.id)), ...(await listClientCredentials(product.clientId))].map((c) => c.envVar));
}
