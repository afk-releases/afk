"use client";

import { useState } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { ChevronRight } from "lucide-react";
import { type OverviewProductRow } from "@/lib/domain/delivery-chains";
import { type ClientDetail } from "@/lib/domain/route-contracts";
import { useDetail } from "@/lib/client-data";
import type { Scope } from "@/lib/scope";
import { useWrite } from "./useWrite";
import Loading from "./Loading";
import MissingOrLoading from "./MissingOrLoading";
import ProductIcon from "./ProductIcon";
import NewProductDialog from "./NewProductDialog";
import ClientLandscape from "./ClientLandscape";
import PageHeader from "./PageHeader";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Count, OVERVIEW_COLUMN, OverviewBands, SectionHead, useOverview, weekUsd } from "./OverviewDashboard";
import { ROW_HEAD } from "./ClientsView";

/**
 * A client's Overview (AFK-834): `/c/<slug>`, what the client is and how it
 * is doing. It leads with the dashboard (AFK-981) cut to the client, then
 * how its products connect where any do (AFK-2433), and below them its
 * products as rows with their own figures, archived
 * ones after the live ones, with New product…. How it is run — its Claude
 * account, cell, ref prefix and credentials — is its Settings
 * (AFK-980), `/c/<slug>/settings`. Its documents are Docs at its scope
 * (`/c/<slug>/docs`).
 */
export default function ClientView({ scope }: { scope: Extract<Scope, { kind: "client" }> }) {
  // The store changes under us while a session works; poll to watch it.
  const { data, missing, refresh } = useDetail<ClientDetail>(`/api/clients/${encodeURIComponent(scope.id)}`);
  const { data: read, failure: readFailure } = useOverview(scope);
  const client = data?.client ?? null;
  // New product's page for another team's product sends a change of mind back here, with the name (AFK-2647).
  const sentBack = useSearchParams().get("new");
  const [creating, setCreating] = useState(sentBack !== null);
  // A product is an Admin's of its client to make (AFK-1267): the client its body names.
  const send = useWrite("POST", "/api/products", { kind: "client", id: scope.id });
  const makes = send !== null;

  if (missing) {
    return <MissingOrLoading missing noun="client" title="Overview" />;
  }

  const live = client?.products.filter((p) => p.status === "active").length ?? 0;
  const icons = new Map((client?.products ?? []).map((p) => [p.id, p.icon]));

  return (
    <div className="flex flex-col h-full overflow-hidden">
      <PageHeader
        title={client?.name ?? scope.name}
        tab={client?.name ?? scope.name}
        meta={
          client && (
            <span className="text-xs text-muted-foreground max-lg:hidden">
              {live} product{live === 1 ? "" : "s"} ·{" "}
              <Link
                href={`/c/${encodeURIComponent(client.slug)}/docs`}
                className="underline underline-offset-2 hover:text-foreground"
              >
                {client.docs.length} doc{client.docs.length === 1 ? "" : "s"} of its own
              </Link>
            </span>
          )
        }
        controls={
          makes && (
            <Button variant="outline" onClick={() => setCreating(true)} disabled={!client}>
              New product…
            </Button>
          )
        }
      />

      <div className="min-h-0 flex-1 overflow-y-auto [scrollbar-gutter:stable]">
        {!read ? (
          <Loading failure={readFailure} name="Overview" className={OVERVIEW_COLUMN} />
        ) : (
          <div className={OVERVIEW_COLUMN}>
            <OverviewBands scope={scope} read={read} />
            <ClientLandscape clientId={scope.id} />
            {read.below.kind === "products" && (
              <ProductRows rows={read.below.products} icons={icons} />
            )}
          </div>
        )}
      </div>

      {creating && client && send && (
        <NewProductDialog
          send={send}
          clientId={scope.id}
          name={sentBack ?? ""}
          onClose={() => setCreating(false)}
          onCreated={() => {
            setCreating(false);
            refresh();
          }}
        />
      )}
    </div>
  );
}

/** The grid a product's row is laid on: the name, four figures and a chevron; a phone keeps Needs you. */
const PRODUCT_GRID =
  "grid grid-cols-[minmax(0,1fr)_auto_1rem] items-center gap-x-4 lg:grid-cols-[minmax(0,1fr)_repeat(4,6rem)_1rem]";

function ProductRows({
  rows,
  icons,
}: {
  rows: OverviewProductRow[];
  icons: Map<string, string>;
}) {
  const archived = rows.filter((p) => p.archived).length;
  const live = rows.length - archived;
  return (
    <section aria-labelledby="h-products">
      <SectionHead
        id="h-products"
        title="Products"
        aside={archived > 0 && `${live} live · ${archived} archived, listed after them`}
      />
      {rows.length === 0 ? (
        <p className="rounded-lg border border-border bg-card px-3.5 py-3 text-sm text-muted-foreground">
          No products yet. Create one — a name and a paragraph of ask is enough to start; the first session grills it
          into todos and scaffolds the workspace.
        </p>
      ) : (
        <div className="rounded-lg border border-border bg-card">
          <div className={`${PRODUCT_GRID} border-b border-border px-3.5 py-2 max-lg:hidden`}>
            <span className={ROW_HEAD}>Product</span>
            <span className={`${ROW_HEAD} text-right`}>Needs you</span>
            <span className={`${ROW_HEAD} text-right`}>Working</span>
            <span className={`${ROW_HEAD} text-right`}>Queued</span>
            <span className={`${ROW_HEAD} text-right`}>Spent</span>
            <span />
          </div>
          <ul className="divide-y divide-border">
            {rows.map((p) => {
              return (
                <li key={p.id} className={p.archived ? "text-muted-foreground" : ""}>
                  <Link
                    href={`/p/${encodeURIComponent(p.slug)}`}
                    className={`${PRODUCT_GRID} min-h-11 px-3.5 py-2 text-sm tabular-nums hover:bg-muted/40`}
                  >
                    <span className="flex min-w-0 items-center gap-2.5">
                      <ProductIcon product={{ name: p.name, icon: icons.get(p.id) ?? "" }} size={24} className="rounded-md" />
                      <span className="truncate">{p.name}</span>
                      {p.archived && (
                        <Badge className="shrink-0 border border-border bg-transparent text-muted-foreground">
                          archived
                        </Badge>
                      )}
                    </span>
                    {p.managed === false ? (
                      <UnmanagedFigures asked={p.archived ? undefined : p.asked} />
                    ) : (
                      <>
                        <span className="text-right">
                          <Count n={p.needsYou} warn />
                        </span>
                        <span className="text-right max-lg:hidden">
                          <Count n={p.working} />
                        </span>
                        <span className="text-right max-lg:hidden">
                          <Count n={p.ready} />
                        </span>
                        <span className="text-right max-lg:hidden">{p.archived ? "" : weekUsd(p.weekUsd, p.weekSince)}</span>
                      </>
                    )}
                    <ChevronRight className="size-4 text-muted-foreground" aria-hidden />
                  </Link>
                </li>
              );
            })}
          </ul>
        </div>
      )}
    </section>
  );
}

/**
 * A product another team runs (AFK-2661, board 6 of AFK-2418's design): none
 * of the figures afk's own work makes applies, so one cell across them says
 * it is unmanaged, how many things afk has asked of its team, and how many
 * drew afk's one follow-up with no reply since, in peach. A phone keeps
 * Unmanaged alone, as it keeps Needs you alone on the other rows.
 */
function UnmanagedFigures({ asked }: { asked?: OverviewProductRow["asked"] }) {
  return (
    <span className="text-right text-muted-foreground lg:col-span-4">
      Unmanaged
      {asked && (
        <span className="max-lg:hidden">
          {" · "}
          <span className="text-foreground">{asked.open} asked of them</span>
          {" · "}
          {asked.noReply > 0 ? <span className="text-warning">{asked.noReply} with no reply</span> : "nothing waiting"}
        </span>
      )}
    </span>
  );
}
