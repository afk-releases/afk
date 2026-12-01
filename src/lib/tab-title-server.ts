import type { Metadata } from "next";
import { getJourney } from "./store/bound/journeys";
import { getTodo, listProductNames } from "./store/bound/products";
import { getSession } from "./store/bound/sessions";
import type { SidebarPage } from "./scope";
import { clientScope, productScope } from "./scope-server";
import { whereFor } from "./session-where";
import { PAGE_TITLE, refTitle, scopeName, tabTitle } from "./tab-title";

/**
 * The tab's name as the server knows it (AFK-867), so a reload paints the
 * page's name rather than "afk" while the browser catches up. The browser's
 * `TabTitle` takes over from there, with what only it knows: a selection in
 * place, the Inbox's count.
 */

/** A page at a client's or a product's path; its Overview is named by it. */
export async function scopedPageMetadata(owner: "client" | "product", slug: string, page?: string): Promise<Metadata> {
  const { scope } = owner === "client" ? await clientScope(slug) : await productScope(slug);
  const name = page ? (PAGE_TITLE as Partial<Record<string, string>>)[page as SidebarPage] : scopeName(scope);
  return { title: tabTitle({ name, scope: scopeName(scope) }) };
}

/**
 * A todo by its ref and title, as it reads selected or on its own page. On a
 * product's path (`/p/<slug>/todos/<ref>`), only a todo of that product: the
 * gate checked the product, not the ref (AFK-1156).
 */
export async function todoMetadata(ref: string, productSlug?: string): Promise<Metadata> {
  const todo = await getTodo(ref);
  if (!todo) return {};
  if (productSlug !== undefined) {
    const product = (await listProductNames()).find((p) => p.id === todo.productId);
    if (product?.slug !== productSlug) return {};
  }
  return { title: refTitle(todo.ref, todo.title) };
}

/** A journey by its ref and title, on its product's path alone (AFK-1856). */
export async function journeyMetadata(ref: string, productSlug: string): Promise<Metadata> {
  const journey = await getJourney(ref);
  if (!journey) return {};
  const product = (await listProductNames()).find((p) => p.id === journey.productId);
  if (product?.slug !== productSlug) return {};
  return { title: refTitle(journey.ref, journey.title) };
}

/** A session as its page's header reads, ref first: a Do by its todo. */
export async function sessionMetadata(id: string): Promise<Metadata> {
  const session = await getSession(id);
  if (!session) return {};
  if (session.altitude !== "todo") return { title: refTitle(session.ref, session.title) };
  const where = await whereFor(session);
  return { title: refTitle(where.ref, where.title !== "unknown" ? where.title : session.title) };
}
