import { headers } from "next/headers";
import { redirect } from "next/navigation";
import NotAtScope from "@/components/NotAtScope";
import RefusedPage, { GuestRefusedPage } from "@/components/RefusedPage";
import { sightFrom } from "@/lib/access";
import type { RoleScope } from "@/lib/domain/jobs";
import { guestClientOf, guestRefusal, guestTitle, refusedHeader, isManagerPage, reachedLead, reachedPages, refusalLine, sidebarLabel, underLine, underPages } from "@/lib/refused-page";
import { decide } from "@/lib/route-manifest";
import { ALL, pageHref, type Scope } from "@/lib/scope";
import { clientOfProduct, homeOf, scopeOfThing } from "@/lib/scope-of";
import { guestAt, onlyAtProducts, onlyGuest, roleIn, type Need, type Sight } from "@/lib/sight";
import type { ReachRole } from "@/lib/domain/delivery-chains";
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
  // A Guest and nothing more (AFK-14304): one page for anything past their seat, worded from the address alone, before anything is looked up.
  if (onlyGuest(sight)) return <GuestRefused path={path} sight={sight} />;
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
  const refusal: Refusal = { sight, header, need: decision.need ?? "read", at, role, scope };
  return <RefusedPage title={header.title} parent={header.parent} {...((await underWords(refusal)) ?? roleWords(refusal))} />;
}

/**
 * A Guest's refused page (AFK-14304): titled from the address alone, it
 * reads the same whether or not what it names exists, names no person, and
 * leads back to their Inbox at the Guest client the address names, or their
 * first. Nothing past the address and their own seat is read.
 */
async function GuestRefused({ path, sight }: { path: string; sight: Sight }) {
  const client = guestClientOf(path, (await listClients()).filter((c) => guestAt(sight).includes(c.id)));
  const title = guestTitle(path);
  const words = guestRefusal(title, client?.name ?? "this AFK");
  const inbox = client ? pageHref("inbox", { kind: "client", id: client.id, slug: client.slug, name: client.name }) : "/";
  return <GuestRefusedPage title={title} {...words} inbox={inbox} />;
}

/** What the refused page is worked out from: who asks, the page, what it needed and where, and the role they hold there with its scope named. */
type Refusal = {
  sight: Sight;
  header: ReturnType<typeof refusedHeader>;
  need: Need;
  at: RoleScope | null;
  role: ReachRole | null;
  scope: { scope: Scope; managed: boolean } | null;
};

/** The words for a role at the scope, or for none: which role the page needs there, and the pages they reach. */
function roleWords({ header, need, at, role, scope }: Refusal): { line: string; lead: string | null; links: { href: string; label: string }[] } {
  if (!scope) return { line: refusalLine(header.title, need, at ?? { kind: "all" }, null, null), lead: null, links: [] };
  return {
    line: refusalLine(header.title, need, at ?? { kind: "all" }, scope.scope.kind !== "all" ? scope.scope.name : null, role),
    lead: reachedLead(scope.scope),
    links: reachedPages(scope.scope, scope.managed, role, header.page).map((page) => ({ href: pageHref(page, scope.scope), label: sidebarLabel(page) })),
  };
}

/**
 * The words for a person whose roles are only at this client's products
 * (AFK-14294, UX manager AFK-14301): who the page is for at the client, and
 * the two pages they open there, Inbox and Teams. Null for anyone else.
 */
async function underWords({ sight, header, need, at, role }: Refusal): Promise<{ line: string; lead: string; links: { href: string; label: string }[] } | null> {
  if (role || at?.kind !== "client") return null;
  const client = await named(at);
  const products = (await listProductNames()).filter((p) => p.clientId === at.id).map((p) => p.id);
  if (client?.scope.kind !== "client" || !onlyAtProducts(sight, at.id, products)) return null;
  const scope = client.scope;
  return { line: underLine(header.title, need, scope.name), lead: reachedLead(scope), links: underPages(header.page).map((page) => ({ href: pageHref(page, scope), label: sidebarLabel(page) })) };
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
