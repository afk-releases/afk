import JourneyView from "@/components/JourneyView";
import { productScope } from "@/lib/scope-server";
import { journeyMetadata } from "@/lib/tab-title-server";

/** Its tab is the journey's, ref and title (AFK-867). */
export async function generateMetadata(props: PageProps<"/p/[product]/journeys/[ref]">) {
  const { product, ref } = await props.params;
  return journeyMetadata(ref, product);
}

/**
 * A journey's page (AFK-1856): `/p/<slug>/journeys/<ref>`, a drill-in from
 * Journeys whose back reads ‹ Journeys, and where a journey's ref opens.
 */
export default async function JourneyPage(props: PageProps<"/p/[product]/journeys/[ref]">) {
  const { product, ref } = await props.params;
  const { scope } = await productScope(product);
  if (scope.kind !== "product") return null;
  return <JourneyView key={`${scope.id}:${ref}`} productId={scope.id} productSlug={scope.slug} refId={ref.toUpperCase()} />;
}
