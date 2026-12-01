import ScopedScreen from "@/components/ScopedScreen";
import { ALL_SCOPE, redirectOldScope } from "@/lib/scope-server";

/** The tab's name before the page names it in the browser (AFK-867). */
export const metadata = { title: "Inbox" };

/** Inbox at All (AFK-829); an old `?product=` link goes on to its scoped path. */
export default async function InboxPage(props: PageProps<"/inbox">) {
  await redirectOldScope("inbox", await props.searchParams);
  return <ScopedScreen page="inbox" scope={ALL_SCOPE} />;
}
