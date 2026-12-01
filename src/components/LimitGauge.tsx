"use client";

import { useState } from "react";
import Link from "next/link";
import { Gauge } from "lucide-react";
import { format } from "date-fns/format";
import { formatDistanceToNowStrict } from "date-fns/formatDistanceToNowStrict";
import { type AccountBudgetStatus, type AccountLimitStatus, type BudgetPeriodStatus, type LimitStatus, type LimitWindowStatus } from "@/lib/domain/chrome-status";
import { PROVIDER_LABEL } from "@/lib/domain/clients";
import { formatSpendUsd } from "@/lib/spend-figures";
import { paceLine, weekPace, type WeekPace } from "@/lib/limit-share";
import { formatPercent, uncappedFigure } from "@/lib/spend-format";
import { oldOnBar, readAgo, readAgoLine } from "@/lib/reading-age";
import { useAppStatus } from "./StatusProvider";
import { useMinuteTick } from "./windowed";
import { Button } from "@/components/ui/button";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";

/**
 * The weekly-limit gauge (AFK-316): each Claude account's own utilisation —
 * what the user otherwise only learns from a warning at the CLI — with a
 * card behind it carrying both windows and today's and this week's dollars.
 *
 * Two mount points, the same shape `SessionsBell` uses: `StatusBar.tsx` on
 * `lg`, wired as `bar`; the page header below it, wired as `icon`, since a
 * phone has no room for "Week ▬ 90%" beside the title. Both read the same
 * poll (`useAppStatus`), so the two never disagree.
 *
 * One meter per account that has reported (AFK-429), side by side on the
 * bar. Each meter is labelled "Week" until a second account reports, then
 * with its account's name, since one meter needs no name. The phone keeps
 * one icon, and its card lists every account in turn.
 *
 * The weekly meter is coloured by pace (AFK-1024): how far its usage is
 * ahead of where an even spread through the week would stand, with a tick on
 * the bar at that point. Pace moves with the clock while the status object
 * only changes with a new reading (AFK-718), so the gauge redraws itself
 * every minute.
 *
 * Each meter says how old its reading is (AFK-2692), since a reading comes
 * only from a turn on its account and one nothing runs on keeps its last
 * figure indefinitely: the card past 15 minutes ("Read 2 days ago" beside
 * the reset), the bar's figure past an hour ("84% · 2d old"), its name and
 * tooltip in full words.
 *
 * A paid account has no window (AFK-840): its meter is in dollars, the
 * budget nearest its limit, and its card lists all three budgets with when
 * each resets. One with no budget set shows today's dollars with no bar.
 * One that has spent nothing this month and has no budget shows nothing.
 *
 * Renders nothing until the first reading this board has ever stored, or a
 * paid account's first dollar: a meter with nothing to show is worse than no
 * meter at all.
 */
export default function LimitGauge({
  variant,
  className = "",
}: {
  variant: "bar" | "icon";
  className?: string;
}) {
  const status = useAppStatus();
  const gauges = (status?.limits ?? []).filter((g) => g.week);
  const paid = (status?.budgets ?? []).filter(showsMeter);
  useMinuteTick();
  if (gauges.length + paid.length === 0) return null;
  const named = gauges.length + paid.length > 1;
  if (variant === "bar") {
    return (
      <div className={`flex shrink-0 gap-1 ${className}`}>
        {gauges.map((g) => (
          <AccountGauge key={g.accountId} gauge={g} named={named} />
        ))}
        {paid.map((b) => (
          <BudgetGauge key={b.accountId} budget={b} named={named} />
        ))}
      </div>
    );
  }
  return <PhoneGauge gauges={gauges} paid={paid} named={named} className={className} />;
}

/** A paid account earns a meter once it has a budget or has spent this month. */
function showsMeter(b: AccountBudgetStatus): boolean {
  return b.nearest !== null || b.periods.some((p) => p.spentUsd > 0);
}

/** The short name of a period on the bar: "today", "wk", "Oct". */
function periodShort(p: BudgetPeriodStatus): string {
  return p.period === "daily" ? "today" : p.period === "weekly" ? "wk" : p.label.slice(0, 3);
}

/** A budget's tone: warning from 80%, destructive once reached, as the Budgets dialog colours it. */
function budgetTone(p: BudgetPeriodStatus): Tone {
  if (p.budgetUsd === null) return "neutral";
  if (p.spentUsd >= p.budgetUsd) return "destructive";
  return p.budgetUsd > 0 && p.spentUsd / p.budgetUsd >= 0.8 ? "warning" : "neutral";
}

/** What the bar shows: the nearest budget, or today's dollars where none is set. */
function budgetFigures(b: AccountBudgetStatus): {
  period: BudgetPeriodStatus;
  percent: number | null;
  tone: Tone;
  /** The figure and its period: "$40.60/40 today". */
  text: string;
  /** The figure alone, where the label names the period: "$40.60/40". */
  figure: string;
} {
  const period = b.nearest ?? b.periods.find((p) => p.period === "daily")!;
  if (period.budgetUsd === null) {
    const figure = formatSpendUsd(period.spentUsd);
    return { period, percent: null, tone: "neutral", text: `${figure} today`, figure };
  }
  const percent = period.budgetUsd > 0 ? Math.round((period.spentUsd / period.budgetUsd) * 100) : 100;
  // Cents while they still matter, as the canvas reads: $40.60/40, $171/200.
  const spent = formatSpendUsd(period.spentUsd, period.spentUsd < 100 ? "cents" : "whole");
  const figure = `${spent}/${formatSpendUsd(period.budgetUsd, "whole").slice(1)}`;
  return { period, percent, tone: budgetTone(period), text: `${figure} ${periodShort(period)}`, figure };
}

/** A paid account's meter on the status bar, and its card (AFK-840). */
function BudgetGauge({ budget, named }: { budget: AccountBudgetStatus; named: boolean }) {
  const [open, setOpen] = useState(false);
  const figures = budgetFigures(budget);
  const { period, percent, tone } = figures;
  const label = named ? budget.accountName : period.label;
  // Alone, the label already names the period, so the figure doesn't repeat it.
  const text = named ? figures.text : figures.figure;
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <Button
            variant="ghost"
            title={`${budget.accountName}: ${figures.text}`}
            className="h-full gap-2 rounded px-2 text-muted-foreground lg:h-full data-popup-open:bg-primary-soft data-popup-open:text-foreground"
          />
        }
      >
        {/* The spaces keep its name's words apart; a flex box draws none. */}
        <span className="max-w-24 truncate text-2xs text-muted-foreground">{label}</span>{" "}
        {percent !== null && <Meter percent={percent} tone={tone} hidden className={named ? "w-10" : "w-16"} />}
        <span className={`text-2xs font-medium ${toneText(tone)}`}>{text}</span>
        {/* Its name is what it shows, then these (AFK-2088). */}
        <span className="sr-only">
          {period.budgetUsd === null ? ", no budget set" : `, ${percent}% of the ${period.period} budget spent`}
        </span>
      </PopoverTrigger>
      <PopoverContent side="top" align="end" className="w-72 gap-3.5 p-3.5">
        <div className="flex flex-col gap-3.5 text-sm" role="dialog" aria-label={`${budget.accountName}'s budgets`}>
          <BudgetCard budget={budget} />
          <SpendLink accountId={budget.accountId} onOpen={() => setOpen(false)} />
        </div>
      </PopoverContent>
    </Popover>
  );
}

/** A budget meter's name, in its row's own word: "Acme's budget for today", "… for October". */
function budgetMeterName(account: string, p: BudgetPeriodStatus): string {
  return `${account}'s budget for ${p.period === "monthly" ? p.label : p.label.toLowerCase()}`;
}

/** A paid account's card: all three budgets, each with its spend and its reset, as the canvas draws it. */
function BudgetCard({ budget }: { budget: AccountBudgetStatus }) {
  const guessed = budget.periods.find((p) => p.period === "monthly")?.guessedUsd ?? 0;
  return (
    <>
      <div className="flex flex-col gap-0.5">
        <span className="font-semibold">{budget.accountName}</span>
        <span className="text-xs text-muted-foreground">{PROVIDER_LABEL[budget.provider]} · billed per token</span>
      </div>
      {budget.periods.map((p) => {
        const tone = budgetTone(p);
        const percent = p.budgetUsd ? Math.round((p.spentUsd / p.budgetUsd) * 100) : p.budgetUsd === 0 ? 100 : null;
        return (
          <div key={p.period} className="flex flex-col gap-1.5">
            <div className="flex items-baseline gap-2">
              <span className="font-medium">{p.label}</span>
              <div className="grow" />
              <span className={`font-semibold ${tone === "neutral" ? "text-foreground" : toneText(tone)}`}>
                {formatSpendUsd(p.spentUsd)}
              </span>
              <span className="text-xs text-muted-foreground">
                {p.budgetUsd === null ? "no budget" : `of ${formatSpendUsd(p.budgetUsd, "whole")}`}
              </span>
            </div>
            {percent !== null && (
              <Meter percent={percent} tone={tone} name={budgetMeterName(budget.accountName, p)} className="w-full" />
            )}
            <span className="text-xs text-muted-foreground">Resets {p.resets}</span>
          </div>
        );
      })}
      {guessed > 0 && (
        <span className="text-xs text-warning">
          {formatSpendUsd(guessed)} this month priced at a guessed rate, counted in each budget
        </span>
      )}
      {/* AFK-840: the ready sweep starts and revives nothing for its clients
          while this holds; it reads the same line the queued card shows. */}
      {budget.stopLine && (
        <span className="text-xs font-medium text-destructive">
          Sweep halted for this account&rsquo;s clients: {budget.stopLine}
        </span>
      )}
    </>
  );
}

/** One account's meter on the status bar, and its card. */
function AccountGauge({ gauge, named }: { gauge: AccountLimitStatus; named: boolean }) {
  // Controlled, so the link in the card can close it: the gauge lives in
  // chrome that survives a navigation, and a card left open over the page it
  // just opened would be in the way of it.
  const [open, setOpen] = useState(false);
  const week = gauge.week!;
  const now = Date.now();
  const pace = weekPace(week, now);
  const { percent, tone } = pace;
  // A Kiro seat's one window is its month of credits (AFK-6742).
  const credits = gauge.provider === "kiro";
  const label = named ? gauge.accountName : credits ? "Credits" : "Week";
  // A rolled week already says it has no reading (≈), so only a live one says its age.
  const old = week.stale ? null : oldOnBar(week.readAt, now);
  const ago = old ? readAgo(week.readAt, now) : null;
  // A seat with no cap (AFK-7193) has no share to meter: its credits used, as Kiro's own /usage shows it.
  const uncapped = week.uncapped;
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <Button
            variant="ghost"
            title={
              uncapped
                ? `${label}: ${uncappedFigure(uncapped)} · no cap${ago ? ` · ${ago}` : ""}`
                : `${label}: ${percent}%${ago ? ` · ${ago}` : ""} · ${paceLine(pace)}${gauge.startsWait ? " · new starts wait" : ""}`
            }
            className="h-full gap-2 rounded px-2 text-muted-foreground lg:h-full data-popup-open:bg-primary-soft data-popup-open:text-foreground"
          />
        }
      >
        {/* The spaces keep its name's words apart; a flex box draws none. */}
        <span className="max-w-24 truncate text-2xs text-muted-foreground">{label}</span>{" "}
        {uncapped ? (
          <span className="text-2xs font-medium text-foreground">{uncappedFigure(uncapped)}</span>
        ) : (
          <>
            <Meter percent={percent} tone={tone} pace={pace.pace} hidden className={named ? "w-10" : "w-16"} />
            <span className={`text-2xs font-medium ${toneText(tone)}`}>
              {week.stale ? "≈ " : ""}
              {percent}%
            </span>
          </>
        )}
        {old && <> <span className="-ml-1 text-2xs text-muted-foreground">· {old}</span></>}
        {/* Its name is what it shows, then these (AFK-2088). */}
        {!old && " "}
        <span className="sr-only">
          {uncapped
            ? ", of Kiro credits, no cap"
            : credits
            ? `, of the month's Kiro credits used, ${paceWords(pace)}${gauge.startsWait ? ", new starts wait" : ""}`
            : `${old ? ", " : ""}of the ${named ? "weekly " : ""}limit used, ${paceWords(pace)}${gauge.startsWait ? ", new starts wait" : ""}`}
        </span>
      </PopoverTrigger>
      <PopoverContent side="top" align="end" className="w-72 gap-3.5 p-3.5">
        <div className="flex flex-col gap-3.5 text-sm" role="dialog" aria-label={`${label} usage limits`}>
          {named && <span className="font-semibold">{gauge.accountName}</span>}
          <LimitCard status={gauge} account={named ? gauge.accountName : null} startsWait={gauge.startsWait ?? false} credits={credits} />
          <SpendLink accountId={named ? gauge.accountId : null} onOpen={() => setOpen(false)} />
        </div>
      </PopoverContent>
    </Popover>
  );
}

/** The page header's one icon on a phone: every account's card, one after another. */
function PhoneGauge({
  gauges,
  paid,
  named,
  className,
}: {
  gauges: AccountLimitStatus[];
  paid: AccountBudgetStatus[];
  named: boolean;
  className: string;
}) {
  const [open, setOpen] = useState(false);
  // The icon takes the worst pace tone across accounts, and names that
  // account's figures; ties go to the furthest ahead of pace. A paid
  // account's budget tone counts too (AFK-840).
  const now = Date.now();
  const paces = gauges.map((g) => ({
    name: g.accountName,
    credits: g.provider === "kiro",
    uncapped: g.week!.uncapped,
    pace: weekPace(g.week!, now),
    readAt: g.week!.readAt,
    old: !g.week!.stale && oldOnBar(g.week!.readAt, now) !== null,
  }));
  const worstSub = paces.length
    ? paces.reduce((a, b) =>
        TONE_RANK[b.pace.tone] > TONE_RANK[a.pace.tone] ||
        (TONE_RANK[b.pace.tone] === TONE_RANK[a.pace.tone] && b.pace.ahead > a.pace.ahead)
          ? b
          : a,
      )
    : null;
  const worstPaid = paid
    .map((b) => ({ b, f: budgetFigures(b) }))
    .reduce<{ b: AccountBudgetStatus; f: ReturnType<typeof budgetFigures> } | null>(
      (a, x) => (!a || TONE_RANK[x.f.tone as keyof typeof TONE_RANK] > TONE_RANK[a.f.tone as keyof typeof TONE_RANK] ? x : a),
      null,
    );
  const paidWins =
    worstPaid && (!worstSub || TONE_RANK[worstPaid.f.tone as keyof typeof TONE_RANK] > TONE_RANK[worstSub.pace.tone]);
  const tone: Tone = paidWins ? worstPaid!.f.tone : worstSub!.pace.tone;
  const ago = !paidWins && worstSub!.old ? readAgo(worstSub!.readAt, now) : null;
  // A Kiro seat's window is its month of credits (AFK-6742).
  const subName = worstSub?.credits ? `${named ? `${worstSub.name}'s monthly` : "Monthly"} credits` : `${named ? `${worstSub?.name}'s weekly` : "Weekly"} limit`;
  const uncapped = !paidWins ? worstSub!.uncapped : undefined;
  const title = paidWins
    ? `${worstPaid!.b.accountName}: ${worstPaid!.f.text}`
    : uncapped
      ? `${subName}: ${uncappedFigure(uncapped)} · no cap${ago ? ` · ${ago}` : ""}`
      : `${subName}: ${worstSub!.pace.percent}%${ago ? ` · ${ago}` : ""} · ${paceLine(worstSub!.pace)}`;
  const aria = paidWins
    ? `${worstPaid!.b.accountName}: ${worstPaid!.f.text}`
    : uncapped
      ? `${subName}: ${uncappedFigure(uncapped)}, no cap${ago ? `, ${ago}` : ""}`
      : `${subName} ${worstSub!.pace.percent} percent used, ${ago ? `${ago}, ` : ""}${paceWords(worstSub!.pace)}`;
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <div className={`shrink-0 ${className}`}>
        <PopoverTrigger
          render={
            <Button
              variant="ghost"
              size="icon"
              title={title}
              aria-label={aria}
              className={`relative ${toneText(tone)} data-popup-open:bg-primary-soft`}
            />
          }
        >
          <Gauge />
        </PopoverTrigger>
      </div>
      <PopoverContent side="bottom" align="end" className="w-72 gap-3.5 p-3.5">
        <div className="flex flex-col gap-3.5 text-sm" role="dialog" aria-label="Usage limits">
          {gauges.map((g, i) => (
            <div
              key={g.accountId}
              className={`flex flex-col gap-3.5 ${i > 0 ? "border-t border-border pt-3.5" : ""}`}
            >
              {named && <span className="font-semibold">{g.accountName}</span>}
              <LimitCard status={g} account={named ? g.accountName : null} startsWait={g.startsWait ?? false} credits={g.provider === "kiro"} />
              {named && <SpendLink accountId={g.accountId} onOpen={() => setOpen(false)} />}
            </div>
          ))}
          {paid.map((b, i) => (
            <div
              key={b.accountId}
              className={`flex flex-col gap-3.5 ${gauges.length + i > 0 ? "border-t border-border pt-3.5" : ""}`}
            >
              <BudgetCard budget={b} />
              <SpendLink accountId={b.accountId} onOpen={() => setOpen(false)} />
            </div>
          ))}
          {!named && gauges.length > 0 && <SpendLink accountId={null} onOpen={() => setOpen(false)} />}
        </div>
      </PopoverContent>
    </Popover>
  );
}

/**
 * The way into the Spend screen, on the account's own view once there is more
 * than one. Below `lg` this card is the phone's only way to Spend: the tab bar
 * has five tabs and is full.
 */
function SpendLink({ accountId, onOpen }: { accountId: string | null; onOpen: () => void }) {
  return (
    <Link
      href={accountId ? `/spend?account=${encodeURIComponent(accountId)}` : "/spend"}
      onClick={onOpen}
      className="-mb-1 flex min-h-8 items-center self-start text-xs text-primary hover:underline max-lg:min-h-11"
    >
      Open Spend →
    </Link>
  );
}

/**
 * The card behind a gauge: both windows, then today's and this week's
 * dollars. Drawn on the epic's canvas ("Status bar gauge, opened").
 */
function LimitCard({
  status,
  account,
  startsWait = false,
  credits = false,
}: {
  status: LimitStatus;
  /** The account the card heads with, where there is more than one; null where there isn't. */
  account: string | null;
  startsWait?: boolean;
  /**
   * A Kiro seat's card (AFK-6742): its one window is its month of credits,
   * and its dollars are on Spend, at its price per credit, with no share of
   * a week to show beside them.
   */
  credits?: boolean;
}) {
  if (credits) {
    return status.week ? <WindowMeter label="Monthly credits" window={status.week} kind="week" account={account} startsWait={startsWait} credits /> : null;
  }
  return (
    <>
      {status.week && <WindowMeter label="Weekly limit" window={status.week} kind="week" account={account} startsWait={startsWait} />}
      {status.fiveHour && (
        <WindowMeter label="5-hour window" window={status.fiveHour} kind="five-hour" account={account} />
      )}
      <div className="grid grid-cols-2 gap-3 border-t border-border pt-3">
        <Figure
          value={status.todayUsd}
          caption={
            status.todayPercent === null
              ? "today"
              : `today · ${status.approx ? "≈ " : ""}${formatPercent(status.todayPercent)}%`
          }
        />
        <Figure value={status.weekUsd} caption="this week" />
      </div>
    </>
  );
}

function WindowMeter({
  label,
  window,
  kind,
  account,
  startsWait = false,
  credits = false,
}: {
  label: string;
  window: LimitWindowStatus;
  kind: "week" | "five-hour";
  /** A Kiro seat's month of credits (AFK-6742). */
  credits?: boolean;
  /** More than one account: the halt is this account's clients', not everything, and the meter names it. */
  account: string | null;
  /** The meter guard holds new starts on its clients (AFK-1946). */
  startsWait?: boolean;
}) {
  // The weekly meter's colour carries the urgency, from its pace; the
  // five-hour one is always the same neutral blue with no tick — it resets
  // five times a day, and turning it red the moment it sees any use would be
  // noise, not a warning.
  // A Kiro seat with no cap (AFK-7193): its credits used and its reset, with no share, meter or pace.
  if (window.uncapped) {
    return (
      <div className="flex flex-col gap-1.5">
        <div className="flex items-baseline gap-2">
          <span className="font-medium">{label}</span>
          <div className="grow" />
          <span className="font-semibold">{uncappedFigure(window.uncapped)}</span>
        </div>
        <span className="text-xs text-muted-foreground">No cap on this seat&rsquo;s credits</span>
        <span className="text-xs text-muted-foreground">{resetLine(window, Date.now())}</span>
      </div>
    );
  }
  const pace = kind === "week" ? weekPace(window, Date.now()) : null;
  const percent = pace ? pace.percent : Math.round(window.utilization ?? 0);
  const tone: Tone = pace ? pace.tone : "info";
  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-baseline gap-2">
        <span className="font-medium">{label}</span>
        <div className="grow" />
        <span className={`font-semibold ${toneText(tone)}`}>
          {window.stale ? "≈ " : ""}
          {percent}%
        </span>
      </div>
      <Meter
        percent={percent}
        tone={tone}
        pace={pace?.pace}
        name={account ? `${account}'s ${label.charAt(0).toLowerCase()}${label.slice(1)}` : label}
        className="w-full"
      />
      <span className="text-xs text-muted-foreground">{resetLine(window, Date.now())}</span>
      {pace && (
        <span className={`text-xs ${pace.ahead > 0 ? toneText(tone) : "text-muted-foreground"}`}>
          {paceLine(pace)}
          {startsWait ? " · new starts wait" : ""}
        </span>
      )}
      {/* AFK-342: past 100% the money is real and the ready sweep starts
          nothing on any product whose client runs on this account (per
          account since AFK-429). It reads the same figure shown above, so
          the pill and the sweep's own check can never disagree about
          whether it has fired. */}
      {kind === "week" && !window.stale && percent >= 100 && (
        <span className="text-xs font-medium text-destructive">
          {credits
            ? "Nothing starts on this account until its credits reset"
            : account
              ? "Sweep halted for this account's clients until the window resets"
              : "Sweep halted until the window resets"}
        </span>
      )}
    </div>
  );
}

/** When the window resets, and how old its reading is once that is past 15 minutes (AFK-2692). */
function resetLine(window: LimitWindowStatus, now: number): string {
  const resetsAt = new Date(window.resetsAt);
  if (window.stale) {
    return `No reading since the window reset · resets ${format(resetsAt, "EEE d MMM, HH:mm")}`;
  }
  const age = readAgoLine(window.readAt, now);
  return `Resets ${format(resetsAt, "EEE d MMM, HH:mm")} · in ${formatDistanceToNowStrict(resetsAt)}${age ? ` · ${age}` : ""}`;
}

function Figure({ value, caption }: { value: number; caption: string }) {
  return (
    <div className="flex flex-col gap-0.5">
      <span className="text-base font-semibold">${formatUsd(value)}</span>
      <span className="text-xs text-muted-foreground">{caption}</span>
    </div>
  );
}

/**
 * A bar, with a tick at `pace` where it has one (the weekly meter, AFK-1024).
 * In a card it is named by the words beside it (AFK-2084); inside a status-bar
 * button it is hidden, since the button's own name already says the figure.
 */
function Meter({
  percent,
  tone,
  pace,
  className = "",
  ...named
}: {
  percent: number;
  tone: Tone;
  pace?: number;
  className?: string;
} & ({ name: string; hidden?: never } | { hidden: true; name?: never })) {
  return (
    <span
      role="meter"
      aria-valuenow={percent}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-label={named.name}
      aria-hidden={named.hidden}
      className={`relative h-1.5 shrink-0 ${className}`}
    >
      <span className="block h-full overflow-hidden rounded-full bg-secondary">
        <span
          className={`block h-full rounded-full ${toneBg(tone)}`}
          style={{ width: `${Math.min(100, Math.max(0, percent))}%` }}
        />
      </span>
      {pace !== undefined && (
        <span
          data-pace-tick
          aria-hidden
          className="absolute -inset-y-0.5 w-0.5 -translate-x-1/2 rounded-full bg-foreground"
          style={{ left: `${pace}%` }}
        />
      )}
    </span>
  );
}

type Tone = "neutral" | "warning" | "destructive" | "info";

const TONE_RANK = { neutral: 0, warning: 1, destructive: 2 };

/** A meter's pace for a screen reader: "pace 54 percent, 8 points ahead". */
function paceWords({ pace, ahead }: WeekPace): string {
  if (ahead <= 0) return `pace ${pace} percent`;
  return `pace ${pace} percent, ${ahead} ${ahead === 1 ? "point" : "points"} ahead`;
}

function toneText(tone: Tone): string {
  switch (tone) {
    case "destructive":
      return "text-destructive";
    case "warning":
      return "text-warning";
    case "info":
      return "text-info";
    default:
      return "text-muted-foreground";
  }
}

function toneBg(tone: Tone): string {
  switch (tone) {
    case "destructive":
      return "bg-destructive";
    case "warning":
      return "bg-warning";
    case "info":
      return "bg-info";
    default:
      return "bg-primary";
  }
}

const formatUsd = (n: number) => n.toLocaleString("en-US", { minimumFractionDigits: 0, maximumFractionDigits: 2 });
