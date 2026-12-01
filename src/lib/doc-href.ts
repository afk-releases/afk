import type { DocMeta } from "./domain/documents";

/**
 * The page a doc lives on, as a ?doc= deep link into its owner's view. Every
 * owner's view reads ?doc= — Docs at a product's or a client's scope, a
 * todo's own page through its attachment list, a session's page in the
 * transcript's place — so the link always resolves.
 *
 * A product's or a client's doc is on its Docs (AFK-834), at
 * `/p/<slug>/docs` or `/c/<slug>/docs`, which a path names by slug — and a
 * document carries only its owner's id. So the caller passes the owner's
 * slug where it has it (the server always does); without one, the link goes
 * to `/docs/<id>`, the resolver that looks the slug up, and lands in the
 * same place a redirect later.
 */
export function docOwnerHref(doc: DocMeta, ownerSlug?: string | null): string | null {
  const q = `?doc=${encodeURIComponent(doc.id)}`;
  if (doc.productId || doc.clientId) {
    if (!ownerSlug) return `/docs/${encodeURIComponent(doc.id)}`;
    return `/${doc.productId ? "p" : "c"}/${encodeURIComponent(ownerSlug)}/docs${q}`;
  }
  // A todo's own page (AFK-833), which reads ?doc=, so the attachment arrives
  // expanded rather than a click away behind a collapsed list.
  if (doc.todoId) return `/todos/${encodeURIComponent(doc.todoId)}${q}`;
  // An exploration has no page either (AFK-148), and the document names only
  // its session — not the product or client that session runs on.
  // /sessions/<id> is the session's own page (AFK-831), which reads ?doc= and
  // opens the document where the transcript was (AFK-156).
  if (doc.sessionId) return `/sessions/${encodeURIComponent(doc.sessionId)}${q}`;
  return null;
}
