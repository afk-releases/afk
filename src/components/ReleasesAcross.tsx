"use client";

import { Fragment } from "react";
import Link from "next/link";
import PageHeader from "./PageHeader";
import Loading from "./Loading";
import { useReadAgainAt } from "./ReadingWords";
import { CardRung, RungMark, toneClass, versionName } from "./ReleasesView";
import { aheadWords, localMoments, sinceWords } from "@/lib/moment-words";
import { useDetail } from "@/lib/client-data";
import { waitsWords } from "@/lib/versions";
import type { PlaceRung, VersionRung, VersionRungName, VersionsAcrossPayload, VersionsAcrossRow } from "@/lib/domain/releases";
import type { Scope } from "@/lib/scope";

/* ---------------------------------------------------------------------------
 * Releases at a client and at All clients (AFK-5513, the board *Releases at
 * All clients* of AFK-11921's design ef4ec0e8, version 7, since AFK-12340):
 * a row per product at its newest moving release, else its newest, with a
 * column for each rung some product in scope has a place on, and one line on
 * where it stands. A row opens that product's Releases at that release. A
 * product that places none of its targets says so. On a phone each row
 * stacks. Read from `versions-across.ts`; this page writes nothing.
 * ------------------------------------------------------------------------- */

const RUNG_HEAD: Record<PlaceRung, string> = { staging: "Staging", production: "Production", released: "Released" };

const PLACE_RUNGS: PlaceRung[] = ["staging", "production", "released"];

/** The rungs some product in scope has a place on: a rung is absent on every row of a group with none. */
const placedRungs = (rows: VersionsAcrossRow[]) => PLACE_RUNGS.filter((r) => rows.some((x) => x.version && x.version.rungs[r].state !== "absent"));

export default function ReleasesAcross({ scope }: { scope: Extract<Scope, { kind: "all" | "client" }> }) {
  const url = scope.kind === "client" ? `/api/releases?client=${encodeURIComponent(scope.id)}` : "/api/releases";
  const { data, failure, refresh } = useDetail<VersionsAcrossPayload>(url);
  // A product whose first reading failed is asked for again just past the soonest time afk reads it again (AFK-8806).
  useReadAgainAt(data?.rows.map((r) => r.retryAt).filter((t): t is string => !!t).sort()[0], refresh);
  const n = data?.rows.length ?? 0;
  const meta = data ? `${scope.kind === "client" ? scope.name : "All clients"} · ${n} ${n === 1 ? "product" : "products"}` : null;
  return (
    <div className="flex h-full flex-col overflow-hidden">
      <PageHeader title="Releases" meta={meta && <span className="hidden truncate text-xs text-muted-foreground md:inline">{meta}</span>} />
      <div className="@container min-h-0 flex-1 overflow-y-auto px-4 py-4">
        {!data ? (
          <Loading failure={failure} name="Releases" />
        ) : (
          <>
            <p className="mb-3 text-sm text-muted-foreground md:hidden">{meta}</p>
            {n === 0 ? (
              <p className="text-sm text-muted-foreground">{scope.kind === "client" ? `${scope.name} has no products you can reach.` : "You reach no products yet."}</p>
            ) : (
              <>
                <Table rows={data.rows} rungs={placedRungs(data.rows)} withClient={scope.kind === "all"} />
                <Cards rows={data.rows} rungs={placedRungs(data.rows)} withClient={scope.kind === "all"} />
              </>
            )}
          </>
        )}
      </div>
    </div>
  );
}

/** A row's line, and where its first reading failed, when afk reads it again: one sentence, as its neighbours' lines are. */
const lineOf = (r: VersionsAcrossRow) => (r.retryAt ? `${localMoments(r.line)}, and afk reads them again at ${aheadWords(r.retryAt)}` : localMoments(r.line));

/** Where a row goes: its product's Releases, at its release where it has one. */
const hrefOf = (r: VersionsAcrossRow) => `/p/${r.slug}/releases${r.version ? `?v=${r.version.sha}` : ""}`;

/** The table's tracks: product, release, a column for each placed rung, where it stands. */
const tracksOf = (rungs: PlaceRung[]) => ({ gridTemplateColumns: `minmax(8rem,11rem) 8.5rem ${rungs.map(() => "minmax(6rem,9rem)").join(" ")} minmax(12rem,1fr)` });

function Table({ rows, rungs, withClient }: { rows: VersionsAcrossRow[]; rungs: PlaceRung[]; withClient: boolean }) {
  const tracks = tracksOf(rungs);
  return (
    <div className="hidden overflow-hidden rounded-lg border border-border bg-card @min-[980px]:block">
      <div style={tracks} className="grid gap-x-3 border-b border-border px-3 py-2 text-2xs font-medium tracking-wide text-muted-foreground uppercase">
        <span>Product</span>
        <span>Release</span>
        {rungs.map((r) => (
          <span key={r}>{RUNG_HEAD[r]}</span>
        ))}
        <span>Where it stands</span>
      </div>
      <ul>
        {rows.map((r) => (
          <li key={r.productId} className="border-t border-border first:border-t-0">
            <Link href={hrefOf(r)} style={tracks} className="grid items-start gap-x-3 px-3 py-2.5 text-sm hover:bg-muted/40">
              <span className="flex min-w-0 flex-col">
                <b className="font-medium [overflow-wrap:anywhere]">{r.name}</b>
                {withClient && <small className="text-2xs text-muted-foreground">{r.clientName}</small>}
              </span>
              <span className="font-mono text-xs" title={r.version?.sha}>
                {r.version ? versionName(r.version) : "—"}
              </span>
              {rungs.map((n) => (
                <Rung key={n} name={n} rung={r.version?.rungs[n] ?? null} />
              ))}
              <span className={`min-w-0 text-xs [overflow-wrap:anywhere] ${r.unread ? "text-warning" : "text-muted-foreground"}`} title={r.unread ?? undefined}>
                {lineOf(r)}
              </span>
            </Link>
          </li>
        ))}
      </ul>
    </div>
  );
}

const STATE_WORD: Partial<Record<VersionRung["state"], string>> = { doing: "Under way", waiting: "Waits on the gates", refused: "Refused", "rolled-back": "Rolled back" };

function Rung({ name, rung }: { name: VersionRungName; rung: VersionRung | null }) {
  if (!rung || rung.state === "absent" || rung.state === "none") return <span className="text-xs text-muted-foreground">—</span>;
  const words = rung.state === "waiting" && rung.line ? localMoments(waitsWords(rung)) : (STATE_WORD[rung.state] ?? (rung.at ? sinceWords(rung.at) : ""));
  return (
    <span className="flex items-center gap-1 text-xs">
      <RungMark name={name} rung={rung} />
      {words}
    </span>
  );
}

function Cards({ rows, rungs, withClient }: { rows: VersionsAcrossRow[]; rungs: PlaceRung[]; withClient: boolean }) {
  return (
    <ul className="mx-auto max-w-3xl overflow-hidden rounded-xl border border-border bg-card @min-[980px]:hidden">
      {rows.map((r) => (
        <li key={r.productId} className="border-t border-border first:border-t-0">
          <Link href={hrefOf(r)} className="flex min-h-11 flex-col gap-1 px-4 py-3">
            <span className="flex flex-wrap items-baseline justify-between gap-x-2">
              <span className="min-w-0 font-medium [overflow-wrap:anywhere]">
                {r.name}
                {withClient && (
                  <>
                    {" "}
                    <span className="ml-0.5 text-xs font-normal text-muted-foreground">{r.clientName}</span>
                  </>
                )}
              </span>{" "}
              {r.version && <span className="font-mono text-xs text-muted-foreground">{versionName(r.version)}</span>}
            </span>{" "}
            {r.version && (
              <span>
                <span className="flex flex-wrap gap-x-3 gap-y-1">
                  {rungs.filter((n) => r.version!.rungs[n].state !== "absent").map((n) => (
                    <Fragment key={n}>
                      <CardRung name={n} rung={r.version!.rungs[n]} head={RUNG_HEAD[n]} />{" "}
                    </Fragment>
                  ))}
                </span>
              </span>
            )}{" "}
            <span className={`text-xs ${r.unread ? "text-warning" : r.version ? toneClass(r.version) : "text-muted-foreground"}`}>{lineOf(r)}</span>
          </Link>
        </li>
      ))}
    </ul>
  );
}
