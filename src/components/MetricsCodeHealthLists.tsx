"use client";

import { format } from "date-fns/format";
import type { CodeHealthHotspots, CodeHealthMetrics, CodeHealthProductRow, CodeHealthWeek } from "@/lib/domain/metrics-code-health";
import { beforeRecord, mainDetail, notRecorded, shareOf, targetWords, weekShare } from "@/lib/metrics-code-health-words";
import { hotspotPast, hotspotsFoot, noHotspots, onTrack, trackFloor } from "@/lib/metrics-code-health-list-words";
import { shareWords } from "@/lib/code-health/share-words";
import { cardHead, panel } from "./MetricsTile";

/**
 * Metrics' Code health lists (AFK-11279): By week, a row a week with its
 * share on a track; Hotspots at main at a product; and By product at a
 * client and at All. Below `lg` the last two are stacked rows, and from `lg`
 * a table only where their own panel holds every track at its floor, by a
 * container query on the panel (AFK-11510).
 */

const count = (n: number) => n.toLocaleString("en-GB");
const weekLabel = (monday: string) => format(new Date(`${monday}T00:00:00`), "d MMM");
const dash = <span className="text-muted-foreground">—</span>;

/** The day a record began, where it began inside the week of `monday`. */
function beganIn(began: string | null, monday: string): string | null {
  if (began === null || beforeRecord(began, monday)) return null;
  return Date.parse(began) >= Date.parse(`${monday}T00:00:00`) ? began : null;
}

function WeekLabel({ s, w }: { s: CodeHealthMetrics; w: CodeHealthWeek }) {
  const from = beganIn(s.began.counts, w.monday);
  const sub = from ? `From ${format(new Date(from), "d MMM")}` : w.current ? "So far" : null;
  return (
    <span className={`flex flex-col text-sm ${w.current ? "font-semibold" : ""}`}>
      {weekLabel(w.monday)}
      {sub && <span className="text-xs font-normal text-muted-foreground">{sub}</span>}
    </span>
  );
}

function Track({ share, floor, target }: { share: number; floor: number; target: number | null }) {
  const under = target !== null && share < target;
  return (
    <span aria-hidden className="relative flex h-1.5 grow rounded-full bg-secondary">
      <span className={`rounded-full ${under ? "bg-warning" : "bg-primary"}`} style={{ width: `${onTrack(share, floor)}%` }} />
      {target !== null && <span className="absolute -top-1 h-3.5 w-0.5 bg-foreground" style={{ left: `${onTrack(target, floor)}%` }} />}
    </span>
  );
}

function WeekRow({ s, w, floor }: { s: CodeHealthMetrics; w: CodeHealthWeek; floor: number }) {
  const share = weekShare(w.landed);
  const gap = w.landed === null ? notRecorded(s.began.counts) : "No new or changed function landed.";
  const under = share !== null && s.target !== null && share < s.target;
  return (
    <div className="grid min-h-11 grid-cols-[4.5rem_minmax(0,1fr)] items-center gap-x-3 border-b border-border/50 py-1.5 last:border-b-0">
      <WeekLabel s={s} w={w} />
      {share === null ? (
        <span className="text-sm text-muted-foreground">{gap}</span>
      ) : (
        <span className="flex items-center gap-3">
          <Track share={share} floor={floor} target={s.target} />
          <span className={`flex w-24 shrink-0 flex-col text-right text-sm ${under ? "text-warning" : ""} ${w.current ? "font-semibold" : ""}`}>
            {shareOf(w.landed!, s.target)}
            <span className="text-xs font-normal text-muted-foreground">
              {count(w.landed!.newOrChanged - w.landed!.missed)} of {count(w.landed!.newOrChanged)}
            </span>
          </span>
        </span>
      )}
    </div>
  );
}

/** By week's axis: where the track starts, the target where there is one, and 100%. */
function Axis({ floor, target }: { floor: number; target: number | null }) {
  return (
    <div aria-hidden className="grid grid-cols-[4.5rem_minmax(0,1fr)] gap-x-3 pt-1">
      <span />
      <span className="flex gap-3">
        <span className="relative h-4 grow text-2xs text-muted-foreground">
          <span className="absolute left-0">{Math.round(floor * 100)}%</span>
          {target !== null && <span className="absolute -translate-x-1/2" style={{ left: `${onTrack(target, floor)}%` }}>{targetWords(target)}</span>}
          <span className="absolute left-full -translate-x-1/2">100%</span>
        </span>
        <span className="w-24 shrink-0" />
      </span>
    </div>
  );
}

export function ByWeek({ s }: { s: CodeHealthMetrics }) {
  const floor = trackFloor(s.weeks.map((w) => weekShare(w.landed)));
  const mark = s.target === null ? "" : ` The mark is the ${targetWords(s.target)} target.`;
  return (
    <section aria-label="By week" className={`${panel} flex flex-col gap-2`}>
      <h3 className={cardHead}>By week</h3>
      <p className="text-xs text-muted-foreground">New or changed functions landed without a smell.{mark}</p>
      <div className="flex flex-col">
        {s.weeks.map((w) => (
          <WeekRow key={w.monday} s={s} w={w} floor={floor} />
        ))}
        <Axis floor={floor} target={s.target} />
      </div>
    </section>
  );
}

/**
 * The least each of Hotspots' desk tracks keeps, in rem: the rank, the path
 * 10rem, Past a limit 8rem and the landings. The path and Past a limit both
 * flex, the path two shares to one, so neither grows before the other
 * (AFK-11510). The table shows from the floors' sum and the three 12px gaps,
 * 456px of the panel's content, and a test reads it back.
 */
export const HOTSPOT_FLOORS = [1.25, 10, 8, 7];
export const HOTSPOT_COLS = "grid-cols-[1.25rem_minmax(0,1fr)] lg:@min-[456px]/hotspots:grid-cols-[1.25rem_minmax(10rem,2fr)_minmax(8rem,1fr)_7rem]";

function HotspotRows({ h }: { h: CodeHealthHotspots }) {
  return (
    <div className="flex flex-col">
      <div className={`hidden gap-x-3 border-b border-border pb-1.5 text-xs text-muted-foreground sm:text-2xs lg:@min-[456px]/hotspots:grid ${HOTSPOT_COLS}`}>
        {/* sr-only takes its span out of the grid's flow, so the rank's track keeps a cell of its own. */}
        <span>
          <span className="sr-only">Rank</span>
        </span>
        <span>File</span>
        <span className="text-right">Past a limit</span>
        <span className="text-right">Landings in 4 weeks</span>
      </div>
      {h.rows.map((row, i) => (
        <div key={`${row.repo} ${row.path}`} className={`grid min-h-9 items-center gap-x-3 border-b border-border/50 py-2 last:border-b-0 lg:@min-[456px]/hotspots:py-1.5 ${HOTSPOT_COLS}`}>
          <span className="text-sm text-muted-foreground">{i + 1}</span>
          <span className="flex min-w-0 flex-col">
            <span className="font-mono text-sm break-all">{row.repo ? `${row.repo}/${row.path}` : row.path}</span>
            <span className="text-sm text-muted-foreground lg:@min-[456px]/hotspots:hidden">
              {hotspotPast(row)} past a limit · {count(row.landings)} landings in 4 weeks
            </span>
          </span>
          <span className="hidden text-right text-sm lg:@min-[456px]/hotspots:block">{hotspotPast(row)}</span>
          <span className="hidden text-right text-sm lg:@min-[456px]/hotspots:block">{count(row.landings)}</span>
        </div>
      ))}
    </div>
  );
}

export function Hotspots({ s, hotspots, week }: { s: CodeHealthMetrics; hotspots: CodeHealthHotspots; week: CodeHealthWeek }) {
  const empty = week.main ? noHotspots(hotspots) : mainDetail(s, week, null).long;
  return (
    <section aria-label="Hotspots at main" className={`${panel} @container/hotspots flex flex-col gap-2`}>
      <div className="flex items-baseline justify-between gap-3">
        <h3 className={cardHead}>Hotspots at main · {hotspots.rows.length}</h3>
        {week.main && <span className="text-xs text-muted-foreground">Read {format(new Date(week.main.readOn), "EEE d MMM")}</span>}
      </div>
      {hotspots.rows.length === 0 ? <p className="text-sm text-muted-foreground">{empty}</p> : <HotspotRows h={hotspots} />}
      {hotspots.rows.length > 0 && <p className="text-xs text-muted-foreground">{hotspotsFoot(hotspots)}</p>}
    </section>
  );
}

/**
 * The least each of By product's desk tracks keeps, in rem: the product's
 * name 10rem, so it never yields to nothing, beside five fixed figures
 * (AFK-11510). The table shows from the floors' sum and the five 12px gaps,
 * 636px of the panel's content, and a test reads it back.
 */
export const PRODUCT_FLOORS = [10, 5, 6, 4, 4, 7];
export const PRODUCT_COLS = "lg:@min-[636px]/products:grid-cols-[minmax(10rem,1.6fr)_5rem_6rem_4rem_4rem_7rem]";

function ShareCell({ p }: { p: CodeHealthProductRow }) {
  const share = p.share === null ? "—" : shareWords(p.share, { target: p.target, missed: p.missed });
  const target = p.target === null ? "No target" : `Target ${targetWords(p.target)}`;
  // Stacked, the target follows the share on its line, as the design stacks a product's figures.
  return (
    <span className="flex gap-1 text-right text-sm lg:@min-[636px]/products:flex-col lg:@min-[636px]/products:gap-0">
      {share}
      <span className="text-sm text-muted-foreground lg:@min-[636px]/products:text-xs">
        <span className="lg:@min-[636px]/products:hidden">· </span>
        {target}
      </span>
    </span>
  );
}

/** A label and its figure, one to a line where the rows stack; the label hides from the desk's columns, which head them. */
function Cell({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <span className="flex items-baseline justify-between gap-3 lg:@min-[636px]/products:block lg:@min-[636px]/products:text-right">
      <span className="text-sm text-muted-foreground lg:@min-[636px]/products:hidden">{label}</span>
      {children}
    </span>
  );
}

function ProductRow({ p }: { p: CodeHealthProductRow }) {
  const sub = p.adopted ? p.client : `${p.client} · hasn't adopted Code health`;
  return (
    <div className={`grid items-start gap-x-3 gap-y-1 border-b border-border/50 py-2 last:border-b-0 lg:@min-[636px]/products:py-1.5 ${PRODUCT_COLS}`}>
      <span className="flex min-w-0 flex-col">
        <span className="text-sm wrap-anywhere lg:@min-[636px]/products:truncate">{p.name}</span>
        <span className="text-xs wrap-anywhere text-muted-foreground">{sub}</span>
      </span>
      <Cell label="New or changed">
        <span className="text-sm">{count(p.newOrChanged)}</span>
      </Cell>
      <Cell label="Without a smell">
        <ShareCell p={p} />
      </Cell>
      <Cell label="Set aside">
        <span className="text-sm">{count(p.explained)}</span>
      </Cell>
      <Cell label="Refused">
        <span className="text-sm">{p.refused === null ? dash : count(p.refused)}</span>
      </Cell>
      <Cell label="Past a limit at main">
        <span className="flex flex-col text-right text-sm">
          {p.pastLimit === null ? dash : count(p.pastLimit)}
          {p.pastLimit === null && <span className="text-xs text-muted-foreground">Not read this week</span>}
        </span>
      </Cell>
    </div>
  );
}

export function ByProduct({ s, week }: { s: CodeHealthMetrics; week: CodeHealthWeek }) {
  return (
    <section aria-label="By product" className={`${panel} @container/products flex flex-col gap-1.5`}>
      <h3 className={`${cardHead} mb-1`}>By product · {s.byProduct.length}</h3>
      <div className={`hidden gap-x-3 border-b border-border pb-1.5 text-xs text-muted-foreground sm:text-2xs lg:@min-[636px]/products:grid ${PRODUCT_COLS}`}>
        <span>Product</span>
        <span className="text-right">New or changed</span>
        <span className="text-right">Without a smell</span>
        <span className="text-right">Set aside</span>
        <span className="text-right">Refused</span>
        <span className="text-right">Past a limit at main</span>
      </div>
      {s.byProduct.map((p) => (
        <ProductRow key={p.productId} p={p} />
      ))}
      <p className="pt-1 text-xs text-muted-foreground">
        Functions landed {week.current ? "this" : "that"} week. A product that hasn&apos;t adopted Code health has no target and refuses nothing.
      </p>
    </section>
  );
}
