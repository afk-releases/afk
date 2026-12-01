import { notFound, redirect } from "next/navigation";
import DeploymentsView from "@/components/DeploymentsView";
import DocsView from "@/components/DocsView";
import ManagerView from "@/components/ManagerView";
import ReleasesView from "@/components/ReleasesView";
import PlanView from "@/components/PlanView";
import ScopedScreen from "@/components/ScopedScreen";
import { ROLE_JOBS } from "@/lib/domain/jobs";
import { ROLE_TAB } from "@/lib/domain/sessions";
import { SCOPED_PAGES, type ScopedPage } from "@/lib/scope";
import { productScope } from "@/lib/scope-server";
import { scopedPageMetadata } from "@/lib/tab-title-server";

export async function generateMetadata(props: PageProps<"/p/[product]/[page]">) {
  const { product, page } = await props.params;
  return scopedPageMetadata("product", product, page);
}

/**
 * A page at a product's scope (AFK-829): `/p/<slug>/<page>`. Inbox,
 * Activity and Explorations show the product's rows, and each manager is its
 * own page, on or off (AFK-832), Docs is the product's doc tree
 * (AFK-834), Plan orders its work (AFK-1185, AFK-3592), and Releases shows what it
 * releases, by place (AFK-1659), and Deployments where each place stands
 * (AFK-5512). Todos has its own route beside this one (AFK-833).
 */
export default async function ProductScopedPage(props: PageProps<"/p/[product]/[page]">) {
  const { product, page } = await props.params;
  const scope = await productScope(product);
  if ((SCOPED_PAGES as readonly string[]).includes(page)) {
    return <ScopedScreen page={page as ScopedPage} scope={scope} />;
  }
  const role = ROLE_JOBS.find((r) => ROLE_TAB[r] === page);
  if (role && scope.scope.kind === "product") {
    return <ManagerView productId={scope.scope.id} role={role} />;
  }
  // Up next on Activity replaced Backlog (AFK-3593): an old link or bookmark lands there, at the same scope.
  if (page === "backlog") redirect(`/p/${encodeURIComponent(product)}/activity`);
  // Plan replaced the Roadmap (AFK-3592): an old link or bookmark lands on it.
  if (page === "roadmap") redirect(`/p/${encodeURIComponent(product)}/plan`);
  if (page === "plan" && scope.scope.kind === "product") {
    return <PlanView productId={scope.scope.id} />;
  }
  if (page === "releases" && scope.scope.kind === "product") {
    return <ReleasesView productId={scope.scope.id} />;
  }
  if (page === "deployments" && scope.scope.kind === "product") {
    return <DeploymentsView productId={scope.scope.id} />;
  }
  if (page === "docs" && scope.scope.kind === "product") {
    return <DocsView owner={{ kind: "product", id: scope.scope.id }} />;
  }
  notFound();
}
