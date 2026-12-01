"use client";

import Link from "next/link";
import { Check, ChevronRight, CircleDashed, CircleX, LoaderCircle, RotateCcw, type LucideIcon } from "lucide-react";
import PageHeader from "./PageHeader";
import Loading from "./Loading";
import { localMoments, sinceWords } from "@/lib/moment-words";
import { useDetail } from "@/lib/client-data";
import type { DeploymentsAcrossPayload, DeploymentsAcrossRow, DeploymentsAcrossRung, PlaceTone } from "@/lib/domain/deployments";
import type { PlaceRung } from "@/lib/domain/releases";
import type { Scope } from "@/lib/scope";

/* ---------------------------------------------------------------------------
 * Deployments at a client and at All clients (AFK-5512), drawn as the board
 * *Deployments at All clients* of design b6679056 version 7: a row per
 * product the person reaches, what its staging, production and released
 * places run, its places outside the ladder, and one line on where it
 * stands. A row opens that product's Deployments. Each row stacks wherever
 * the page's column can't hold the table's fixed columns (816px), 10rem for
 * where it stands and the border, 978px, as on a phone and below `lg`
 * (AFK-9678). Read from `readDeploymentsAcross`; this page writes nothing.
 * ------------------------------------------------------------------------- */

const RUNGS: PlaceRung[] = ["staging", "production", "released"];
const RUNG_WORD: Record<PlaceRung, string> = { staging: "Staging", production: "Production", released: "Released" };

const TONE: Record<PlaceTone, { Icon: LucideIcon; text: string; words: string }> = {
  current: { Icon: Check, text: "text-success", words: "Up to date" },
  moving: { Icon: LoaderCircle, text: "text-primary", words: "Under way" },
  failed: { Icon: CircleX, text: "text-destructive", words: "Failed" },
  "rolled-back": { Icon: RotateCcw, text: "text-warning", words: "Rolled back" },
  waiting: { Icon: CircleDashed, text: "text-muted-foreground", words: "Nothing yet" },
};

export default function DeploymentsAcross({ scope }: { scope: Extract<Scope, { kind: "all" | "client" }> }) {
  const url = scope.kind === "client" ? `/api/deployments?client=${encodeURIComponent(scope.id)}` : "/api/deployments";
  const { data, failure } = useDetail<DeploymentsAcrossPayload>(url);
  const meta = data ? `${scope.kind === "client" ? scope.name : "All clients"} · ${data.rows.length} ${data.rows.length === 1 ? "product" : "products"}` : null;
  const withClient = scope.kind === "all";
  return (
    <div className="flex h-full flex-col overflow-hidden">
      <PageHeader title="Deployments" meta={meta && <span className="hidden truncate text-xs text-muted-foreground md:inline">{meta}</span>} />
      <div className="@container min-h-0 flex-1 overflow-y-auto px-4 py-4">
        {!data ? (
          <Loading failure={failure} name="Deployments" />
        ) : data.rows.length === 0 ? (
          <p className="text-sm text-muted-foreground">{scope.kind === "client" ? `${scope.name} has no products you can reach.` : "You reach no products yet."}</p>
        ) : (
          <>
            <p className="mb-3 text-sm text-muted-foreground md:hidden">{meta}</p>
            <table className="hidden w-full table-fixed overflow-hidden rounded-lg border border-border bg-card text-sm lg:@min-[978px]:table">
              <thead>
                <tr className="border-b border-border text-left text-2xs tracking-wide text-muted-foreground uppercase">
                  <th scope="col" className="w-44 px-3 py-2 font-medium">Product</th>
                  {RUNGS.map((r) => (
                    <th key={r} scope="col" className="w-40 px-3 py-2 font-medium">
                      {RUNG_WORD[r]}
                    </th>
                  ))}
                  <th scope="col" className="w-40 px-3 py-2 font-medium">Outside the ladder</th>
                  <th scope="col" className="px-3 py-2 font-medium">Where it stands</th>
                </tr>
              </thead>
              <tbody>
                {data.rows.map((row) => (
                  <tr key={row.productId} className="relative border-b border-border last:border-b-0 hover:bg-muted/40">
                    <td className="px-3 py-2.5 align-top">
                      {/* The whole row opens the product's Deployments. */}
                      <Link href={hrefOf(row)} className="font-medium after:absolute after:inset-0 hover:underline">
                        {row.name}
                      </Link>
                      {withClient && <small className="block truncate text-2xs text-muted-foreground">{row.clientName}</small>}
                    </td>
                    {RUNGS.map((r) => (
                      <td key={r} className="px-3 py-2.5 align-top">
                        <RungCell rung={row.rungs.find((x) => x.rung === r) ?? null} />
                      </td>
                    ))}
                    <td className="px-3 py-2.5 align-top">
                      <Others row={row} />
                    </td>
                    <td className="px-3 py-2.5 align-top">
                      <Where row={row} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            <ul className="mx-auto flex max-w-3xl flex-col gap-2 lg:@min-[978px]:hidden">
              {data.rows.map((row) => (
                <li key={row.productId} className="relative flex flex-col gap-1.5 rounded-lg border border-border bg-card px-3 py-2.5">
                  <Link href={hrefOf(row)} className="flex min-h-11 items-center gap-2 after:absolute after:inset-0">
                    <span className="min-w-0 flex-1">
                      <b className="block text-sm font-medium">{row.name}</b>{" "}
                      {withClient && <small className="block text-2xs text-muted-foreground">{row.clientName}</small>}
                    </span>
                    <ChevronRight className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                  </Link>
                  <Where row={row} />
                  {row.rungs.map((r) => (
                    <p key={r.rung} className="flex flex-wrap items-center gap-x-1.5 text-xs">
                      <span className="text-muted-foreground">{RUNG_WORD[r.rung]}</span>
                      <RungCell rung={r} inline />
                    </p>
                  ))}
                  {(row.outside > 0 || row.unplaced > 0) && <Others row={row} />}
                </li>
              ))}
            </ul>
          </>
        )}
      </div>
    </div>
  );
}

const hrefOf = (row: DeploymentsAcrossRow) => `/p/${encodeURIComponent(row.slug)}/deployments`;

function RungCell({ rung, inline = false }: { rung: DeploymentsAcrossRung | null; inline?: boolean }) {
  if (!rung) return <span className="text-muted-foreground">—</span>;
  const { Icon, text, words } = TONE[rung.tone];
  const sub = [rung.version, `${rung.places} ${rung.places === 1 ? "place" : "places"}`].filter(Boolean).join(" · ");
  return (
    <span className={`flex ${inline ? "flex-row flex-wrap items-center gap-x-1.5" : "flex-col"} min-w-0`}>
      <span className={`flex items-center gap-1 ${text}`}>
        <Icon className="size-3 shrink-0" aria-hidden="true" />
        {words}
      </span>
      <small className="font-mono text-2xs [overflow-wrap:anywhere] text-muted-foreground">{sub}</small>
    </span>
  );
}

function Others({ row }: { row: DeploymentsAcrossRow }) {
  if (!row.outside && !row.unplaced) return <span className="text-muted-foreground">—</span>;
  return (
    <span className="flex flex-col text-xs text-muted-foreground">
      {row.outside > 0 && (
        <span>
          {row.outside} {row.outside === 1 ? "place" : "places"} outside the ladder
        </span>
      )}
      {row.unplaced > 0 && (
        <span>
          {row.unplaced} {row.unplaced === 1 ? "target" : "targets"} with no place yet
        </span>
      )}
    </span>
  );
}

function Where({ row }: { row: DeploymentsAcrossRow }) {
  const { text } = TONE[row.tone];
  return (
    <span className={`text-xs [overflow-wrap:anywhere] ${row.tone === "current" || row.tone === "waiting" ? "text-muted-foreground" : text}`}>
      {localMoments(row.line)}
      {row.movedAt && <span className="text-muted-foreground"> · last move {sinceWords(row.movedAt)}</span>}
    </span>
  );
}
