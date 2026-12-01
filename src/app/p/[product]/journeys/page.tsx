import JourneysView from "@/components/JourneysView";
import { productScope } from "@/lib/scope-server";
import { scopedPageMetadata } from "@/lib/tab-title-server";

export async function generateMetadata(props: PageProps<"/p/[product]/journeys">) {
  return scopedPageMetadata("product", (await props.params).product, "journeys");
}

/**
 * Journeys at a product's scope (AFK-1856): `/p/<slug>/journeys`, its
 * journeys grouped by the role each starts with. A row opens the journey's
 * own page beneath it, at a desk and on a phone alike.
 */
export default async function JourneysPage(props: PageProps<"/p/[product]/journeys">) {
  const { product } = await props.params;
  const { scope } = await productScope(product);
  if (scope.kind !== "product") return null;
  return <JourneysView key={scope.id} productId={scope.id} />;
}
