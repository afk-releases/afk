/**
 * A command card's place, as a person's terminal carries it (AFK-6420): the
 * product, and the repo or none for the product's workspace. POST
 * /api/terminal stamps it on a terminal it opens at a product, and the card
 * reads it to find the terminal already open at its own place.
 */
export function placeOf(productId: string, repo: string | null): string {
  return `${productId}/${repo ?? ""}`;
}
