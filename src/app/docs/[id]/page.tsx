import { notFound, redirect } from "next/navigation";
import { listClients } from "@/lib/store/bound/clients";
import { getDoc } from "@/lib/store/bound/docs";
import { listProductNames } from "@/lib/store/bound/products";
import { docOwnerHref } from "@/lib/doc-href";

/**
 * Resolve a doc id to where the doc actually renders — the destination of
 * every `[text](doc:<id>)` link that has nowhere in-page to open
 * (Markdown.tsx). A doc: link carries only an id, and an id says nothing
 * about which of the owners holds it, so the lookup has to happen
 * somewhere; here it is server-side, like /todos/[ref], so the link lands on
 * the doc with no flash of an empty page in between. A product's or a
 * client's doc lands on its Docs, which a path names by slug (AFK-834).
 */
export default async function DocPage(props: PageProps<"/docs/[id]">) {
  const { id } = await props.params;
  // A document's History tab, or a version on it, rides along (AFK-1974), as a role page's History link asks.
  const history = (await props.searchParams).history;
  const doc = await getDoc(id);
  if (!doc) notFound();
  const slug = doc.productId
    ? (await listProductNames()).find((p) => p.id === doc.productId)?.slug
    : doc.clientId
      ? (await listClients()).find((c) => c.id === doc.clientId)?.slug
      : null;
  if ((doc.productId || doc.clientId) && !slug) notFound();
  const href = docOwnerHref(doc, slug);
  if (!href) notFound();
  redirect(typeof history === "string" && /^(all|\d+)$/.test(history) ? `${href}${href.includes("?") ? "&" : "?"}history=${history}` : href);
}
