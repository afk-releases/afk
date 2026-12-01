import { headers } from "next/headers";
import { redirect } from "next/navigation";
import NotAtScope from "@/components/NotAtScope";
import RefusedPage from "@/components/RefusedPage";
import { sightFrom } from "@/lib/access";
import type { RoleScope } from "@/lib/domain/jobs";
import { refusedHeader, isManagerPage, reachedLead, reachedPages, refusalLine, sidebarLabel } from "@/lib/refused-page";
import { decide } from "@/lib/route-manifest";
import { ALL, pageHref, type Scope } from "@/lib/scope";
import { clientOfProduct, homeOf, scopeOfThing } from "@/lib/scope-of";
import { roleIn } from "@/lib/sight";
import { listClients } from "@/lib/store/bound/clients";
import { listProductNames } from "@/lib/store/bound/products";
import { tabTitle } from "@/lib/tab-title";

export const dynamic = "force-dynamic";

/** The address asked for, from the segments the proxy put under `/refused`. */
function askedFor(path: string[] | undefined): string {
  return `/${(path ?? []).map(encodeURIComponent).join("/")}`;
}

export async function generateMetadata(props: PageProps<"/refused/[[...path]]">) {
  // The page's name alone: the tab names no scope a refused person may not see.
  return { title: tabTitle({ name: refusedHeader(askedFor((await props.params).path)).title }) };
}

/**
 * A page the person's role doesn't reach (AFK-5740), which the proxy
 * rewrites here with status 403, at the address they asked for. It decides
 * that address again as the proxy did, for the sight the proxy handed on,
 * and words why: anyone it now passes goes on to the page itself.
 */
export default async function Refused(props: PageProps<"/refused/[[...path]]">) {
  const path = askedFor((await props.params).path);
  const sight = sightFrom(await headers());
  const decision = await decide("GET", new URL(path, "http://afk.invalid"), sight, {
    scopeOf: scopeOfThing,
    home: homeOf,
    clientOf: clientOfProduct,
  });
  if (decision.ok === true) redirect(path);
  if (decision.ok === "redirect") redirect(decision.to);
  const header = refusedHeader(path);
  const at = decision.at ?? null;
  const role = at ? roleIn(sight, at) : null;
  const scope = role && at ? await named(at) : null;
  // A manager's page exists only at a product: where no role opens it, it says what NotAtScope says.
  if (scope && scope.scope.kind !== "product" && isManagerPage(header.page)) {
    return (
      <div data-refused className="h-full">
        <NotAtScope page={header.page} scope={scope.scope} />
      </div>
    );
  }
  return (
    <RefusedPage
      title={header.title}
      parent={header.parent}
      line={refusalLine(header.title, decision.need ?? "read", at ?? { kind: "all" }, scope && scope.scope.kind !== "all" ? scope.scope.name : null, scope ? role : null)}
      lead={scope ? reachedLead(scope.scope) : null}
      links={scope ? reachedPages(scope.scope, scope.managed, role, header.page).map((page) => ({ href: pageHref(page, scope.scope), label: sidebarLabel(page) })) : []}
    />
  );
}

/** A role's scope with its names, as the switcher shows it, and whether a product is one afk manages. */
async function named(at: RoleScope): Promise<{ scope: Scope; managed: boolean } | null> {
  if (at.kind === "all") return { scope: ALL, managed: true };
  const clients = await listClients();
  if (at.kind === "client") {
    const client = clients.find((c) => c.id === at.id);
    return client ? { scope: { kind: "client", id: client.id, slug: client.slug, name: client.name }, managed: true } : null;
  }
  const product = (await listProductNames()).find((p) => p.id === at.id);
  if (!product) return null;
  const client = clients.find((c) => c.id === product.clientId);
  return {
    scope: { kind: "product", id: product.id, slug: product.slug, name: product.name, clientId: product.clientId, clientName: client?.name ?? "" },
    managed: product.managed !== false,
  };
}
