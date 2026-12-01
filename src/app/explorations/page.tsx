import ScopedScreen from "@/components/ScopedScreen";
import { ALL_SCOPE, redirectOldScope } from "@/lib/scope-server";

/** The tab's name before the page names it in the browser (AFK-867). */
export const metadata = { title: "Explorations" };

/** Explorations at All (AFK-829); an old `?product=` link goes on to its scoped path. */
export default async function ExplorationsPage(props: PageProps<"/explorations">) {
  await redirectOldScope("explorations", await props.searchParams);
  return <ScopedScreen page="explorations" scope={ALL_SCOPE} />;
}
