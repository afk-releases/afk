"use client";

import { useEffect, useRef } from "react";
import Link from "next/link";
import { ChevronLeft, ChevronRight, Package } from "lucide-react";
import { addDays } from "date-fns/addDays";
import { format } from "date-fns/format";
import { useDetail, useUrlState } from "@/lib/client-data";
import { useHashLanding } from "./hash-landing";
import { pageHref, scopeParams, type PageScope, type Scope } from "@/lib/scope";
import { isMetricsReading, isMetricsUnread, type AsksWeek, type FlowWeek, type LongestWaitRow, type MetricsReading, type MetricsScreen, type MetricsUnread, type Overhead, type SpeedCheck, type SpeedDay, type SpeedPartKey, type SpeedWeek, type UnitCostKind, type VerifyWeek, type WithoutYouProductRow, type WithoutYouWeek } from "@/lib/domain/chrome-status";
import { type SpendKind } from "@/lib/domain/spend";
import { TODO_KIND_LABEL, toTodoKind } from "@/lib/domain/todos";
import { formatSpendUsd } from "@/lib/spend-figures";
import { aheadWords } from "@/lib/moment-words";
import { LANDINGS_RECORDED_FROM, RESTS_RECORDED_FROM, ROUTING_RECORDED_FROM } from "@/lib/metrics-recorded";
import { ASK_WALLS, WALL_LABEL } from "@/lib/walls";
import { Button } from "@/components/ui/button";
import { KindMark } from "./KindGlyph";
import { KindGlyph } from "./KindIcon";
import Loading from "./Loading";
import ReadingWords from "./ReadingWords";
import PageHeader from "./PageHeader";
import RefChip from "./RefChip";
import { Swatch } from "./SpendView";
import { cardHead, panel, SectionHead, Sparkline, Tile } from "./MetricsTile";
import { CodeHealthSection } from "./MetricsCodeHealth";

export { Sparkline } from "./MetricsTile";

/**
 * Metrics (AFK-499's plan): how the week went, Monday to Sunday in local
 * time, across every product or one. *Without anyone* comes first because it is
 * the headline: how much of the week the platform got done without anyone (AFK-1040).
 * *Flow* (AFK-501), *Speed* (AFK-2373), *Unit cost* (AFK-502), *Verify*
 * (AFK-1748), *Code health* (AFK-11279, `MetricsCodeHealth.tsx`) and *Asks*
 * (AFK-464) follow as sections of their own.
 * In *Flow*, grey is filed or waiting to start and mauve closed. *Speed* is
 * how long a todo took once a Do started, and where that time went, by week
 * and by day; Overview's Start to close links to it (`#speed`).
 *
 * **Colour:** mauve (`primary`) is hands-off and peach (`warning`) is
 * needed-you, in the tiles, the week bars and the product bars. A filled
 * dot is a wait that asked you something, and a hollow one a session stuck
 * with nothing set to wake it.
 *
 * Every figure is the server's (`metrics-screen.ts`). A null is *not
 * recorded*: a dash in a tile and a stub in a sparkline, never a zero.
 *
 * It loads once per week and scope rather than following every write: it is
 * a look back over six weeks, and each read seeks a few thousand events.
 * After a boot the server may answer that the finished weeks are still being
 * read rather than hold the look (AFK-3862): the page says so and asks again
 * every few seconds until the figures come.
 */
/** How long the page waits before it asks again while the finished weeks are still being read. */
const READING_AGAIN_MS = 3_000;
/** How long past a failed read's `retryAt` the page asks again, so its look is the one that starts the read. */
const RETRY_SLACK_MS = 500;

export default function MetricsView({ scope }: { scope: PageScope }) {
  const [week, setWeek] = useUrlState("week", null);
  // The switcher is the scope's one control (AFK-830): a client's products
  // together, or one, as the path says.
  const query = scopeParams(scope.scope);
  if (week) query.set("week", week);
  const { data: answer, missing, failure, refresh } = useDetail<MetricsScreen | MetricsReading | MetricsUnread>(query.size ? `/api/metrics?${query}` : "/api/metrics", {
    pollMs: null,
  });
  const reading = !!answer && isMetricsReading(answer);
  const unread = answer && isMetricsUnread(answer) ? answer : null;
  const data = answer && !isMetricsReading(answer) && !isMetricsUnread(answer) ? answer : null;
  // When the next ask is due: every few seconds while the weeks are read, and once afk reads them again after a failure (AFK-8041).
  const retryAt = unread?.retryAt ?? null;
  const waiting = reading || retryAt !== null;
  // Asked again until the figures come: an unchanged answer draws nothing new, so each ask schedules the next.
  useEffect(() => {
    if (!waiting) return;
    let live = true;
    let timer: ReturnType<typeof setTimeout>;
    const again = () => {
      const due = retryAt ? Math.max(READING_AGAIN_MS, Date.parse(retryAt) - Date.now() + RETRY_SLACK_MS) : READING_AGAIN_MS;
      timer = setTimeout(() => void refresh().finally(() => live && again()), due);
    };
    again();
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [waiting, retryAt, refresh]);
  // A section's anchor, such as Overview's link to #speed, once the section has drawn (AFK-2374).
  const scroller = useRef<HTMLDivElement>(null);
  useHashLanding(scroller);

  return (
    <div className="flex h-full flex-col overflow-hidden">
      <PageHeader
        title="Metrics"
        meta={
          data && <span className="text-xs text-muted-foreground max-lg:hidden">{weekRange(data, "EEE d MMM")}</span>
        }
        controls={
          data && (
            <div className="flex items-center gap-3">
              <div className="flex items-center gap-1">
                <Button
                  variant="outline"
                  size="icon"
                  aria-label="Previous week"
                  disabled={!data.prev}
                  onClick={() => data.prev && setWeek(data.prev)}
                >
                  <ChevronLeft />
                </Button>
                <span className="px-1 text-sm">{weekWord(data)}</span>
                <Button
                  variant="outline"
                  size="icon"
                  aria-label="Next week"
                  disabled={!data.next}
                  onClick={() => data.next && setWeek(data.next)}
                >
                  <ChevronRight />
                </Button>
              </div>
            </div>
          )
        }
      />
      <div ref={scroller} className="min-h-0 flex-1 overflow-y-auto">
        {missing ? (
          <p className="p-6 text-sm text-muted-foreground">Metrics could not be read.</p>
        ) : reading ? (
          <ReadingWords className="p-6">Metrics&apos; finished weeks are still being read. They show here once they&apos;re in.</ReadingWords>
        ) : unread ? (
          <ReadingWords className="p-6">
            Metrics&apos; finished weeks couldn&apos;t be read. afk reads them again at {aheadWords(unread.retryAt)}, and they show here once they&apos;re in.
          </ReadingWords>
        ) : !data ? (
          <div className="p-6">
            <Loading failure={failure} name="Metrics" />
          </div>
        ) : (
          <>
            {/* On a phone the range gets a row of its own. */}
            <div className="flex items-center justify-between gap-3 px-4 pt-2 sm:hidden">
              <span className="text-sm text-muted-foreground">
                {weekWord(data)} · {weekRange(data, "d MMM", "–")}
              </span>
            </div>
            <div className="@container/metrics mx-auto flex max-w-6xl flex-col gap-3 p-4 sm:gap-4 lg:p-6">
              <WithoutYouSection screen={data} />
              <FlowSection screen={data} />
              <SpeedSection screen={data} />
              <UnitCostSection screen={data} scope={scope.scope} />
              <VerifySection screen={data} />
              <CodeHealthSection screen={data} />
              <AsksSection screen={data} />
            </div>
          </>
        )}
      </div>
    </div>
  );
}

function weekWord(screen: MetricsScreen): string {
  return screen.week.current ? "This week" : `Week of ${format(new Date(screen.week.startsAt), "d MMM")}`;
}

function weekRange(screen: MetricsScreen, pattern: string, arrow = "→"): string {
  const start = new Date(screen.week.startsAt);
  return `${format(start, pattern)} ${arrow} ${format(addDays(start, 6), pattern)}`;
}

/* ---------------------------------------------------------------------------
 * Formatting.
 * ------------------------------------------------------------------------- */

const HOUR = 60 * 60 * 1000;

/** A duration as the canvas writes it: minutes under an hour, one decimal under ten, whole hours past. */
export function formatWait(ms: number): string {
  const h = ms / HOUR;
  if (h < 1) return `${Math.round(h * 60)} min`;
  if (h < 10) return `${h.toFixed(1).replace(/\.0$/, "")} h`;
  return `${Math.round(h)} h`;
}

const pct = (n: number, of: number) => (of > 0 ? Math.round((n / of) * 100) : null);
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
const notRecorded = (since: Date) => `Not recorded before ${format(since, "d MMM")}.`;

/* ---------------------------------------------------------------------------
 * Without anyone (AFK-1040: hands-off is the AFK's measure, not one person's).
 * ------------------------------------------------------------------------- */

function WithoutYouSection({ screen }: { screen: MetricsScreen }) {
  const { weeks, byProduct, longestWaits } = screen.withoutYou;
  const week = weeks[weeks.length - 1];
  const last = weeks[weeks.length - 2] ?? null;
  return (
    <>
      <SectionHead title="Without anyone" blurb="How much of the week got done without anyone stepping in." />
      <div className="grid grid-cols-2 gap-3 sm:gap-4 lg:grid-cols-4">
        <HandsOffTile weeks={weeks} week={week} last={last} />
        <WaitingTile weeks={weeks} week={week} last={last} />
        <AnsweredTile weeks={weeks} week={week} last={last} />
        <CardsTile weeks={weeks} week={week} last={last} />
      </div>
      <div
        className={`grid gap-3 sm:gap-4 ${screen.scope?.kind === "product" ? "" : WITHOUT_YOU_SPLIT}`}
      >
        <ByWeek weeks={weeks} />
        {screen.scope?.kind !== "product" && <ByProduct rows={byProduct} />}
      </div>
      <LongestWaits rows={longestWaits} recorded={week.waitingMs !== null} />
    </>
  );
}

type TileProps = {
  weeks: WithoutYouWeek[];
  week: WithoutYouWeek;
  last: WithoutYouWeek | null;
};

/** "Up 27 points" and the like, or null where either week has nothing to compare. */
function pointsDelta(now: number | null, before: number | null) {
  if (now === null || before === null) return null;
  const d = now - before;
  const word = d > 0 ? "Up" : d < 0 ? "Down" : "Level";
  const short = d === 0 ? "Level" : `${word} ${Math.abs(d)} ${Math.abs(d) === 1 ? "point" : "points"}`;
  return {
    delta: {
      long: d === 0 ? "Level with last week" : `${short} on last week`,
      short,
    },
    d,
  };
}

function HandsOffTile({ weeks, week, last }: TileProps) {
  const rate = pct(week.handsOff, week.doEnded);
  const moved = pointsDelta(rate, last ? pct(last.handsOff, last.doEnded) : null);
  return (
    <Tile
      label="Hands-off"
      value={rate === null ? "—" : `${rate}%`}
      spark={weeks.map((w) => pct(w.handsOff, w.doEnded))}
      delta={moved?.delta ?? null}
      better={moved ? (moved.d === 0 ? null : moved.d > 0) : null}
      detail={
        week.doEnded === 0
          ? {
              long: "No Do session has finished this week.",
              short: "No Do finished.",
            }
          : {
              long: `${week.handsOff} of ${plural(week.doEnded, "Do session")} finished without anyone.`,
              short: `${week.handsOff} of ${plural(week.doEnded, "Do session")} finished without anyone.`,
            }
      }
    />
  );
}

function WaitingTile({ weeks, week, last }: TileProps) {
  const ms = week.waitingMs;
  let delta = null;
  let better: boolean | null = null;
  if (ms !== null && last?.waitingMs != null) {
    const d = ms - last.waitingMs;
    const word = d > 0 ? "Up" : "Down";
    const short = Math.round(Math.abs(d) / HOUR) === 0 ? "Level" : `${word} ${tileDuration(Math.abs(d))}`;
    delta = {
      long: short === "Level" ? "Level with last week" : `${short} on last week`,
      short,
    };
    better = short === "Level" ? null : d < 0;
  }
  return (
    <Tile
      label="Waiting on you"
      value={ms === null ? "—" : tileDuration(ms)}
      spark={weeks.map((w) => w.waitingMs)}
      delta={delta}
      better={better}
      detail={
        ms === null
          ? {
              long: notRecorded(RESTS_RECORDED_FROM),
              short: notRecorded(RESTS_RECORDED_FROM),
            }
          : ms === 0
            ? { long: "No Do waited on you.", short: "Nothing waited." }
            : {
                long: `${tileDuration(week.askedMs!)} asked you something. ${tileDuration(week.stuckMs!)} ${week.stuckMs! === 0 ? "was" : "were"} stuck with nothing set to wake them.`,
                short: `${tileDuration(week.askedMs!)} asked you. ${tileDuration(week.stuckMs!)} stuck.`,
              }
      }
    />
  );
}

function AnsweredTile({ weeks, week, last }: TileProps) {
  const rate = (w: WithoutYouWeek | null) =>
    w && w.answered !== null && w.cameToYou !== null ? pct(w.answered, w.answered + w.cameToYou) : null;
  const now = rate(week);
  const moved = pointsDelta(now, rate(last));
  const asked = (week.answered ?? 0) + (week.cameToYou ?? 0);
  return (
    <Tile
      label="Answered without anyone"
      value={now === null ? "—" : `${now}%`}
      spark={weeks.map(rate)}
      delta={moved?.delta ?? null}
      better={moved ? (moved.d === 0 ? null : moved.d > 0) : null}
      detail={
        week.answered === null
          ? {
              long: notRecorded(ROUTING_RECORDED_FROM),
              short: notRecorded(ROUTING_RECORDED_FROM),
            }
          : asked === 0
            ? {
                long: "No Do asked a question this week.",
                short: "No questions.",
              }
            : {
                long: `${week.answered} of ${plural(asked, "question")} settled without anyone. ${week.cameToYou} came to a person.`,
                short: `${week.cameToYou} of ${plural(asked, "question")} came to a person.`,
              }
      }
    />
  );
}

function CardsTile({ weeks, week, last }: TileProps) {
  let delta = null;
  let better: boolean | null = null;
  if (last && last.cards !== week.cards) {
    const word = week.cards < last.cards ? "Down" : "Up";
    delta = {
      long: `${word} from ${last.cards} last week`,
      short: `${word} from ${last.cards}`,
    };
    better = week.cards < last.cards;
  }
  const { cards, questionCards: q, permissionCards: p } = week;
  const detail =
    cards === 0
      ? { long: "No Do stopped to ask you.", short: "None." }
      : p === 0
        ? {
            long: `All ${cards} were questions. No Do stopped for a permission.`,
            short: "All questions. No permissions.",
          }
        : q === 0
          ? {
              long: `All ${cards} were permissions. No Do stopped with a question.`,
              short: "All permissions.",
            }
          : {
              long: `${plural(q, "question")} and ${plural(p, "permission")}.`,
              short: `${q} questions, ${p} permissions.`,
            };
  return (
    <Tile
      label="Questions to you"
      value={String(cards)}
      spark={weeks.map((w) => w.cards)}
      delta={delta}
      better={better}
      detail={detail}
    />
  );
}

/* ---------------------------------------------------------------------------
 * By week.
 * ------------------------------------------------------------------------- */

const BAR_MAX = 150;

/**
 * The widest Metrics' two week charts set beneath a column, in px of Geist
 * at 13px, the most their `text-2xs` takes (AFK-11775): a week's label,
 * *28 May*, whose 0 and 8 are the widest digits; its day above its month,
 * *May*; a five-digit count with its thousands grouped, *00,000*;
 * *00,000 closed*, Filed and closed's widest count with its word; and By
 * week's *100%*.
 */
export const WEEK_WIDEST = { label: 46, month: 26, count: 48, closed: 91, percent: 34 };

/**
 * Where each week chart's own width (`@container/weeks`, its panel's
 * content) switches, read back from `WEEK_WIDEST` by a test: six columns
 * 8px apart, and from 480px 14px (Filed and closed) or 12px (By week)
 * apart. A week's label sits on one line from six of its widths and five
 * gaps, 316px, and sets its day above its month below. By week's count sits
 * above its word from six of *00,000*, 328px. Filed and closed's counts,
 * each with its word on a line of its own, need six of *00,000 closed* and
 * five 14px gaps, 616px. Below its switch a count is left to the tiles.
 */
export const WEEK_GAP_WIDE = "@min-[480px]/weeks:";
export const WEEK_ONE_LINE = "@min-[316px]/weeks:";
export const WEEK_COUNTS = "@min-[328px]/weeks:";
export const FLOW_COUNTS = "@min-[616px]/weeks:";

/** A week's label: its day and month on one line, or the day above the month. */
function WeekLabel({ monday }: { monday: string }) {
  const d = new Date(`${monday}T00:00:00`);
  return (
    <span className="flex flex-col @min-[316px]/weeks:block">
      <span>{format(d, "d")}</span> <span>{format(d, "MMM")}</span>
    </span>
  );
}

export function ByWeek({ weeks }: { weeks: WithoutYouWeek[] }) {
  const peak = Math.max(0, ...weeks.map((w) => w.doEnded)) || 1;
  return (
    <section aria-label="By week" className={`${panel} @container/weeks flex flex-col gap-2.5 sm:gap-3`}>
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5">
        <h3 className={cardHead}>By week</h3>
        <div className="flex gap-3.5 text-xs text-muted-foreground sm:text-2xs">
          <Legend className="rounded-[2px] bg-primary">Hands-off</Legend>
          <Legend className="rounded-[2px] bg-warning">Needed you</Legend>
        </div>
      </div>
      <div className="grid grid-cols-6 items-end gap-2 @min-[480px]/weeks:gap-3" style={{ height: BAR_MAX + 26 }}>
        {weeks.map((w) => {
          const rate = pct(w.handsOff, w.doEnded);
          return (
            <div
              key={w.monday}
              className="flex flex-col items-center gap-1"
              title={`Week of ${format(new Date(`${w.monday}T00:00:00`), "d MMM")}: ${w.handsOff} of ${w.doEnded} hands-off`}
            >
              <span className={`text-2xs ${w.current ? "text-foreground" : "text-muted-foreground"}`}>
                {rate === null ? "—" : `${rate}%`}
              </span>
              {w.doEnded > 0 ? (
                <div className={`flex w-full flex-col overflow-hidden rounded-[3px] ${w.current ? "" : "opacity-85"}`}>
                  <div
                    className="bg-warning"
                    style={{
                      height: ((w.doEnded - w.handsOff) / peak) * BAR_MAX,
                    }}
                  />
                  <div className="bg-primary" style={{ height: (w.handsOff / peak) * BAR_MAX }} />
                </div>
              ) : (
                <div className="h-px w-full bg-border" />
              )}
            </div>
          );
        })}
      </div>
      <div className="grid grid-cols-6 gap-2 text-center text-2xs whitespace-nowrap text-muted-foreground @min-[480px]/weeks:gap-3">
        {weeks.map((w) => (
          <span key={w.monday}>
            <WeekLabel monday={w.monday} />
            <span className="hidden flex-col @min-[328px]/weeks:flex">
              <span>{w.doEnded.toLocaleString("en-GB")}</span>
              <span>{w.current ? "so far" : "Do"}</span>
            </span>
          </span>
        ))}
      </div>
    </section>
  );
}

function Legend({ className, children }: { className: string; children: React.ReactNode }) {
  return (
    <span className="flex items-center gap-1.5">
      <span className={`size-2 shrink-0 ${className}`} />
      {children}
    </span>
  );
}

/* ---------------------------------------------------------------------------
 * By product.
 * ------------------------------------------------------------------------- */

/**
 * The least each of By product's desk columns keeps (AFK-9678, AFK-11775):
 * the product's name 8rem, so it never yields to nothing; Do, *00,000* at
 * 17px; Hands-off a 2rem bar, the 8px gap and a 44px box holding *100%* at
 * 17px; Waited, *00000 h*; and Came to you. The desk row draws only where
 * the panel's content holds the floors and the four 12px gaps, 484px; below
 * it the product, Hands-off (*100%* at 17px and * of 00,000* at 13, 7rem)
 * and Waited (4.5rem) draw, as on a phone, with the heads at 13px, so the
 * name keeps *Product*'s 47px at a 320 window. A test reads it back.
 */
export const BY_PRODUCT_FLOORS = ["8rem", "4rem", "5.25rem", "5rem", "5rem"];
export const BY_PRODUCT_COLS =
  "grid-cols-[minmax(0,1fr)_7rem_4.5rem] @min-[484px]/byproduct:grid-cols-[minmax(8rem,1.4fr)_4rem_minmax(5.25rem,1fr)_5rem_5rem]";

/**
 * By week and By product side by side only where Metrics' column holds By
 * week's 32rem, the gap and By product's desk row with its panel's padding
 * and border, 1046px; below that they stack, as on a phone (AFK-9678). A
 * test reads the width back against `BY_PRODUCT_FLOORS`.
 */
export const WITHOUT_YOU_SPLIT = "@min-[1046px]/metrics:grid-cols-[minmax(0,32rem)_minmax(0,1fr)]";

export function ByProduct({ rows }: { rows: WithoutYouProductRow[] }) {
  const cols = BY_PRODUCT_COLS;
  return (
    <section aria-label="By product" className={`${panel} @container/byproduct flex flex-col gap-1.5`}>
      <h3 className={`${cardHead} mb-1`}>By product · {rows.length}</h3>
      {rows.length === 0 ? (
        <p className="text-sm text-muted-foreground">No Do session finished this week.</p>
      ) : (
        <div className="flex flex-col">
          <div
            className={`grid gap-x-3 border-b border-border pb-1.5 text-2xs text-muted-foreground ${cols}`}
          >
            <span>Product</span>
            <span className="hidden text-right @min-[484px]/byproduct:block">Do</span>
            <span className="text-right @min-[484px]/byproduct:text-left">Hands-off</span>
            <span className="text-right">Waited</span>
            <span className="hidden text-right @min-[484px]/byproduct:block">Came to you</span>
          </div>
          {rows.map((p) => {
            const rate = pct(p.handsOff, p.doEnded) ?? 0;
            return (
              <div
                key={p.productId}
                className={`grid min-h-9 items-center gap-x-3 border-b border-border/50 py-2 last:border-b-0 @min-[484px]/byproduct:py-1.5 ${cols}`}
              >
                <span className="truncate text-sm">{p.name}</span>
                <span className="hidden text-right text-sm @min-[484px]/byproduct:block">{p.doEnded.toLocaleString("en-GB")}</span>
                <span className="flex items-center justify-end gap-2 @min-[484px]/byproduct:justify-start">
                  <span className="hidden h-1.5 grow overflow-hidden rounded-full bg-secondary @min-[484px]/byproduct:flex">
                    <span className="bg-primary" style={{ width: `${rate}%` }} />
                  </span>
                  <span className="shrink-0 text-right text-sm @min-[484px]/byproduct:w-11">
                    {rate}%<span className="text-2xs text-muted-foreground @min-[484px]/byproduct:hidden"> of {p.doEnded.toLocaleString("en-GB")}</span>
                  </span>
                </span>
                <span className={`text-right text-sm ${p.waitingMs ? "" : "text-muted-foreground"}`}>
                  {p.waitingMs ? formatWait(p.waitingMs) : "—"}
                </span>
                <span className="hidden text-right text-sm @min-[484px]/byproduct:block">{p.cameToYou?.toLocaleString("en-GB") ?? "—"}</span>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}

/* ---------------------------------------------------------------------------
 * Longest waits on you.
 * ------------------------------------------------------------------------- */

function WaitDot({ mostly }: { mostly: LongestWaitRow["mostly"] }) {
  return mostly === "asked" ? (
    <span aria-label="Asked you" className="size-2 shrink-0 rounded-full bg-warning" />
  ) : (
    <span aria-label="Stuck" className="size-2 shrink-0 rounded-full border-[1.5px] border-muted-foreground" />
  );
}

/**
 * The least each of Longest waits' desk tracks keeps: the glyph, the ref,
 * whose 64px holds a ref of nine characters on one line at the desk's 12px,
 * the title 10rem, the product 10rem, which holds a name of 26 characters,
 * the wait, the dot and the latest line 8rem. The title and the latest line
 * flex. The desk row draws only from `lg`, where the panel's content holds
 * the floors and the six 10px gaps, 676px,
 * and the rows stack below it (AFK-11722); a test reads it back.
 */
export const WAIT_FLOORS = ["18px", "64px", "10rem", "10rem", "4.5rem", "14px", "8rem"];
export const WAIT_COLS = "lg:@min-[676px]/waits:grid-cols-[18px_64px_minmax(10rem,1fr)_10rem_4.5rem_14px_minmax(8rem,0.9fr)]";

export function LongestWaits({ rows, recorded }: { rows: LongestWaitRow[]; recorded: boolean }) {
  return (
    <section aria-label="Longest waits on you" className={`${panel} @container/waits flex flex-col gap-0.5`}>
      <div className="mb-1.5 flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
        <h3 className={cardHead}>Longest waits on you · {rows.length}</h3>
        <div className="flex gap-3.5 text-2xs text-muted-foreground max-sm:hidden">
          <Legend className="rounded-full bg-warning">Asked you</Legend>
          <Legend className="rounded-full border-[1.5px] border-muted-foreground">Stuck, nothing set to wake it</Legend>
        </div>
      </div>
      {!recorded ? (
        <p className="text-sm text-muted-foreground">{notRecorded(RESTS_RECORDED_FROM)}</p>
      ) : rows.length === 0 ? (
        <p className="text-sm text-muted-foreground">No Do waited on you this week.</p>
      ) : (
        rows.map((r) => <WaitRow key={r.ref} row={r} />)
      )}
    </section>
  );
}

function WaitRow({ row }: { row: LongestWaitRow }) {
  const latest = row.latest ?? "";
  const desktopLine = row.waits > 1 ? `${row.waits} waits · latest: ${latest}` : latest;
  const phoneLine =
    row.mostly === "stuck"
      ? `Stuck: ${latest}`
      : row.waits > 1
        ? `Asked you, ${row.waits} times: ${latest}`
        : `Asked you: ${latest}`;
  return (
    <Link
      href={row.href}
      className={`-mx-2 flex flex-col gap-1 rounded-md border-b border-border/50 px-2 py-2.5 last:border-b-0 hover:bg-accent lg:@min-[676px]/waits:grid lg:@min-[676px]/waits:items-center lg:@min-[676px]/waits:gap-x-2.5 lg:@min-[676px]/waits:py-2 ${WAIT_COLS}`}
    >
      {/* Stacked: glyph, ref, product and the wait on one line, the title under it; nothing truncates. */}
      <span className="flex items-center gap-2 text-sm lg:@min-[676px]/waits:contents">
        <KindMark kind={row.kind} hold={row.hold} milestone={row.milestone} clickOp={row.clickOp} />
        <RefChip refId={row.ref} icon={false} className="text-sm whitespace-nowrap lg:@min-[676px]/waits:text-xs" />
        <span className="min-w-0 text-sm wrap-anywhere lg:@min-[676px]/waits:hidden">{row.product}</span>
        <span className="ml-auto flex shrink-0 items-center gap-1.5 font-medium whitespace-nowrap lg:@min-[676px]/waits:hidden">
          <WaitDot mostly={row.mostly} />
          {formatWait(row.waitMs)}
        </span>
      </span>
      <span className="text-sm lg:@min-[676px]/waits:truncate">{row.title}</span>
      <span className="hidden truncate text-xs text-muted-foreground lg:@min-[676px]/waits:block">{row.product}</span>
      <span className="hidden text-right text-sm font-medium lg:@min-[676px]/waits:block">{formatWait(row.waitMs)}</span>
      <span className="hidden justify-center lg:@min-[676px]/waits:flex">
        <WaitDot mostly={row.mostly} />
      </span>
      <span className="text-xs text-muted-foreground lg:@min-[676px]/waits:truncate">
        <span className="hidden lg:@min-[676px]/waits:inline">{desktopLine}</span>
        <span className="lg:@min-[676px]/waits:hidden">{phoneLine}</span>
      </span>
    </Link>
  );
}

/* ---------------------------------------------------------------------------
 * Flow.
 * ------------------------------------------------------------------------- */

/** A week's label under a chart: its Monday, as the canvas writes it. */
const weekLabel = (w: { monday: string }) => format(new Date(`${w.monday}T00:00:00`), "d MMM");

function FlowSection({ screen }: { screen: MetricsScreen }) {
  const { weeks, openNow } = screen.flow;
  const week = weeks[weeks.length - 1];
  const last = weeks[weeks.length - 2] ?? null;
  return (
    <>
      <SectionHead title="Flow" blurb="What went through, and how long it waited before anyone started it." />
      <div className="grid grid-cols-2 gap-3 sm:gap-4 lg:grid-cols-3">
        <ClosedTile weeks={weeks} week={week} last={last} />
        <OpenTile weeks={weeks} week={week} openNow={openNow} />
        <LeadTile weeks={weeks} week={week} last={last} />
      </div>
      <div className="grid gap-3 sm:gap-4 lg:grid-cols-2">
        <FiledAndClosed weeks={weeks} />
        <WaitingToStart weeks={weeks} />
      </div>
    </>
  );
}

type FlowTileProps = { weeks: FlowWeek[]; week: FlowWeek; last: FlowWeek | null };

function ClosedTile({ weeks, week, last }: FlowTileProps) {
  const wontDo = `${week.wontDo} won't do`;
  return (
    <Tile
      label="Closed"
      value={String(week.done)}
      unit="done"
      spark={weeks.map((w) => w.done)}
      delta={null}
      better={null}
      detail={{
        long: last ? `${wontDo} · ${last.done} done last week` : wontDo,
        short: `done · ${wontDo}`,
      }}
    />
  );
}

/**
 * Filed minus closed: what the week added to the list. A week that took
 * more off than it put on is a green bar in the sparkline, its height the
 * size of the drop (settled with AFK-495).
 */
function OpenTile({ weeks, week, openNow }: Omit<FlowTileProps, "last"> & { openNow: number }) {
  const net = (w: FlowWeek) => w.filed - (w.done + w.wontDo);
  const n = net(week);
  const counts = `${week.filed} filed, ${week.done + week.wontDo} closed`;
  return (
    <Tile
      label="Open todos"
      value={n > 0 ? `+${n}` : n < 0 ? `−${-n}` : "0"}
      spark={weeks.map((w) => Math.abs(net(w)))}
      sparkSuccess={weeks.map((w) => net(w) < 0)}
      delta={null}
      better={null}
      detail={{ long: `${counts} · ${openNow} open now`, short: counts }}
    />
  );
}

function LeadTile({ weeks, week, last }: FlowTileProps) {
  const ms = week.leadMs;
  let delta = null;
  let better: boolean | null = null;
  if (ms !== null && last?.leadMs != null) {
    const was = tileDuration(last.leadMs);
    if (tileDuration(ms) === was) delta = { long: "Level with last week", short: "Level" };
    else {
      const word = ms > last.leadMs ? "Up" : "Down";
      delta = { long: `${word} from ${was} last week`, short: `${word} from ${was}` };
      better = ms < last.leadMs;
    }
  }
  const mostly =
    week.waitingMs === null || week.workingMs === null
      ? ""
      : week.waitingMs >= week.workingMs
        ? " Waiting to start is most of it."
        : " Working is most of it.";
  const detail =
    ms === null ? "No todo that had a Do closed done this week." : `Filed to closed.${mostly}`;
  return (
    <Tile
      label="Lead time · median"
      value={ms === null ? "—" : tileDuration(ms)}
      spark={weeks.map((w) => w.leadMs)}
      delta={delta}
      better={better}
      detail={{ long: detail, short: detail }}
      className="max-lg:col-span-2"
    />
  );
}

const FLOW_MAX = 150;

export function FiledAndClosed({ weeks }: { weeks: FlowWeek[] }) {
  const peak = Math.max(0, ...weeks.flatMap((w) => [w.filed, w.done + w.wontDo])) || 1;
  return (
    <section aria-label="Filed and closed by week" className={`${panel} @container/weeks flex flex-col gap-2.5 sm:gap-3`}>
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5">
        <h3 className={cardHead}>Filed and closed</h3>
        <div className="flex gap-3.5 text-xs text-muted-foreground sm:text-2xs">
          <Legend className="rounded-[2px] bg-muted-foreground/50">Filed</Legend>
          <Legend className="rounded-[2px] bg-primary">Closed</Legend>
        </div>
      </div>
      <div className="grid grid-cols-6 items-end gap-2 @min-[480px]/weeks:gap-3.5" style={{ height: FLOW_MAX }}>
        {weeks.map((w) => {
          const closed = w.done + w.wontDo;
          return (
            <div
              key={w.monday}
              className="flex h-full items-end gap-0.5 sm:gap-[3px]"
              title={`Week of ${weekLabel(w)}: ${w.filed} filed, ${closed} closed`}
            >
              <div
                className="grow rounded-t-[2px] bg-muted-foreground/50 sm:rounded-t-[3px]"
                style={{ height: (w.filed / peak) * FLOW_MAX }}
              />
              <div
                className="grow rounded-t-[2px] bg-primary sm:rounded-t-[3px]"
                style={{ height: (closed / peak) * FLOW_MAX }}
              />
            </div>
          );
        })}
      </div>
      <div className="grid grid-cols-6 gap-2 text-center text-2xs whitespace-nowrap text-muted-foreground @min-[480px]/weeks:gap-3.5">
        {weeks.map((w) => (
          <span key={w.monday}>
            <WeekLabel monday={w.monday} />
            <span className="hidden flex-col @min-[616px]/weeks:flex">
              <span>{w.filed.toLocaleString("en-GB")} filed</span>
              <span>{(w.done + w.wontDo).toLocaleString("en-GB")} closed</span>
            </span>
          </span>
        ))}
      </div>
    </section>
  );
}

/**
 * Each week's median wait from filed to a Do starting. How long a todo took
 * once a Do started is Speed's Start to close (AFK-2373), so this card no
 * longer draws it beside the wait.
 */
function WaitingToStart({ weeks }: { weeks: FlowWeek[] }) {
  const peak = Math.max(0, ...weeks.map((w) => w.waitingMs ?? 0)) || 1;
  return (
    <section aria-label="Waiting to start by week" className={`${panel} flex flex-col gap-2.5 sm:gap-3`}>
      <h3 className={cardHead}>Waiting to start · median</h3>
      <div className="flex flex-col gap-2.5 sm:pt-1">
        {weeks.map((w) => (
          <div
            key={w.monday}
            className="grid grid-cols-[52px_minmax(0,1fr)_4.5rem] items-center gap-x-2 text-sm whitespace-nowrap sm:grid-cols-[48px_minmax(0,1fr)_5rem] sm:gap-x-2.5 sm:text-xs"
          >
            <span className="text-muted-foreground">{weekLabel(w)}</span>
            <div className="flex h-2.5 sm:h-3">
              {w.waitingMs !== null && (
                <div className="rounded-[2px] bg-muted-foreground/50" style={{ width: `${(w.waitingMs / peak) * 100}%` }} />
              )}
            </div>
            <span className="text-right text-muted-foreground">{w.waitingMs === null ? "—" : formatWait(w.waitingMs)}</span>
          </div>
        ))}
      </div>
    </section>
  );
}

/* ---------------------------------------------------------------------------
 * Speed (AFK-2373): how long a todo took once a Do started on it, and where
 * the time went. Every figure is `line-speed.ts`'s; the screen only lays it
 * out. Peach is the bad way and green the good in the tiles; in *Where the
 * time went* peach is waiting on you, as on *Without anyone*, and Held grey.
 * ------------------------------------------------------------------------- */

/** A duration in Speed's words: "under a minute", then as `formatWait` writes it. */
export function formatSpeed(ms: number): string {
  return ms < 60_000 ? "under a minute" : formatWait(ms);
}

/**
 * A duration as every tile words it, figure and move alike (AFK-3734): "< 1 min",
 * "40 min", "5.5 h", "26 h", and from 48 hours days and hours, "6 d 12 h". A true
 * zero reads "0 min", and each unit takes over at the rounded figure, so no tile
 * reads "60 min" or "48 h". The spaces in "< 1 min" and the days form are
 * non-breaking, so no figure wraps from its unit.
 */
export function tileDuration(ms: number): string {
  if (ms <= 0) return "0 min";
  if (ms < 60_000) return "<\u00a01\u00a0min";
  const min = Math.round(ms / 60_000);
  if (min < 60) return `${min} min`;
  const h = ms / HOUR;
  if (h < 9.95) return `${h.toFixed(1).replace(/\.0$/, "")} h`;
  const whole = Math.round(h);
  if (whole < 48) return `${whole} h`;
  const d = Math.floor(whole / 24);
  return whole % 24 === 0 ? `${d}\u00a0d` : `${d}\u00a0d ${whole % 24}\u00a0h`;
}

/** A check's time, to the second: "< 1 s", "11 s", "7 min 12 s", each number held to its unit so a narrow cell breaks between them. */
export function formatCheck(ms: number): string {
  const s = Math.round(ms / 1000);
  if (ms < 1000) return "<\u00a01\u00a0s";
  return s < 60 ? `${s}\u00a0s` : `${Math.floor(s / 60)}\u00a0min ${s % 60}\u00a0s`;
}

/** How a duration moved on last week, in `fmt`'s words; lower is better. */
export function durationDelta(now: number | null, before: number | null, fmt: (ms: number) => string, short: (d: number) => string) {
  if (now === null || before === null) return { delta: null, better: null };
  const was = fmt(before);
  if (fmt(now) === was) return { delta: { long: "Level with last week", short: "Level" }, better: null };
  const word = now > before ? "Up" : "Down";
  return {
    delta: { long: `${word} from ${was} last week`, short: `${word} ${short(Math.abs(now - before))}` },
    better: now < before,
  };
}

/** A speed tile's short move on a phone: "Level" as it is, a move keeping its "from" ("Up from 54 min"). */
export function speedShort(moved: ReturnType<typeof durationDelta>): string {
  if (!moved.delta) return "";
  return moved.better === null ? moved.delta.short : moved.delta.long.replace(/ last week$/, "");
}

const PART_LABEL: Record<SpeedPartKey, { label: string; sub?: string }> = {
  atWork: { label: "A Do at work" },
  verify: { label: "Verify" },
  queue: { label: "In the lander's queue" },
  landing: { label: "Landing" },
  landingAgain: { label: "Landing again", sub: "After a conflict or a failed check" },
  waitingOnYou: { label: "Waiting on you" },
  held: { label: "Held", sub: "On a delivery, another todo or a time" },
};

function SpeedSection({ screen }: { screen: MetricsScreen }) {
  const { weeks } = screen.speed;
  const week = weeks[weeks.length - 1];
  const last = weeks[weeks.length - 2] ?? null;
  return (
    <div id="speed" className="flex scroll-mt-4 flex-col gap-3 sm:gap-4">
      <SectionHead title="Speed" blurb="How long a todo took once a Do started on it, and where the time went." />
      <div className="grid grid-cols-2 gap-3 sm:gap-4 lg:grid-cols-4">
        <StartToCloseTile weeks={weeks} week={week} last={last} />
        <LandToLandedTile weeks={weeks} week={week} last={last} />
        <FirstTimeTile weeks={weeks} week={week} last={last} />
        <SlowestCheckTile weeks={weeks} week={week} last={last} />
      </div>
      <WhereTheTimeWent screen={screen} />
      <SpeedByDay screen={screen} />
      <ChecksByDay screen={screen} />
    </div>
  );
}

type SpeedTileProps = { weeks: SpeedWeek[]; week: SpeedWeek; last: SpeedWeek | null };

const LANDINGS_NOT_RECORDED = notRecorded(LANDINGS_RECORDED_FROM);

function StartToCloseTile({ weeks, week, last }: SpeedTileProps) {
  const ms = week.startToCloseMs;
  const moved = durationDelta(ms, last?.startToCloseMs ?? null, tileDuration, tileDuration);
  return (
    <Tile
      label="Start to close · median"
      shortLabel="Start to close"
      value={ms === null ? "—" : tileDuration(ms)}
      spark={weeks.map((w) => w.startToCloseMs)}
      delta={moved.delta && { long: moved.delta.long, short: speedShort(moved) }}
      better={moved.better}
      detail={
        ms === null
          ? { long: "No todo that had a Do closed done this week.", short: "None done." }
          : { long: `First Do to closed, over ${plural(week.done, "todo")} done.`, short: `Median, ${plural(week.done, "todo")}` }
      }
    />
  );
}

function LandToLandedTile({ weeks, week, last }: SpeedTileProps) {
  const ms = week.landToLandedMs;
  const moved = durationDelta(ms, last?.landToLandedMs ?? null, tileDuration, tileDuration);
  return (
    <Tile
      label="Land to landed · median"
      shortLabel="Land to landed"
      value={ms === null ? "—" : tileDuration(ms)}
      spark={weeks.map((w) => w.landToLandedMs)}
      delta={moved.delta && { long: moved.delta.long, short: speedShort(moved) }}
      better={moved.better}
      detail={
        !week.recorded
          ? { long: LANDINGS_NOT_RECORDED, short: LANDINGS_NOT_RECORDED }
          : ms === null
            ? { long: "Nothing landed this week.", short: "Nothing landed." }
            : {
                long: `From asking to land until main has it, over ${plural(week.landed, "landing")}.`,
                short: `Median, ${plural(week.landed, "landing")}`,
              }
      }
    />
  );
}

function FirstTimeTile({ weeks, week, last }: SpeedTileProps) {
  const rate = (w: SpeedWeek | null) => (w && w.recorded ? pct(w.firstTime.first, w.firstTime.todos) : null);
  const now = rate(week);
  const moved = pointsDelta(now, rate(last));
  const { first, todos } = week.firstTime;
  return (
    <Tile
      label="Landed first time"
      shortLabel="First time"
      value={now === null ? "—" : `${now}%`}
      spark={weeks.map(rate)}
      delta={moved?.delta ?? null}
      better={moved ? (moved.d === 0 ? null : moved.d > 0) : null}
      detail={
        !week.recorded
          ? { long: LANDINGS_NOT_RECORDED, short: LANDINGS_NOT_RECORDED }
          : todos === 0
            ? { long: "No todo done this week made a landing.", short: "None landed." }
            : { long: `${first} of ${plural(todos, "todo")} landed at their first try.`, short: `${first} of ${todos} landed` }
      }
    />
  );
}

function SlowestCheckTile({ weeks, week, last }: SpeedTileProps) {
  const slowest = week.slowestCheck;
  const ms = slowest?.medianMs ?? null;
  // On a phone the figure keeps the desk's precision, so "Up 20 s" reads off it.
  const moved = durationDelta(ms, last?.slowestCheck?.medianMs ?? null, formatCheck, formatCheck);
  return (
    <Tile
      label="Slowest check · median"
      shortLabel="Slowest check"
      value={ms === null ? "—" : formatCheck(ms)}
      spark={weeks.map((w) => w.slowestCheck?.medianMs ?? null)}
      delta={moved.delta}
      better={moved.better}
      detail={
        !week.recorded
          ? { long: LANDINGS_NOT_RECORDED, short: LANDINGS_NOT_RECORDED }
          : !slowest
            ? { long: "No check passed this week.", short: "No check passed." }
            : {
                long: `The ${slowest.name} in ${slowest.repo}, over ${plural(slowest.passed, "run")} that passed.`,
                short: `The ${slowest.name} in ${slowest.repo}`,
              }
      }
    />
  );
}

function WhereTheTimeWent({ screen }: { screen: MetricsScreen }) {
  const { todos, rows } = screen.speed.parts;
  const peak = Math.max(0, ...rows.map((r) => r.medianMs ?? 0)) || 1;
  const when = screen.week.current ? "this week" : "that week";
  return (
    <section aria-label="Where the time went" className={`${panel} flex flex-col gap-2.5 sm:gap-3`}>
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <h3 className={cardHead}>Where the time went · median</h3>
        <span className="text-xs text-muted-foreground sm:text-2xs">Over the todos done {when}</span>
      </div>
      {todos === 0 ? (
        <p className="text-sm text-muted-foreground">No todo that had a Do closed done {when}.</p>
      ) : (
        <table className="w-full text-sm sm:text-xs">
          <thead className="text-xs text-muted-foreground sm:text-2xs">
            <tr>
              <th scope="col" className="pb-1.5 text-left font-normal">Part</th>
              <th scope="col" className="w-full pb-1.5 max-lg:hidden">
                <span className="sr-only">Share</span>
              </th>
              <th scope="col" className="pb-1.5 pl-3 text-right font-normal">Median</th>
              <th scope="col" className="pb-1.5 pl-3 text-right font-normal max-lg:hidden">Todos</th>
              <th scope="col" className="pb-1.5 pl-3 text-right font-normal whitespace-nowrap max-lg:hidden">9 in 10 within</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => {
              const { label, sub } = PART_LABEL[r.part];
              const bar = (
                <span className="flex h-2 overflow-hidden rounded-full bg-secondary">
                  <span
                    className={
                      r.part === "waitingOnYou" ? "bg-warning" : r.part === "held" ? "bg-muted-foreground/50" : "bg-primary"
                    }
                    style={{ width: `${((r.medianMs ?? 0) / peak) * 100}%` }}
                  />
                </span>
              );
              return (
                <tr key={r.part} className="align-middle">
                  <th scope="row" className="py-1.5 pr-3 text-left font-normal lg:whitespace-nowrap">
                    {label}
                    {sub && <span className="block text-xs text-muted-foreground max-lg:hidden sm:text-2xs">{sub}</span>}
                    <span className="mt-1.5 block lg:hidden">{bar}</span>
                  </th>
                  <td className="py-1.5 max-lg:hidden">{bar}</td>
                  <td className="py-1.5 pl-3 text-right whitespace-nowrap max-lg:align-top">{r.medianMs === null ? "—" : formatSpeed(r.medianMs)}</td>
                  <td className="py-1.5 pl-3 text-right text-muted-foreground max-lg:hidden">{r.todos}</td>
                  <td className="py-1.5 pl-3 text-right whitespace-nowrap text-muted-foreground max-lg:hidden">
                    {r.p90Ms === null ? "—" : formatSpeed(r.p90Ms)}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
      <p className="text-xs text-muted-foreground sm:text-2xs">
        Each part&rsquo;s median is over the todos that had it, so the parts don&rsquo;t add up to the whole.
      </p>
    </section>
  );
}

/** A day's installs, latest first: at most two, then how many more. */
function Installs({ installs }: { installs: SpeedDay["installs"] }) {
  if (installs.length === 0) return null;
  const latest = [...installs].reverse();
  return (
    <span className="mt-0.5 flex flex-col text-xs font-normal text-info sm:text-2xs">
      {latest.slice(0, 2).map((x) => (
        <span key={x.version} className="flex items-start gap-1">
          <Package aria-hidden className="mt-px size-3 shrink-0" />
          Installed {x.version} at {format(new Date(x.at), "HH:mm")}
        </span>
      ))}
      {latest.length > 2 && <span className="pl-4">and {latest.length - 2} more</span>}
    </span>
  );
}

const dash = <span className="text-muted-foreground">—</span>;

/** `formatSpeed` with each number held to its unit, for a cell that wraps at its spaces: "9\u00a0min", "under a minute". */
const speedKept = (ms: number) => formatSpeed(ms).replace(/(\d) (min|h)\b/g, "$1\u00a0$2");

function SpeedByDay({ screen }: { screen: MetricsScreen }) {
  // Below `lg` the figures wrap at their spaces, "under a minute" over two
  // lines, so the three columns fit a 320pt panel (AFK-9831); each number
  // keeps its unit, and a row reads from the top, every figure on its
  // date's line. From `lg` each of the nine columns keeps one line, as before.
  const cell = "py-2 pl-2 text-right sm:pl-3 lg:whitespace-nowrap";
  const wide = `${cell} max-lg:hidden`;
  const head = "pb-1.5 pl-2 text-right font-normal sm:pl-3 lg:whitespace-nowrap";
  return (
    <section aria-label="By day" className={`${panel} flex flex-col gap-2`}>
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <h3 className={cardHead}>By day</h3>
        <span className="text-2xs text-muted-foreground max-lg:hidden">Landings by how they ended</span>
      </div>
      <table className="w-full text-sm sm:text-xs">
        <thead className="text-xs text-muted-foreground sm:text-2xs">
          <tr className="border-b border-border">
            <th scope="col" className="pb-1.5 text-left font-normal">Day</th>
            <th scope="col" className={`${head} max-lg:hidden`}>Done</th>
            <th scope="col" className={head}>Start to close</th>
            <th scope="col" className={head}>Land to landed</th>
            <th scope="col" className={`${head} max-lg:hidden`}>In the queue</th>
            <th scope="col" className={`${head} max-lg:hidden`}>Slowest check</th>
            <th scope="col" className={`${head} max-lg:hidden`}>Landed</th>
            <th scope="col" className={`${head} max-lg:hidden`}>Conflict</th>
            <th scope="col" className={`${head} max-lg:hidden`}>Failed</th>
          </tr>
        </thead>
        <tbody>
          {screen.speed.days.map((d) => {
            const land = (v: React.ReactNode) => (d.future || !d.recorded ? dash : v);
            return (
              <tr key={d.date} className="border-b border-border/50 align-top last:border-b-0 lg:align-middle">
                <th scope="row" className="py-2 text-left font-normal">
                  <span className="whitespace-nowrap">{format(new Date(`${d.date}T00:00:00`), "EEE d MMM")}</span>
                  {d.today && <span className="block text-xs text-muted-foreground sm:text-2xs">So far</span>}
                  <Installs installs={d.installs} />
                </th>
                <td className={wide}>{d.future ? dash : d.done}</td>
                <td className={cell}>{d.future || d.startToCloseMs === null ? dash : speedKept(d.startToCloseMs)}</td>
                <td className={cell}>{land(d.landToLandedMs === null ? dash : speedKept(d.landToLandedMs))}</td>
                <td className={wide}>{land(d.queueMs === null ? dash : formatSpeed(d.queueMs))}</td>
                <td className={wide}>{land(d.slowestCheck ? formatCheck(d.slowestCheck.medianMs) : dash)}</td>
                <td className={wide}>{land(d.landed)}</td>
                <td className={`${wide} text-muted-foreground`}>{land(d.conflict)}</td>
                <td className={`${wide} ${d.failed > 0 ? "text-destructive" : ""}`}>{land(d.failed)}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </section>
  );
}

const DAY_NAMES = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];

/** "afk · 532 test files on Saturday, 482 on Monday": the first and last days that counted any. */
function testFilesLine(c: SpeedCheck): string | null {
  const had = c.testFiles.flatMap((n, i) => (n === null ? [] : [{ n, day: DAY_NAMES[i] }]));
  if (had.length === 0) return null;
  const lastDay = had[had.length - 1];
  return had.length === 1
    ? `${plural(lastDay.n, "test file")} on ${lastDay.day}`
    : `${plural(lastDay.n, "test file")} on ${lastDay.day}, ${had[0].n} on ${had[0].day}`;
}

/** "afk and afk-deploy", "a, b and c". */
const listed = (xs: string[]) => (xs.length < 2 ? xs.join("") : `${xs.slice(0, -1).join(", ")} and ${xs[xs.length - 1]}`);

function ChecksByDay({ screen }: { screen: MetricsScreen }) {
  const { checks } = screen.speed;
  const shown = checks.filter((c) => (c.weekMs ?? 0) >= 1000);
  const quick = checks.filter((c) => (c.weekMs ?? 0) < 1000);
  // At a client or All, rows group by product, then repo.
  const grouped = screen.scope?.kind !== "product";
  const cell = "py-2 pl-2 text-right sm:pl-3 lg:whitespace-nowrap";
  const day = `${cell} max-lg:hidden`;
  const head = "pb-1.5 pl-2 text-right font-normal sm:pl-3 lg:whitespace-nowrap";
  const lostLine = "Lost: runs ended by an error, a timeout, a stop or a lost worker, not by the change, so the landing went round again.";
  let product: string | null = null;
  return (
    <section aria-label="Checks, median by day" className={`${panel} flex flex-col gap-2`}>
      <div className="flex flex-col gap-1 lg:flex-row lg:items-baseline lg:justify-between lg:gap-3">
        <h3 className={cardHead}>Checks · median by day</h3>
        <span className="text-xs text-muted-foreground sm:text-2xs">{lostLine}</span>
      </div>
      {!screen.speed.weeks[screen.speed.weeks.length - 1].recorded ? (
        <p className="text-sm text-muted-foreground">{LANDINGS_NOT_RECORDED}</p>
      ) : checks.length === 0 ? (
        <p className="text-sm text-muted-foreground">No check ran {screen.week.current ? "this week" : "that week"}.</p>
      ) : (
        <>
          {shown.length > 0 && (
            <table className="w-full text-sm sm:text-xs">
              <thead className="text-xs text-muted-foreground sm:text-2xs">
                <tr className="border-b border-border">
                  <th scope="col" className="pb-1.5 text-left font-normal">Check</th>
                  {DAY_NAMES.map((d) => (
                    <th key={d} scope="col" className={`${head} max-lg:hidden`}>
                      <abbr title={d} className="no-underline">{d.slice(0, 3)}</abbr>
                    </th>
                  ))}
                  <th scope="col" className={head}>The week</th>
                  <th scope="col" className={head}>Last week</th>
                  <th scope="col" className={head}>Lost</th>
                </tr>
              </thead>
              <tbody>
                {shown.flatMap((c) => {
                  const rows: React.ReactNode[] = [];
                  if (grouped && c.product !== product) {
                    product = c.product;
                    rows.push(
                      <tr key={`product ${c.productId}`}>
                        <th scope="colgroup" colSpan={11} className="pt-3 pb-1 text-left text-xs font-medium sm:text-2xs">
                          {c.product}
                        </th>
                      </tr>,
                    );
                  }
                  const files = testFilesLine(c);
                  rows.push(
                    <tr key={`${c.productId} ${c.repo} ${c.name}`} className="border-b border-border/50 align-middle last:border-b-0">
                      <th scope="row" className="py-2 text-left font-normal">
                        {c.name}
                        <span className="block text-xs text-muted-foreground sm:text-2xs">
                          {c.repo}
                          {files && <span className="max-lg:hidden"> · {files}</span>}
                        </span>
                      </th>
                      {c.days.map((ms, i) => (
                        <td key={i} className={day}>
                          {ms === null ? dash : formatCheck(ms)}
                        </td>
                      ))}
                      <td className={`${cell} font-medium`}>{c.weekMs === null ? dash : formatCheck(c.weekMs)}</td>
                      <td className={`${cell} text-muted-foreground`}>{c.lastWeekMs === null ? dash : formatCheck(c.lastWeekMs)}</td>
                      <td className={`${cell} text-muted-foreground`}>
                        {c.lost} of {c.runs}
                      </td>
                    </tr>,
                  );
                  return rows;
                })}
              </tbody>
            </table>
          )}
          {quick.length > 0 && (
            <p className="text-xs text-muted-foreground sm:text-2xs">
              {quick.length === 1
                ? `${shown.length ? "1 more check" : "1 check"}, in ${quick[0].repo}, finishes in under a second.`
                : `${shown.length ? `${quick.length} more checks` : `${quick.length} checks`}, in ${listed([...new Set(quick.map((c) => c.repo))])}, finish in under a second.`}
            </p>
          )}
        </>
      )}
    </section>
  );
}

/* ---------------------------------------------------------------------------
 * Asks (AFK-464): what reached you as an ask, and what came back as work.
 * ------------------------------------------------------------------------- */

function AsksSection({ screen }: { screen: MetricsScreen }) {
  return (
    <>
      <SectionHead
        title="Asks"
        blurb="What only you could do, by the wall that made it yours, how many turned out to be work, and the questions that handed you an act."
      />
      <AsksByWeek weeks={screen.asks.weeks} />
      <HandsByWeek weeks={screen.asks.weeks} />
    </>
  );
}

/** The walls a week's filed asks hit, in the four walls' order, then any filed before the gate. */
function sayWalls(w: AsksWeek): string[] {
  const parts = ASK_WALLS.filter((wall) => w.byWall[wall] > 0).map((wall) => `${w.byWall[wall]} ${WALL_LABEL[wall].toLowerCase()}`);
  if (w.byWall.none > 0) parts.push(`${w.byWall.none} with no wall`);
  return parts;
}

/**
 * A run of parts, each whole on its line: a line breaks between them, and
 * inside one only where the cell is narrower than the part (AFK-11722).
 */
function Parts({ parts, lead = false }: { parts: string[]; lead?: boolean }) {
  return parts.map((part, i) => (
    <span key={part}>
      {i > 0 || lead ? " " : ""}
      <span className="inline-block">{i > 0 || lead ? `· ${part}` : part}</span>
    </span>
  ));
}

/** A week's walls, or a dash where it had none. */
function Walls({ parts }: { parts: string[] }) {
  return parts.length ? <Parts parts={parts} /> : "—";
}

/**
 * Asks by week's desk tracks: the week, Filed, Done, Handed back and Walls,
 * whose 11.5rem holds its widest part, *12 kept for a named person*, at
 * 15px. The walls keep a track of their own only where the panel's content
 * holds the floors and the four 12px gaps, 31rem, and go to a line beneath
 * the week's figures below it, as on a phone (AFK-11722); a test reads it back.
 */
export const ASKS_FLOORS = ["48px", "3.5rem", "3.5rem", "6.5rem", "11.5rem"];
export const ASKS_COLS = "sm:@min-[496px]/asks:grid-cols-[48px_3.5rem_3.5rem_6.5rem_minmax(11.5rem,1fr)]";

export function AsksByWeek({ weeks }: { weeks: AsksWeek[] }) {
  const cols = `grid-cols-[3.75rem_2.5rem_2.5rem_minmax(0,1fr)] sm:grid-cols-[48px_3.5rem_3.5rem_minmax(0,1fr)] ${ASKS_COLS} gap-x-3 whitespace-nowrap`;
  return (
    <section aria-label="Asks by week" className={`${panel} @container/asks flex flex-col gap-1`}>
      <div className={`grid border-b border-border pb-1.5 text-2xs text-muted-foreground ${cols}`}>
        <span>Week</span>
        <span className="text-right">Filed</span>
        <span className="text-right">Done</span>
        <span className="sm:@min-[496px]/asks:text-right">Handed back</span>
        <span className="hidden sm:@min-[496px]/asks:block">Walls</span>
      </div>
      {weeks.map((w) => (
        <div
          key={w.monday}
          className={`grid items-baseline gap-y-0.5 border-b border-border/50 py-2 text-sm last:border-b-0 sm:py-1.5 sm:text-xs ${cols}`}
        >
          <span className="text-muted-foreground">{weekLabel(w)}</span>
          <span className="text-right">{w.filed}</span>
          <span className="text-right">{w.done}</span>
          <span className="whitespace-normal sm:@min-[496px]/asks:text-right">
            {w.handedBack}
            <span className="text-muted-foreground">
              <Parts parts={redirects(w)} lead />
            </span>
          </span>
          <span className="col-start-2 -col-end-1 whitespace-normal text-muted-foreground sm:@min-[496px]/asks:col-auto">
            <Walls parts={sayWalls(w)} />
          </span>
        </div>
      ))}
    </section>
  );
}

/**
 * What follows a week's hand-backs: how many a person handed back, and the
 * send-backs and declines beside them (AFK-864), the user's other answers
 * that change the plan.
 */
function redirects(w: AsksWeek): string[] {
  const parts = w.handedBack > 0 ? [`${w.handedBackByYou} by a person`] : [];
  if (w.sentBack > 0) parts.push(`${w.sentBack} sent back`);
  if (w.declined > 0) parts.push(`${w.declined} declined`);
  return parts;
}

/** The walls a week's hand-overs named, in the four walls' order. */
function sayHandWalls(w: AsksWeek): string[] {
  return ASK_WALLS.filter((wall) => w.handsByWall[wall] > 0).map((wall) => `${w.handsByWall[wall]} ${WALL_LABEL[wall].toLowerCase()}`);
}

/**
 * Hand-overs (AFK-566): the questions a session put to you that handed you
 * an act, by wall. Below `sm` the walls go to a line beneath the week's
 * figures (AFK-11722).
 */
export function HandsByWeek({ weeks }: { weeks: AsksWeek[] }) {
  const cols =
    "grid-cols-[3.75rem_3.5rem_minmax(0,1fr)] sm:grid-cols-[48px_6.5rem_minmax(0,1fr)] gap-x-3 whitespace-nowrap";
  return (
    <section aria-label="Hand-overs by week" className={`${panel} flex flex-col gap-1`}>
      <div className={`grid border-b border-border pb-1.5 text-2xs text-muted-foreground ${cols}`}>
        <span>Week</span>
        <span className="text-right">Handed you</span>
        <span className="max-sm:hidden">Walls</span>
      </div>
      {weeks.map((w) => (
        <div
          key={w.monday}
          className={`grid items-baseline gap-y-0.5 border-b border-border/50 py-2 text-sm last:border-b-0 sm:py-1.5 sm:text-xs ${cols}`}
        >
          <span className="text-muted-foreground">{weekLabel(w)}</span>
          <span className="text-right">{w.handsPut}</span>
          <span className="whitespace-normal text-muted-foreground max-sm:col-start-2 max-sm:-col-end-1">
            <Walls parts={sayHandWalls(w)} />
          </span>
        </div>
      ))}
    </section>
  );
}

/* ---------------------------------------------------------------------------
 * Unit cost.
 * ------------------------------------------------------------------------- */

function UnitCostSection({ screen, scope }: { screen: MetricsScreen; scope: Scope }) {
  return (
    <>
      <SectionHead
        title="Unit cost"
        blurb={
          <>
            What a finished todo costs, in dollars at list price. On an account billed per token they&rsquo;re
            real money, on the bill; on a Claude subscription they&rsquo;re what the same work would cost per token.
            Where the dollars went is on{" "}
            <Link href={pageHref("spend", scope)} className="underline-offset-2 hover:underline">
              Spend
            </Link>
            .
          </>
        }
      />
      <div className={`grid gap-3 sm:gap-4 ${UNIT_COST_SPLIT}`}>
        <CostPerTodo screen={screen} />
        <OverheadCard overhead={screen.unitCost.overhead} />
      </div>
    </>
  );
}

const usd = (n: number | null) => (n === null ? "—" : formatSpendUsd(n));

/**
 * The least each of Cost per done todo's desk tracks keeps: the glyph, the
 * kind 5rem, which holds *Research* whole, Done, this week, the sparkline
 * and the first week. The desk row draws only from `lg`, where the panel's
 * content holds the floors and the five 12px gaps, 486px, and the rows
 * stack below it (AFK-11722); a test reads it back.
 */
export const KIND_FLOORS = ["18px", "5rem", "4rem", "4.5rem", "6rem", "6rem"];
export const KIND_COLS = "lg:@min-[486px]/kinds:grid-cols-[18px_minmax(5rem,1fr)_4rem_4.5rem_6rem_6rem]";

/**
 * Cost per done todo beside Overhead, at 1.4 to 1 above their floors, only
 * where Metrics' column holds the desk table with its panel's padding and
 * border (520px), the 16px gap and Overhead's own floor: its two columns of
 * parts whole, *Classifier and evals $1,400* among them, in 22.5rem, with its
 * padding and border (394px). That is 930px; below it they stack (AFK-11722).
 */
export const UNIT_COST_SPLIT = "@min-[930px]/metrics:grid-cols-[minmax(520px,1.4fr)_minmax(394px,1fr)] @min-[930px]/metrics:items-start";

export function CostPerTodo({ screen }: { screen: MetricsScreen }) {
  const first = screen.withoutYou.weeks[0];
  const cols = `grid-cols-[18px_minmax(0,1fr)_3rem_4rem] gap-x-2.5 lg:@min-[486px]/kinds:gap-x-3 ${KIND_COLS}`;
  return (
    <section aria-label="Cost per done todo" className={`${panel} @container/kinds flex flex-col gap-1`}>
      <h3 className={`${cardHead} mb-1`}>Cost per done todo · median</h3>
      <div className={`hidden border-b border-border pb-1.5 text-2xs text-muted-foreground lg:@min-[486px]/kinds:grid ${cols}`}>
        <span />
        <span>Kind</span>
        <span className="text-right">Done</span>
        <span className="text-right">{weekWord(screen)}</span>
        <span>6 weeks</span>
        <span className="text-right">Week of {format(new Date(`${first.monday}T00:00:00`), "d MMM")}</span>
      </div>
      {screen.unitCost.kinds.map((k) => (
        <KindCostRow key={k.kind} row={k} cols={cols} />
      ))}
    </section>
  );
}

function KindCostRow({ row, cols }: { row: UnitCostKind; cols: string }) {
  const now = row.medians[row.medians.length - 1];
  const done = row.counts[row.counts.length - 1];
  // A kind a later release wrote reads as no kind (2.5).
  const known = toTodoKind(row.kind);
  const label = known ? TODO_KIND_LABEL[known] : "no kind";
  return (
    <div className={`grid items-center border-b border-border/50 py-2 last:border-b-0 lg:@min-[486px]/kinds:py-1.5 ${cols}`}>
      <KindGlyph kind={row.kind} />
      <span className="text-sm first-letter:uppercase">
        {label}{" "}
        <span className="inline-block text-muted-foreground lg:@min-[486px]/kinds:hidden">· {done}</span>
      </span>
      <span className="hidden text-right text-sm text-muted-foreground lg:@min-[486px]/kinds:block">{done}</span>
      <span className={`order-last text-right text-sm font-medium lg:@min-[486px]/kinds:order-none ${now === null ? "text-muted-foreground" : ""}`}>
        {usd(now)}
      </span>
      <Sparkline values={row.medians} small />
      <span className="hidden text-right text-sm text-muted-foreground lg:@min-[486px]/kinds:block">{usd(row.medians[0])}</span>
    </div>
  );
}

/* ---------------------------------------------------------------------------
 * Verify (AFK-1748): how a Do's Verify rounds went. Neither way is better on
 * its face, since a Verify that never sends back may be missing what it
 * should catch, so nothing here is green or peach.
 * ------------------------------------------------------------------------- */

function VerifySection({ screen }: { screen: MetricsScreen }) {
  const { weeks } = screen.verify;
  const week = weeks[weeks.length - 1];
  const last = weeks[weeks.length - 2] ?? null;
  return (
    <>
      <SectionHead
        title="Verify"
        blurb="How the second look before landing went: how often it sent a change back, how many rounds a change took, and what it cost."
      />
      <div className="grid grid-cols-2 gap-3 sm:gap-4 lg:grid-cols-3">
        <SendBackTile weeks={weeks} week={week} last={last} />
        <RoundsTile weeks={weeks} week={week} />
        <VerifyCostTile weeks={weeks} week={week} />
      </div>
    </>
  );
}

type VerifyTileProps = { weeks: VerifyWeek[]; week: VerifyWeek; last?: VerifyWeek | null };

function SendBackTile({ weeks, week, last }: VerifyTileProps) {
  const rate = pct(week.sentBack, week.rounds);
  const moved = pointsDelta(rate, last ? pct(last.sentBack, last.rounds) : null);
  const line =
    week.rounds === 0
      ? "No Verify round reached a verdict this week."
      : `${week.sentBack} of ${plural(week.rounds, "round")} sent back.`;
  return (
    <Tile
      label="Send-back rate"
      value={rate === null ? "—" : `${rate}%`}
      spark={weeks.map((w) => pct(w.sentBack, w.rounds))}
      delta={moved?.delta ?? null}
      better={null}
      detail={{ long: line, short: line }}
    />
  );
}

const perChange = (w: VerifyWeek) => (w.passed === 0 ? null : w.passedRounds / w.passed);

function RoundsTile({ weeks, week }: VerifyTileProps) {
  const n = perChange(week);
  return (
    <Tile
      label="Rounds per change"
      value={n === null ? "—" : n.toFixed(1)}
      spark={weeks.map(perChange)}
      delta={null}
      better={null}
      detail={
        week.passed === 0
          ? { long: "No change passed a Verify this week.", short: "None passed." }
          : {
              long: `${plural(week.passed, "change")} passed in ${plural(week.passedRounds, "round")}.`,
              short: `${plural(week.passed, "change")}, ${plural(week.passedRounds, "round")}.`,
            }
      }
    />
  );
}

function VerifyCostTile({ weeks, week }: VerifyTileProps) {
  return (
    <Tile
      label="Verify cost per done todo · median"
      value={usd(week.costMedianUsd)}
      spark={weeks.map((w) => w.costMedianUsd)}
      delta={null}
      better={null}
      detail={
        week.verifiedDone === 0
          ? { long: "No todo with a Verify closed done this week.", short: "None done." }
          : {
              long: `Over ${plural(week.verifiedDone, "done todo")} that had a Verify.`,
              short: `Over ${plural(week.verifiedDone, "done todo")}.`,
            }
      }
      className="max-lg:col-span-2"
    />
  );
}

/** The two groups Spend splits a week into, in Spend's colours: sessions take *todos*' mauve. */
const OVERHEAD_PARTS: { key: keyof Omit<Overhead, "lastWeekShare">; swatch: SpendKind; label: string }[] = [
  { key: "sessionsUsd", swatch: "todos", label: "Sessions" },
  { key: "otherUsd", swatch: "other", label: "Classifier and evals" },
];

function share(fraction: number): string {
  const p = fraction * 100;
  return p > 0 && p < 1 ? "<1%" : `${Math.round(p)}%`;
}

function OverheadCard({ overhead }: { overhead: Overhead }) {
  const total = OVERHEAD_PARTS.reduce((n, p) => n + overhead[p.key], 0);
  return (
    <section aria-label="Overhead" className={`${panel} flex flex-col gap-2.5`}>
      <h3 className={cardHead}>Overhead</h3>
      {total === 0 ? (
        <p className="text-sm text-muted-foreground">Nothing was spent this week.</p>
      ) : (
        <>
          <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
            <span className="text-[28px] leading-none font-semibold sm:text-3xl">
              {share((total - overhead.sessionsUsd) / total)}
            </span>
            <span className="text-sm text-muted-foreground sm:text-xs">
              of {formatSpendUsd(total, "whole")} wasn&rsquo;t a session
              {overhead.lastWeekShare !== null && (
                <span className="max-sm:hidden"> · {share(overhead.lastWeekShare)} last week</span>
              )}
            </span>
          </div>
          <div className="flex h-2.5 gap-0.5 overflow-hidden rounded-[3px]">
            {OVERHEAD_PARTS.filter((p) => overhead[p.key] > 0).map((p) => (
              <Swatch
                key={p.key}
                kind={p.swatch}
                className="h-full"
                style={{ width: `${(overhead[p.key] / total) * 100}%` }}
              />
            ))}
          </div>
          <div className="grid gap-x-4 gap-y-1 text-sm sm:grid-cols-2 sm:text-xs">
            {OVERHEAD_PARTS.map((p) => (
              <span key={p.key} className="flex items-center gap-1.5">
                <Swatch kind={p.swatch} className="size-2 shrink-0 rounded-[2px]" />
                {p.label}
                <span className="ml-auto text-muted-foreground">{formatSpendUsd(overhead[p.key], "whole")}</span>
              </span>
            ))}
          </div>
        </>
      )}
    </section>
  );
}
