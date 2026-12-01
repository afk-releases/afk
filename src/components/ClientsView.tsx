"use client";

import { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { ChevronRight } from "lucide-react";
import type { OverviewClientRow } from "@/lib/domain/delivery-chains";
import { ALL } from "@/lib/scope";
import { useWrite } from "./useWrite";
import NewClientDialog from "./NewClientDialog";
import PageHeader from "./PageHeader";
import { Button } from "@/components/ui/button";
import Loading from "./Loading";
import { Count, OVERVIEW_COLUMN, OverviewBands, SectionHead, useOverview, weekUsd } from "./OverviewDashboard";

/**
 * Overview at All clients (AFK-834), the landing page. It leads with the
 * dashboard (AFK-981) — Now, This week and Worth a look across every
 * client — and below it the clients as rows, each with its live products,
 * what needs you, what is working and queued, and the week's spend. A client
 * is created here, one level up from itself, and from the switcher's New
 * client….
 *
 * Archived products are counted nowhere here: lists of places list live
 * things, and a client's Overview is where the whole portfolio is.
 */
export default function ClientsView() {
  const router = useRouter();
  const { data: read, failure } = useOverview(ALL);
  // The header's counts, from the client rows Overview already sends (AFK-3278).
  const clients = read?.below.kind === "clients" ? read.below.clients : null;
  const [creating, setCreating] = useState(false);
  // A client is an Admin at All clients' to make, as its route's need says (AFK-1267, AFK-2034).
  const makes = useWrite("POST", "/api/clients", { kind: "all" });

  const live = clients?.reduce((n, c) => n + c.products, 0) ?? 0;

  return (
    <div className="flex flex-col h-full overflow-hidden">
      <PageHeader
        title="Overview"
        meta={
          clients && (
            <span className="text-xs text-muted-foreground max-lg:hidden">
              {clients.length} client{clients.length === 1 ? "" : "s"} · {live}{" "}
              product{live === 1 ? "" : "s"}
            </span>
          )
        }
        controls={
          makes && (
            <Button variant="outline" onClick={() => setCreating(true)}>
              New client…
            </Button>
          )
        }
      />

      <div className="min-h-0 flex-1 overflow-y-auto [scrollbar-gutter:stable]">
        {!read ? (
          <Loading className={OVERVIEW_COLUMN} failure={failure} />
        ) : (
          <div className={OVERVIEW_COLUMN}>
            <OverviewBands scope={ALL} read={read} />
            {read.below.kind === "clients" && <ClientRows rows={read.below.clients} />}
          </div>
        )}
      </div>

      {creating && makes && (
        <NewClientDialog
          send={makes}
          onClose={() => setCreating(false)}
          onCreated={(client) => router.push(`/c/${encodeURIComponent(client.slug)}`)}
        />
      )}
    </div>
  );
}

/** The grid a row below the bands is laid on: the name, five figures and a chevron; a phone keeps Needs you. */
export const ROW_GRID =
  "grid grid-cols-[minmax(0,1fr)_auto_1rem] items-center gap-x-4 lg:grid-cols-[minmax(0,1fr)_repeat(5,6rem)_1rem]";
export const ROW_HEAD = "text-2xs font-medium tracking-wide text-muted-foreground uppercase";

/** A client's monogram, as the switcher draws it. */
export function Monogram({ name }: { name: string }) {
  return (
    <span
      aria-hidden
      className="flex size-6 shrink-0 items-center justify-center rounded-md bg-muted text-xs font-semibold text-primary"
    >
      {name.charAt(0).toUpperCase()}
    </span>
  );
}

function ClientRows({ rows }: { rows: OverviewClientRow[] }) {
  return (
    <section aria-labelledby="h-clients">
      <SectionHead id="h-clients" title="Clients" />
      <div className="rounded-lg border border-border bg-card">
        <div className={`${ROW_GRID} border-b border-border px-3.5 py-2 max-lg:hidden`}>
          <span className={ROW_HEAD}>Client</span>
          <span className={`${ROW_HEAD} text-right`}>Products</span>
          <span className={`${ROW_HEAD} text-right`}>Needs you</span>
          <span className={`${ROW_HEAD} text-right`}>Working</span>
          <span className={`${ROW_HEAD} text-right`}>Queued</span>
          <span className={`${ROW_HEAD} text-right`}>Spent</span>
          <span />
        </div>
        <ul className="divide-y divide-border">
          {rows.map((c) => (
            <li key={c.id}>
              <Link
                href={`/c/${encodeURIComponent(c.slug)}`}
                className={`${ROW_GRID} min-h-11 px-3.5 py-2 text-sm tabular-nums hover:bg-muted/40`}
              >
                <span className="flex min-w-0 items-center gap-2.5">
                  <Monogram name={c.name} />
                  <span className="truncate">{c.name}</span>
                </span>
                <span className="text-right max-lg:hidden">{c.products}</span>
                <span className="text-right">
                  <Count n={c.needsYou} warn />
                </span>
                <span className="text-right max-lg:hidden">
                  <Count n={c.working} />
                </span>
                <span className="text-right max-lg:hidden">
                  <Count n={c.ready} />
                </span>
                <span className="text-right max-lg:hidden">{weekUsd(c.weekUsd, c.weekSince)}</span>
                <ChevronRight className="size-4 text-muted-foreground" aria-hidden />
              </Link>
            </li>
          ))}
        </ul>
      </div>
    </section>
  );
}
