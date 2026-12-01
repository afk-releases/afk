import ScopedScreen from "@/components/ScopedScreen";
import { ALL_SCOPE, redirectOldScope } from "@/lib/scope-server";

/** The tab's name before the page names it in the browser (AFK-867). */
export const metadata = { title: "Metrics" };

/** Metrics at All (AFK-830); an old `?product=` link goes on to its scoped path. */
export default async function MetricsPage(props: PageProps<"/metrics">) {
  await redirectOldScope("metrics", await props.searchParams);
  return <ScopedScreen page="metrics" scope={ALL_SCOPE} />;
}
