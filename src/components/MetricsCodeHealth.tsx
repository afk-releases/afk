"use client";

import type { MetricsScreen } from "@/lib/domain/chrome-status";
import type { CodeHealthMetrics, CodeHealthWeek } from "@/lib/domain/metrics-code-health";
import { mainDetail, mainMoved, refusedDetail, setAsideDetail, shareDetail, shareMoved, shareOf, shareTenthsOf } from "@/lib/metrics-code-health-words";
import { unreadNote } from "@/lib/metrics-code-health-list-words";
import { SectionHead, Tile } from "./MetricsTile";
import { ByProduct, ByWeek, Hotspots } from "./MetricsCodeHealthLists";

/**
 * Metrics' *Code health* (AFK-11279, the code-health plan's C4, drawn in
 * the design *Metrics: Code health*): how much of the code that landed kept
 * to the Code health limits. Four tiles, By week, then Hotspots at main at
 * a product, or By product at a client and at All. Every figure is the
 * server's (`metrics-code-health.ts`) and every sentence the words modules'.
 * A null is *not recorded*: a dash and a stub, never a zero.
 */

/**
 * By week beside Hotspots at main, or beside By product, only where Metrics'
 * column holds By week's 26rem, the gap and the list's table at its floors
 * with its panel's padding and border: 922px beside the hotspots, 1102px
 * beside the products. Below that they stack (AFK-11510). A test reads both
 * back against `HOTSPOT_FLOORS` and `PRODUCT_FLOORS`.
 */
export const HOTSPOTS_SPLIT = "@min-[922px]/metrics:grid-cols-[minmax(0,26rem)_minmax(0,1fr)]";
export const BY_PRODUCT_SPLIT = "@min-[1102px]/metrics:grid-cols-[minmax(0,26rem)_minmax(0,1fr)]";

interface TilesProps {
  s: CodeHealthMetrics;
  week: CodeHealthWeek;
  last: CodeHealthWeek | null;
  /** How many products are in scope at a client or at All; null at a product. */
  products: number | null;
}

export function CodeHealthSection({ screen }: { screen: MetricsScreen }) {
  const s = screen.codeHealth;
  const week = s.weeks[s.weeks.length - 1];
  const props: TilesProps = { s, week, last: s.weeks[s.weeks.length - 2] ?? null, products: s.hotspots ? null : s.byProduct.length };
  const note = unreadNote(week.landed, week.current);
  return (
    <div id="code-health" className="flex scroll-mt-4 flex-col gap-3 sm:gap-4">
      <SectionHead
        title="Code health"
        blurb="How much of the code that landed kept to the Code health limits. A function carries a smell where any of its figures is past the limit."
      />
      <div className="grid grid-cols-2 gap-3 sm:gap-4 lg:grid-cols-4">
        <ShareTile {...props} />
        <SetAsideTile {...props} />
        <RefusedTile {...props} />
        <MainTile {...props} />
      </div>
      <div className={`grid gap-3 sm:gap-4 ${s.hotspots ? HOTSPOTS_SPLIT : BY_PRODUCT_SPLIT}`}>
        <ByWeek s={s} />
        {s.hotspots ? <Hotspots s={s} hotspots={s.hotspots} week={week} /> : <ByProduct s={s} week={week} />}
      </div>
      {note && <p className="text-sm text-muted-foreground sm:text-xs">{note}</p>}
    </div>
  );
}

function ShareTile({ s, week, last, products }: TilesProps) {
  const target = products === null ? s.target : null;
  const moved = shareMoved(shareTenthsOf(week.landed, target), last ? shareTenthsOf(last.landed, target) : null);
  return (
    <Tile
      label="Without a smell"
      value={week.landed?.newOrChanged ? shareOf(week.landed, target) : "—"}
      spark={s.weeks.map((w) => shareTenthsOf(w.landed, target))}
      delta={moved?.words ?? null}
      better={moved?.better ?? null}
      detail={shareDetail(s, week.landed, products)}
    />
  );
}

function SetAsideTile({ s, week }: TilesProps) {
  return (
    <Tile
      label="Set aside with a reason"
      shortLabel="Set aside"
      value={week.landed ? week.landed.explained.toLocaleString("en-GB") : "—"}
      spark={s.weeks.map((w) => w.landed?.explained ?? null)}
      delta={null}
      better={null}
      detail={setAsideDetail(s, week.landed)}
    />
  );
}

function RefusedTile({ s, week, products }: TilesProps) {
  const shown = s.adopted > 0 ? week.asks : null;
  return (
    <Tile
      label="Refused for code health"
      shortLabel="Refused"
      value={shown ? shown.refused.toLocaleString("en-GB") : "—"}
      spark={s.weeks.map((w) => (s.adopted > 0 ? (w.asks?.refused ?? null) : null))}
      delta={null}
      better={null}
      detail={refusedDetail(s, week, products)}
    />
  );
}

function MainTile({ s, week, last, products }: TilesProps) {
  const moved = mainMoved(week, last);
  return (
    <Tile
      label="Past a limit at main"
      shortLabel="At main"
      value={week.main ? week.main.pastLimit.toLocaleString("en-GB") : "—"}
      unit={week.main ? "functions" : undefined}
      spark={s.weeks.map((w) => w.main?.pastLimit ?? null)}
      delta={moved?.words ?? null}
      better={moved?.better ?? null}
      detail={mainDetail(s, week, products)}
    />
  );
}
