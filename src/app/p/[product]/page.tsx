import ProductView from "@/components/ProductView";
import { productScope } from "@/lib/scope-server";
import { scopedPageMetadata } from "@/lib/tab-title-server";

export async function generateMetadata(props: PageProps<"/p/[product]">) {
  return scopedPageMetadata("product", (await props.params).product);
}

/** A product's Overview (AFK-834): its dashboard (AFK-981), what it is, with its run control in the header. */
export default async function ProductOverview(props: PageProps<"/p/[product]">) {
  const { product } = await props.params;
  const { scope } = await productScope(product);
  return scope.kind === "product" ? <ProductView scope={scope} /> : null;
}
