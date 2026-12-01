"use client";

import Link from "next/link";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { format } from "date-fns/format";
import { formatDistanceToNowStrict } from "date-fns/formatDistanceToNowStrict";
import { useDetail, useUrlState } from "@/lib/client-data";
import { type BudgetPeriodStatus, type SpendDay, type SpendScreen, type SpendWindow } from "@/lib/domain/chrome-status";
import { PROVIDER_LABEL } from "@/lib/domain/clients";
import { type SpendKind } from "@/lib/domain/spend";
import { pageHref, scopeParams, type PageScope } from "@/lib/scope";
import { formatCredits } from "@/lib/spend-format";
import {
  collapseProducts,
  formatSpendUsd,
  KIND_LABEL,
  KINDS,
  OTHER_HATCH,
  parseDayKey,
  segmentWidths,
} from "@/lib/spend-figures";
import { Button } from "@/components/ui/button";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import Loading from "./Loading";
import PageHeader from "./PageHeader";
import SpendList from "./SpendList";

/**
 * Spend (AFK-317): who used the week.
 *
 * One of a Claude account's own seven-day windows — not a calendar week; the
 * default's resets Monday night — cut by kind, by day, by product and by what
 * it went on. One account at a time (AFK-429), behind a switcher that shows
 * only once a second account has reported.
 * Every figure is dollars at API list price (AFK-914). How much of a
 * subscription's limit is used lives on Settings › Claude accounts and the
 * status bar's meter, never here.
 *
 * **Colour means kind and nothing else here** — mauve todos, blue
 * explorations, hatched other — in the legend, the day bars and each
 * product's bar.
 *
 * **A paid account** (AFK-840) has no window: its view is London's calendar
 * month, in dollars against its budgets, by day with the daily budget's line
 * and by product. Dollars priced at a guessed rate are counted and named
 * apart. A subscription keeps its weeks.
 *
 * **At a client or a product** (AFK-830) the switcher lists its pool's
 * accounts and any other with its spend in the last week, and opens on the
 * one its new work goes to now (AFK-2757). Every figure is the scope's rows:
 * a product's, or a client's products' and its own client-wide sessions'
 * (AFK-914).
 */
export default function SpendView({ scope }: { scope: PageScope }) {
  const [week, setWeek] = useUrlState("week", null);
  const [account, setAccount] = useUrlState("account", null);
  const query = scopeParams(scope.scope);
  if (account) query.set("account", account);
  if (week) query.set("resets", week);
  const { data, missing, failure } = useDetail<SpendScreen>(
    query.size ? `/api/spend?${query}` : "/api/spend",
  );
  const window = data?.window ?? null;
  const monthly = data?.period === "month";
  const unit = monthly ? "month" : "week";
  // Another account's weeks reset on their own clock, so the week picked on
  // one account names nothing on the next: switching opens its running week.
  const switchAccount = (next: string) => {
    setWeek(null);
    setAccount(next);
  };

  return (
    <div className="flex h-full flex-col overflow-hidden">
      <PageHeader
        title="Spend"
        meta={
          window ? (
            <span className="text-xs text-muted-foreground max-lg:hidden">
              {format(new Date(window.startsAt), "EEE d MMM, HH:mm")} →{" "}
              {format(new Date(window.resetsAt), "EEE d MMM, HH:mm")}
            </span>
          ) : undefined
        }
        controls={
          data && (
            <div className="flex items-center gap-3">
              {/* Metrics' door was here on a phone too (AFK-500), until the More
                  sheet took Metrics (AFK-836): below `lg` it would only push
                  the stepper off a 320pt screen (AFK-1011). */}
              <Link
                href={pageHref("metrics", scope.scope)}
                className="text-sm text-primary hover:underline max-lg:hidden"
              >
                Metrics
              </Link>
              <div className="flex items-center gap-1">
                <Button
                  variant="outline"
                  size="icon"
                  aria-label={`Previous ${unit}`}
                  disabled={!data.prev}
                  onClick={() => data.prev && setWeek(data.prev)}
                >
                  <ChevronLeft />
                </Button>
                {window && (
                  <span className="px-1 text-sm">
                    {monthly
                      ? format(new Date(window.startsAt), "MMMM yyyy")
                      : window.current
                        ? "This week"
                        : `Week ending ${format(new Date(window.resetsAt), "d MMM")}`}
                  </span>
                )}
                <Button
                  variant="outline"
                  size="icon"
                  aria-label={`Next ${unit}`}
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
      <div className="min-h-0 flex-1 overflow-y-auto">
        {missing ? (
          <p className="p-6 text-sm text-muted-foreground">Spend could not be read.</p>
        ) : !data ? (
          <div className="p-6">
            <Loading failure={failure} name="Spend" />
          </div>
        ) : !window ? (
          <div className="mx-auto flex max-w-6xl flex-col gap-4 p-4 lg:p-6">
            <AccountSwitcher screen={data} onSwitch={switchAccount} />
            <NoReadings />
          </div>
        ) : (
          <div className="@container/spend mx-auto flex max-w-6xl flex-col gap-4 p-4 lg:p-6">
            <AccountSwitcher screen={data} onSwitch={switchAccount} />
            {monthly ? <MonthCard screen={data} window={window} /> : <WeekCard screen={data} window={window} />}
            <div className={`grid gap-4 ${monthly ? "" : BY_DAY_SPLIT}`}>
              <ByDay
                days={data.days}
                month={monthly}
                dailyBudget={data.paid?.periods?.find((p) => p.period === "daily")?.budgetUsd ?? null}
              />
              <ByProduct screen={data} />
            </div>
            <SpendList screen={data} />
          </div>
        )}
      </div>
    </div>
  );
}

/**
 * Which Claude account's week this is (AFK-429). Only there once two
 * accounts have reported. Until then there is nothing to choose between.
 */
function AccountSwitcher({ screen, onSwitch }: { screen: SpendScreen; onSwitch: (id: string) => void }) {
  if (screen.accounts.length < 2 || !screen.account) return null;
  return (
    <Tabs value={screen.account.id} onValueChange={(next) => onSwitch(String(next))}>
      {/* The tabs scroll sideways in a strip of their own, so many accounts never
          scroll Spend's column (AFK-9920); pb-[5px] is room for the line
          variant's underline, which the strip would otherwise clip. */}
      <div className="overflow-x-auto pb-[5px]">
        <TabsList variant="line" aria-label="Model account">
          {screen.accounts.map((a) => (
            <TabsTrigger key={a.id} value={a.id}>
              {a.name}
            </TabsTrigger>
          ))}
        </TabsList>
      </div>
    </Tabs>
  );
}

function NoReadings() {
  return (
    <div className="mx-auto max-w-md p-6 text-sm text-muted-foreground">
      <p className="font-medium text-foreground">No readings from the account yet.</p>
      <p className="mt-1">
        Spend&rsquo;s weeks are the account&rsquo;s own seven-day windows, which it reports with every
        turn a session takes. Once one has, this screen has a week to show.
      </p>
    </div>
  );
}

const panel = "rounded-lg border border-border bg-card p-4";

/* ---------------------------------------------------------------------------
 * A paid account's month (AFK-840): what it cost against its budgets.
 * ------------------------------------------------------------------------- */

const TONE_TEXT = { neutral: "", warning: "text-warning", destructive: "text-destructive" };

function tone(p: BudgetPeriodStatus): keyof typeof TONE_TEXT {
  if (p.budgetUsd === null) return "neutral";
  if (p.spentUsd >= p.budgetUsd) return "destructive";
  return p.budgetUsd > 0 && p.spentUsd / p.budgetUsd >= 0.8 ? "warning" : "neutral";
}

function MonthCard({ screen, window }: { screen: SpendScreen; window: SpendWindow }) {
  // A paid account's month, or a Kiro seat's month of credits (AFK-6742), which has no budgets.
  const paid = screen.paid;
  const credits = screen.credits;
  const periods = paid?.periods ?? null;
  const month = periods?.find((p) => p.period === "monthly") ?? null;
  const monthName = format(new Date(window.startsAt), "MMMM");
  const other = screen.other;
  const evals = other.filter((r) => r.source === "eval").length;
  const calls = other.filter((r) => r.source === "classifier").reduce((n, r) => n + r.calls, 0);
  // A Kiro seat's credits no session reported (AFK-6742), which Other's figure counts.
  const seat = other.filter((r) => r.source === "seat").reduce((n, r) => n + r.calls, 0);
  const budget = month?.budgetUsd ?? null;
  // The kinds' bar, measured against the month's budget where there is one.
  const scale = budget && budget > window.totalUsd ? budget : window.totalUsd;
  const widths = segmentWidths(
    { todos: screen.kinds.todos.usd, explorations: screen.kinds.explorations.usd, other: screen.kinds.other.usd },
    scale,
  );
  return (
    <section aria-label="The month" className={`${panel} flex flex-col gap-3`}>
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <span className="text-3xl font-semibold tracking-tight">{formatSpendUsd(window.totalUsd, "whole")}</span>
        <span className="text-sm">
          {budget !== null
            ? `of the ${formatSpendUsd(budget, "whole")} ${monthName} budget spent`
            : `spent in ${monthName}`}
          {screen.scope ? ` on ${screen.scope.name}` : ""}
        </span>
        <div className="grow" />
        <span className="text-xs text-muted-foreground">
          {credits
            ? `${PROVIDER_LABEL[credits.provider]} · ${formatCredits(credits.credits)} at $${credits.price} a credit`
            : `${PROVIDER_LABEL[paid!.provider]} · billed at list price`}
          {window.current ? ` · resets ${format(new Date(window.resetsAt), "d MMM")}` : ""}
        </span>
      </div>
      <span className="flex h-2 overflow-hidden rounded-full bg-secondary">
        {KINDS.map((k) => (
          <Swatch key={k} kind={k} className="h-full" style={{ width: `${widths[k]}%` }} />
        ))}
      </span>
      <div className="grid gap-3 sm:grid-cols-3 sm:gap-4">
        {KINDS.map((k) => {
          const f = screen.kinds[k];
          return (
            <div key={k} className="flex items-center gap-2.5">
              <Swatch kind={k} className="size-2.5 shrink-0 rounded-[3px]" />
              <div className="flex min-w-0 flex-col gap-px">
                <span className="text-sm">
                  <span className="font-medium">{KIND_LABEL[k]}</span>{" "}
                  <span className="font-semibold">{formatSpendUsd(f.usd, "whole")}</span>
                </span>
                <span className="text-2xs text-muted-foreground">
                  {k === "todos" && `${plural(f.count, "session")} on ${plural(screen.todoCount, "todo")}`}
                  {k === "explorations" && plural(f.count, "session")}
                  {k === "other" &&
                    (f.count === 0
                      ? "Eval runs and classifiers"
                      : `${plural(evals, "eval run")} · ${plural(calls, "classifier call")}${seat > 0 ? ` · ${plural(seat, "row")} counted from Kiro's credits` : ""}`)}
                </span>
              </div>
            </div>
          );
        })}
      </div>
      {paid && (
      <div className="grid gap-3 border-t border-border pt-3 sm:grid-cols-3 sm:gap-4">
        {periods
          ?.filter((p) => p.period !== "monthly")
          .map((p) => (
            <div key={p.period} className="flex min-w-0 flex-col gap-0.5">
              <span className="text-lg font-semibold">
                <span className={TONE_TEXT[tone(p)]}>{formatSpendUsd(p.spentUsd)}</span>
                {p.budgetUsd !== null && (
                  <span className="text-xs font-normal text-muted-foreground"> of {formatSpendUsd(p.budgetUsd, "whole")}</span>
                )}
              </span>
              <span className="text-xs text-muted-foreground">
                {p.label} · {p.budgetUsd === null ? "no budget · " : ""}resets {p.resets}
              </span>
            </div>
          ))}
        <div className="flex min-w-0 flex-col gap-0.5">
          <span className={`text-lg font-semibold ${screen.guessedUsd > 0 ? "text-warning" : ""}`}>
            {formatSpendUsd(screen.guessedUsd)}
          </span>
          <span className="text-xs text-muted-foreground">
            {screen.guessedUsd > 0
              ? "priced at a guessed rate: a model the CLI had no price for, counted in each budget"
              : "priced at a guessed rate"}
          </span>
        </div>
      </div>
      )}
      {paid?.stopLine && <p className="text-xs font-medium text-destructive">Work waits: {paid.stopLine}.</p>}
    </section>
  );
}

/* ---------------------------------------------------------------------------
 * The week card: what the week cost, and what each kind took.
 * ------------------------------------------------------------------------- */

function WeekCard({ screen, window }: { screen: SpendScreen; window: SpendWindow }) {
  const scope = screen.scope;
  const other = screen.other;
  const evals = other.filter((r) => r.source === "eval").length;
  const calls = other.filter((r) => r.source === "classifier").reduce((n, r) => n + r.calls, 0);

  return (
    <section aria-label="The week" className={`${panel} flex flex-col gap-3`}>
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <span className="text-3xl font-semibold tracking-tight">{formatSpendUsd(window.totalUsd, "whole")}</span>
        <span className="text-sm">
          {window.current ? "spent this week" : "spent that week"}
          {scope ? ` on ${scope.name}` : ""}, at API prices
        </span>
        <div className="grow" />
        <span className="text-xs text-muted-foreground">{resetLine(window)}</span>
      </div>

      <div className="grid gap-3 sm:grid-cols-3 sm:gap-4">
        {KINDS.map((k) => {
          const f = screen.kinds[k];
          return (
            <div key={k} className="flex items-center gap-2.5">
              <Swatch kind={k} className="size-2.5 shrink-0 rounded-[3px]" />
              <div className="flex min-w-0 flex-col gap-px">
                <span className="text-sm">
                  <span className="font-medium">{KIND_LABEL[k]}</span>{" "}
                  <span className="font-semibold">{formatSpendUsd(f.usd, "whole")}</span>
                </span>
                <span className="text-2xs text-muted-foreground">
                  {k === "todos" &&
                    `${plural(f.count, "session")} on ${plural(screen.todoCount, "todo")}`}
                  {k === "explorations" && plural(f.count, "session")}
                  {k === "other" &&
                    (f.count === 0
                      ? "Eval runs and classifiers"
                      : `${plural(evals, "eval run")} · ${plural(calls, "classifier call")}`)}
                </span>
              </div>
            </div>
          );
        })}
      </div>

      <div className="border-t border-border pt-3">
        <Stat
          value={window.busiestDay ? formatSpendUsd(window.busiestDay.usd, "whole") : "—"}
          caption={
            window.busiestDay
              ? `on ${format(parseDayKey(window.busiestDay.day), "EEE d MMM")}, the busiest day`
              : "nothing spent yet"
          }
        />
      </div>
    </section>
  );
}

function resetLine(window: SpendWindow): string {
  const resets = new Date(window.resetsAt);
  return window.current
    ? `Resets ${format(resets, "EEE d MMM, HH:mm")} · in ${formatDistanceToNowStrict(resets)}`
    : `Ended ${format(resets, "EEE d MMM, HH:mm")}`;
}

function Stat({ value, caption }: { value: string; caption: string }) {
  return (
    <div className="flex min-w-0 flex-col gap-0.5">
      <span className="text-lg font-semibold">{value}</span>
      <span className="text-xs text-muted-foreground">{caption}</span>
    </div>
  );
}

/**
 * One kind's colour, drawn: a bar segment or a legend swatch. The only place
 * the mapping lives, so a fourth kind is a compile error here and not a bar
 * that quietly paints nothing.
 */
export function Swatch({
  kind,
  className = "",
  style,
}: {
  kind: SpendKind;
  className?: string;
  style?: React.CSSProperties;
}) {
  switch (kind) {
    case "todos":
      return <span className={`bg-primary ${className}`} style={style} />;
    case "explorations":
      return <span className={`bg-info ${className}`} style={style} />;
    case "other":
      return <span className={className} style={{ ...style, background: OTHER_HATCH }} />;
  }
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/* ---------------------------------------------------------------------------
 * By day.
 * ------------------------------------------------------------------------- */

/** The tallest bar, in px; every other is scaled to the busiest day. */
const BAR_MAX = 180;

/**
 * Where By day's columns can't hold a day's figure, it draws a row for each
 * day instead (AFK-10190): below `lg`, wherever the panel's own width is under
 * 43rem. That is where `BY_DAY_COLUMNS` columns, 10px apart (`gap-2.5`), each
 * hold `BY_DAY_WIDEST_PX`, the most a seven-figure sum in whole dollars takes
 * at the phone's 13px, medium, as By product's dollars allow. A week's window
 * runs from one reset to the next, so where it resets after midnight it draws
 * eight columns; one that resets in the hour before midnight touches nine days
 * in the week the clocks go forward (`daysOf` in spend-screen.ts).
 * The switch reads the panel's width, never the week's figures, so paging
 * between weeks never redraws it. From `lg` a week keeps its columns at every
 * width; a month draws rows (`BY_DAY_MONTH`).
 * A test reads 43rem back against the two.
 */
export const BY_DAY_CHART = "max-lg:@max-[43rem]/byday:hidden";
export const BY_DAY_ROWS = "hidden max-lg:@max-[43rem]/byday:flex";
export const BY_DAY_COLUMNS = 8;
export const BY_DAY_WIDEST_PX = 77;

/**
 * A paid account's month draws its rows at every width, since no width holds
 * 28 to 31 columns of figures (AFK-10449). It takes Spend's whole width above
 * By product, and its rows flow down then across into as many columns as the
 * panel holds at `BY_DAY_MONTH_REM` each, 24px apart. Multi-column lays out a
 * block, so the list is `block` and a row never breaks across two columns.
 * `BY_DAY_ROW_WIDEST_PX` is the widest row at the phone's 17px: the widest
 * day label, *Mon 20* (61px), the 12px gap, and a seven-figure sum, medium
 * (102px, *$5,000,000*, since Geist's 0 is its widest digit). A test reads
 * 14rem back against it.
 */
export const BY_DAY_MONTH = "block columns-[14rem] gap-x-6";
export const BY_DAY_MONTH_REM = 14;
export const BY_DAY_ROW_WIDEST_PX = 175;

function ByDay({
  days,
  dailyBudget = null,
  month = false,
}: {
  days: SpendDay[];
  dailyBudget?: number | null;
  month?: boolean;
}) {
  // A paid account's daily budget is a dashed line across the bars (AFK-840),
  // and a day past it is drawn in the destructive colour. The bars are scaled
  // to the budget where it tops every day, but the busiest day is read from
  // the days alone.
  const top = Math.max(0, ...days.map((d) => d.usd));
  const peak = Math.max(top, dailyBudget ?? 0);
  const busiest = (d: SpendDay) => d.usd > 0 && d.usd === top;
  const over = (d: SpendDay) => dailyBudget !== null && d.usd >= dailyBudget;
  return (
    <section aria-label="By day" className={`${panel} @container/byday flex flex-col gap-2.5`}>
      <div className="flex items-baseline gap-2">
        <h2 className="text-2xs font-medium uppercase tracking-wide text-muted-foreground">By day</h2>
        <div className="grow" />
        {dailyBudget !== null && (
          <span className="text-2xs text-muted-foreground">
            <span className="mr-1 inline-block w-4 border-t border-dashed border-destructive align-middle" />
            daily budget {formatSpendUsd(dailyBudget, "whole")}
          </span>
        )}
      </div>
      {!month && (
        <div className={`flex-col gap-2.5 ${BY_DAY_CHART} flex`}>
          <div
            className="relative grid items-end gap-2.5"
            style={{ gridTemplateColumns: `repeat(${days.length}, minmax(0, 1fr))`, height: BAR_MAX + 22 }}
          >
            {dailyBudget !== null && peak > 0 && (
              <div
                aria-hidden
                className="pointer-events-none absolute inset-x-0 border-t border-dashed border-destructive/70"
                style={{ bottom: (dailyBudget / peak) * BAR_MAX }}
              />
            )}
            {days.map((d) => {
              const height = peak > 0 && d.usd > 0 ? Math.max(3, (d.usd / peak) * BAR_MAX) : 0;
              return (
                <div
                  key={d.day}
                  className="flex flex-col items-center gap-1"
                  title={`${format(parseDayKey(d.day), "EEE d MMM")}: ${formatSpendUsd(d.usd)}`}
                >
                  {height > 0 ? (
                    <>
                      <span className={`text-2xs ${busiest(d) ? "font-medium text-foreground" : "text-muted-foreground"}`}>
                        {formatSpendUsd(d.usd, "whole")}
                      </span>
                      <div
                        className="flex w-full flex-col-reverse overflow-hidden rounded-[3px]"
                        style={{ height }}
                      >
                        {over(d) ? (
                          <span className="block flex-1 bg-destructive" />
                        ) : KINDS.map(
                          (k) =>
                            d.kinds[k] > 0 && (
                              <Swatch key={k} kind={k} className="block" style={{ flex: `${d.kinds[k]} 1 0` }} />
                            ),
                        )}
                      </div>
                    </>
                  ) : (
                    <div className="h-px w-full bg-border" />
                  )}
                </div>
              );
            })}
          </div>
          <div
            className="grid gap-2.5 text-center text-2xs text-muted-foreground"
            style={{ gridTemplateColumns: `repeat(${days.length}, minmax(0, 1fr))` }}
          >
            {days.map((d) => (
              <span key={d.day} className={busiest(d) ? "text-foreground" : ""}>
                {format(parseDayKey(d.day), "EEE d")}
              </span>
            ))}
          </div>
        </div>
      )}
      {/* The rows copy By product's phone row: the day and its dollars, the
          day's bar beneath both, on the columns' scale. */}
      <ul className={month ? BY_DAY_MONTH : `${BY_DAY_ROWS} flex-col`}>
        {days.map((d) => (
          <li
            key={d.day}
            className="grid min-h-9 break-inside-avoid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1 py-1.5"
          >
            <span className={`text-sm ${busiest(d) ? "" : "text-muted-foreground"}`}>
              {format(parseDayKey(d.day), "EEE d")}
            </span>
            <span
              className={`text-right text-sm whitespace-nowrap ${
                busiest(d) ? "font-medium" : d.future || d.usd === 0 ? "text-muted-foreground" : ""
              }`}
            >
              {d.future ? "—" : formatSpendUsd(d.usd, "whole")}
            </span>
            <span aria-hidden className="relative col-span-2 flex h-1.5 rounded-full bg-secondary">
              {peak > 0 && d.usd > 0 && (
                <span
                  className="flex h-full overflow-hidden rounded-full"
                  style={{ width: `${Math.min(100, (d.usd / peak) * 100)}%` }}
                >
                  {over(d) ? (
                    <span className="h-full flex-1 bg-destructive" />
                  ) : (
                    KINDS.map(
                      (k) =>
                        d.kinds[k] > 0 && (
                          <Swatch key={k} kind={k} className="h-full" style={{ flex: `${d.kinds[k]} 1 0` }} />
                        ),
                    )
                  )}
                </span>
              )}
              {/* Pulled left by its share of its own 1px, so the tick stays
                  inside the track at a budget of $0 and at one that tops
                  every day. */}
              {dailyBudget !== null && peak > 0 && (
                <span
                  className="absolute -inset-y-[3px] border-l border-dashed border-destructive/70"
                  style={{ left: `calc((100% - 1px) * ${dailyBudget / peak})` }}
                />
              )}
            </span>
          </li>
        ))}
      </ul>
    </section>
  );
}

/* ---------------------------------------------------------------------------
 * By product.
 * ------------------------------------------------------------------------- */

const PRODUCTS_SHOWN = 5;

/**
 * By product's rows: on a phone the product, with its sessions under it, and
 * the dollars, the bar beneath both; from `lg` the product, Sessions, the bar
 * and the dollars, 12px apart. The desk's tracks wait for `lg`, as Spend's
 * lists do, because below it afk draws the phone's larger text (AFK-9920).
 */
export const BY_PRODUCT_COLS =
  "grid-cols-[minmax(0,1fr)_auto] lg:grid-cols-[minmax(10rem,1.2fr)_4rem_minmax(4rem,1.2fr)_5rem]";

/**
 * The least each of By product's desk columns keeps, in rem (AFK-9920): the
 * product's name 10rem, since a row is for its name, and the bar 4rem, which
 * holds its head's Explorations; Sessions and the dollars are fixed, the
 * dollars holding a seven-figure sum. The bar narrows to its floor while the
 * name stays at its own.
 */
export const BY_PRODUCT_FLOORS = [10, 4, 4, 5];

/**
 * By day and By product side by side only from `lg`, and only where Spend's
 * column holds By day's 32rem, the gap and By product at its floors with its
 * panel's padding and border, 966px; below that they stack, as on a phone
 * (AFK-9920). A test reads the width back against `BY_PRODUCT_FLOORS`.
 */
export const BY_DAY_SPLIT = "lg:@min-[966px]/spend:grid-cols-[minmax(0,32rem)_minmax(0,1fr)]";

function ByProduct({ screen }: { screen: SpendScreen }) {
  const { shown, others } = collapseProducts(screen.products, PRODUCTS_SHOWN);
  const rows = others ? [...shown, others] : shown;
  // Each bar is measured against the largest product's own total, so the
  // bars compare products with each other and the mix inside one is what
  // its segments say. A folded tail is measured on the same scale.
  const scale = Math.max(0, ...screen.products.map((p) => p.usd));
  return (
    <section aria-label="By product" className={`${panel} flex flex-col gap-1.5`}>
      <h2 className="mb-1 text-2xs font-medium uppercase tracking-wide text-muted-foreground">By product</h2>
      {rows.length === 0 ? (
        <p className="text-sm text-muted-foreground">Nothing spent this {screen.period ?? "week"}.</p>
      ) : (
        <div className="flex flex-col">
          <div className={`grid items-center gap-x-3 border-b border-border pb-1 text-2xs text-muted-foreground ${BY_PRODUCT_COLS}`}>
            <span>Product</span>
            <span className="text-right max-lg:hidden">Sessions</span>
            <span className="max-lg:hidden">Todos · Explorations</span>
            <span className="text-right">$</span>
          </div>
          {rows.map((p) => {
            const widths = segmentWidths(p.kinds, scale);
            return (
              <div
                key={p.productId ?? p.name}
                className={`grid min-h-9 items-center gap-x-3 gap-y-1 py-1.5 lg:py-0 ${BY_PRODUCT_COLS}`}
              >
                <span className="flex min-w-0 flex-col">
                  <span className={`text-sm wrap-anywhere lg:truncate ${p.productId ? "" : "text-muted-foreground"}`}>
                    {p.name}
                  </span>
                  <span className="text-2xs text-muted-foreground lg:hidden">{plural(p.sessions, "session")}</span>
                </span>
                <span className="text-right text-xs text-muted-foreground max-lg:hidden">{p.sessions}</span>
                <span className="flex h-1.5 overflow-hidden rounded-full bg-secondary max-lg:order-last max-lg:col-span-2">
                  {KINDS.map((k) => (
                    <Swatch key={k} kind={k} className="h-full" style={{ width: `${widths[k]}%` }} />
                  ))}
                </span>
                <span className="text-right text-sm font-medium whitespace-nowrap">{formatSpendUsd(p.usd, "whole")}</span>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
