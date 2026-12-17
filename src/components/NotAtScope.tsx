import Link from "next/link";
import { Briefcase, Package } from "lucide-react";
import PageHeader from "./PageHeader";
import { listClients } from "@/lib/store/bound/clients";
import { listProductNames } from "@/lib/store/bound/products";
import { MANAGER_LABEL, pageHref, type ManagerPage, type Scope } from "@/lib/scope";

/**
 * A page that does not exist at the scope you switched to (AFK-829): Todos,
 * Journeys (AFK-1856), Plan (AFK-1185, AFK-3592) and the managers below product
 * scope, and Docs at All. It keeps you on the
 * page and says why, listing where you can go — the user's call, over
 * landing on Overview, so switching never throws away where you were.
 */
export default async function NotAtScope({
  page,
  scope,
}: {
  page: "todos" | "journeys" | "docs" | "plan" | ManagerPage;
  scope: Scope;
}) {
  const [clients, products] = await Promise.all([listClients(), listProductNames()]);
  const live = products.filter((p) => p.status === "active");
  const shown = scope.kind === "client" ? clients.filter((c) => c.id === scope.id) : clients;
  const title = page === "todos" ? "Todos" : page === "journeys" ? "Journeys" : page === "docs" ? "Docs" : page === "plan" ? "Plan" : MANAGER_LABEL[page];
  // "The UX manager", "the tech lead": a role named mid-sentence.
  const role = (m: ManagerPage) => MANAGER_LABEL[m].replace(/^(\w)(\w)/, (_, a: string, b: string) => (b === b.toUpperCase() ? a + b : a.toLowerCase() + b));
  const why =
    page === "todos"
      ? "Todos are per product."
      : page === "journeys"
        ? "Journeys are per product."
      : page === "docs"
        ? "Docs belong to a client or a product."
        : page === "plan"
          ? "A Plan orders one product's work."
        : `The ${role(page)} is per product.`;
  const pick = page !== "docs" && scope.kind === "client" ? `Pick one of ${scope.name}'s products.` : "Pick one.";
  const productScope = (p: (typeof live)[number], clientName: string): Scope => ({
    kind: "product",
    id: p.id,
    slug: p.slug,
    name: p.name,
    clientId: p.clientId,
    clientName,
  });

  return (
    <div className="flex h-full flex-col overflow-hidden">
      <PageHeader title={title} />
      <div className="min-h-0 flex-1 overflow-y-auto px-4 py-6 lg:px-8">
        <div className="mx-auto flex max-w-xl flex-col gap-6">
          <p className="text-sm">
            {why} {pick}
          </p>
          {shown.map((c) => {
            const own = live.filter((p) => p.clientId === c.id);
            if (page !== "docs" && own.length === 0) {
              return scope.kind === "client" ? (
                <p key={c.id} className="text-sm text-muted-foreground">
                  {c.name} has no live products.
                </p>
              ) : null;
            }
            return (
              <section key={c.id} className="flex flex-col gap-1">
                {page === "docs" ? (
                  <Link
                    href={pageHref("docs", { kind: "client", id: c.id, slug: c.slug, name: c.name })}
                    className="flex min-h-11 items-center gap-2 rounded-md px-2 text-sm font-medium hover:bg-muted lg:min-h-9"
                  >
                    <Briefcase className="size-4 text-muted-foreground" />
                    {c.name}
                  </Link>
                ) : (
                  scope.kind === "all" && (
                    <h2 className="px-2 pb-1 text-xs font-medium uppercase tracking-wider text-muted-foreground">
                      {c.name}
                    </h2>
                  )
                )}
                {own.map((p) => (
                  <Link
                    key={p.id}
                    href={pageHref(page, productScope(p, c.name))}
                    className={`flex min-h-11 items-center gap-2 rounded-md px-2 text-sm hover:bg-muted lg:min-h-9 ${
                      page === "docs" ? "pl-6" : ""
                    }`}
                  >
                    <Package className="size-4 text-muted-foreground" />
                    {p.name}
                  </Link>
                ))}
              </section>
            );
          })}
        </div>
      </div>
    </div>
  );
}

/**
 * Teams where they aren't (AFK-14294): a team belongs to a client, so at a
 * product it names the product's client and links its Teams, and at All it
 * lists the clients, as drawn on the team record design's "Teams at a
 * product" board.
 */
export async function TeamsNotAtScope({ scope }: { scope: Scope }) {
  const clients = await listClients();
  const shown = scope.kind === "product" ? clients.filter((c) => c.id === scope.clientId) : clients;
  const line = scope.kind === "product" ? `Teams belong to a client. ${scope.name} is ${scope.clientName}'s.` : "Teams belong to a client. Pick one.";
  return (
    <div className="flex h-full flex-col overflow-hidden">
      <PageHeader title="Teams" />
      <div className="min-h-0 flex-1 overflow-y-auto px-4 py-6 lg:px-8">
        <div className="mx-auto flex max-w-xl flex-col gap-6">
          <p className="text-sm">{line}</p>
          <section className="flex flex-col gap-1">
            {shown.map((c) => (
              <Link
                key={c.id}
                href={pageHref("teams", { kind: "client", id: c.id, slug: c.slug, name: c.name })}
                className="flex min-h-11 items-center gap-2 rounded-md px-2 text-sm font-medium hover:bg-muted lg:min-h-9"
              >
                <Briefcase className="size-4 text-muted-foreground" />
                {c.name}
              </Link>
            ))}
          </section>
        </div>
      </div>
    </div>
  );
}
