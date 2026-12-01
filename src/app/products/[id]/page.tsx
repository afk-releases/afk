import { notFound, permanentRedirect } from "next/navigation";
import { getProduct } from "@/lib/store/bound/products";
import { oldPagePath } from "@/lib/scope";

/**
 * The product page that was, with its tabs (AFK-834): each tab is a page of
 * its own at the product's scope now, and every old link redirects there
 * permanently (`oldPagePath`).
 */
export default async function ProductPage(props: PageProps<"/products/[id]">) {
  const { id } = await props.params;
  const product = await getProduct(id);
  if (!product) notFound();
  permanentRedirect(oldPagePath("product", product.slug, await props.searchParams));
}
