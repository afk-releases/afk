import { notFound, redirect } from "next/navigation";
import DocsView from "@/components/DocsView";
import NotAtScope from "@/components/NotAtScope";
import DeploymentsAcross from "@/components/DeploymentsAcross";
import ReleasesAcross from "@/components/ReleasesAcross";
import ScopedScreen from "@/components/ScopedScreen";
import { MANAGER_PAGES, SCOPED_PAGES, type ManagerPage, type ScopedPage } from "@/lib/scope";
import { clientScope } from "@/lib/scope-server";
import { scopedPageMetadata } from "@/lib/tab-title-server";

export async function generateMetadata(props: PageProps<"/c/[client]/[page]">) {
  const { client, page } = await props.params;
  return scopedPageMetadata("client", client, page);
}

/**
 * A page at a client's scope (AFK-829): `/c/<slug>/<page>`. Inbox,
 * Activity and Explorations show the client's live products; Todos and the
 * managers are per product, so they say so and list the client's; Docs is the
 * client's own documents (AFK-834); Releases (AFK-1662) and Deployments
 * (AFK-5512) are a row per product.
 */
export default async function ClientScopedPage(props: PageProps<"/c/[client]/[page]">) {
  const { client, page } = await props.params;
  const scope = await clientScope(client);
  if ((SCOPED_PAGES as readonly string[]).includes(page)) {
    return <ScopedScreen page={page as ScopedPage} scope={scope} />;
  }
  if (page === "releases" && scope.scope.kind === "client") {
    return <ReleasesAcross scope={scope.scope} />;
  }
  if (page === "deployments" && scope.scope.kind === "client") {
    return <DeploymentsAcross scope={scope.scope} />;
  }
  // Up next on Activity replaced Backlog (AFK-3593), at the same scope.
  if (page === "backlog") redirect(`/c/${encodeURIComponent(client)}/activity`);
  // Plan replaced the Roadmap (AFK-3592).
  if (page === "roadmap") redirect(`/c/${encodeURIComponent(client)}/plan`);
  if (page === "todos" || page === "journeys" || page === "plan" || (MANAGER_PAGES as readonly string[]).includes(page)) {
    return <NotAtScope page={page as "todos" | "journeys" | "plan" | ManagerPage} scope={scope.scope} />;
  }
  if (page === "docs" && scope.scope.kind === "client") {
    return <DocsView owner={{ kind: "client", id: scope.scope.id }} />;
  }
  notFound();
}
