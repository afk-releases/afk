import ScopedScreen from "@/components/ScopedScreen";
import { ALL_SCOPE, redirectOldScope } from "@/lib/scope-server";

/** The tab's name before the page names it in the browser (AFK-867). */
export const metadata = { title: "Spend" };

/**
 * Spend at All (AFK-830), per account as `?account=` picks it; an old
 * `?product=` link goes on to its scoped path.
 */
export default async function SpendPage(props: PageProps<"/spend">) {
  await redirectOldScope("spend", await props.searchParams);
  return <ScopedScreen page="spend" scope={ALL_SCOPE} />;
}
